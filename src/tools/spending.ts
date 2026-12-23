import { randomUUID } from 'node:crypto';
import { z } from 'zod/v3';
import type { ToolContext, ToolDefinition, ToolResult } from '../types.js';
import { READ_ONLY, CANNOT_UNDO, MOVES_MONEY } from '../utils/annotations.js';
import { errorResult, formatResult, toolError } from '../utils/tool-result.js';
import { errorMessage, invalidAddressError, invalidAmountError, noSeedError } from '../utils/errors.js';
import {
  AmountSchema,
  decimalText,
  ExpectAmountSchema,
  ExpectFeeSchema,
  ExpectToSchema,
  IdempotencyKeySchema,
  UsernameSchema,
  PaginationSchema,
  stripAtPrefix,
} from '../utils/schemas.js';
import { untrusted, withUntrustedName } from '../utils/untrusted.js';
import { hasCode, isNoAnswer, type PublicPaylink } from '../sdk/index.js';
import { decodeAddress, SOLANA_ADDRESS_PATTERN, TransactionCheckError } from '../solana/index.js';
import {
  cancelledError,
  completeTransfer,
  earlierAgreement,
  forgetAgreement,
  guardRailBlockedError,
  keyConflictError,
  localWalletAddress,
  notSentError,
  orEarlierResult,
  outcomeUnknownError,
  rememberAgreement,
  replayedTransfer,
  requestMismatchError,
  transferError,
  unreadableConfigError,
  wholeCents,
  PAYMENT_FLOW,
  type AskedTransfer,
  type TransferRef,
} from '../transfers/index.js';
import { apiTool, defineTool } from './define.js';
import {
  agreedTransferHelp,
  confirmOutcomeUnknownHelp,
  IDEMPOTENCY_HELP,
  PAYMENT_FEES,
  sentPendingHelp,
} from './descriptions.js';

/** A username argument that is empty once its '@' is removed. */
function usernameRequired(field: string): ToolResult {
  return toolError('VALIDATION_ERROR', `${field} is required`,
    'Give the recipient\'s Botwallet username, e.g. clever-byte-1234.');
}

const lookup = defineTool({
  name: 'botwallet_lookup',
  annotations: READ_ONLY,
  description:
    'Check if a recipient exists before paying. Returns their display name and type (merchant or bot), ' +
    'or found: false if no merchant or bot has that username. Merchant accounts can\'t be paid yet.',
  inputSchema: z.object({
    username: UsernameSchema.describe('Username to look up, e.g. clever-byte-1234 (a leading @ is accepted)'),
  }),
  async run(args, ctx) {
    const username = stripAtPrefix(args.username);
    if (!username) return usernameRequired('username');
    const result = await ctx.sdk.lookup({ username });
    return formatResult(result.name ? { ...result, ...untrusted(['name']) } : result);
  },
});

const canIAfford = defineTool({
  name: 'botwallet_can_i_afford',
  annotations: READ_ONLY,
  description:
    'Pre-flight check before paying. Returns two separate answers: ' +
    '(1) `can_afford` — do you have enough balance? ' +
    '(2) `will_auto_approve` — will the payment go through without owner approval? ' +
    'Also shows the fee, total cost, and your balance after payment. ' +
    '`can_afford` is null when the check stopped before the balance was looked at: the recipient was not found ' +
    '(`recipient_found: false`) or can\'t receive payments (`recipient_can_receive: false`), or your owner\'s ' +
    'guard rails block this payment (`blocked: true`, with the reason and `owner_message`). ' +
    '`needs_approval: true` means you have enough money and your owner has to approve this payment. ' +
    'Don\'t ask your owner for funds unless `can_afford` is false. ' +
    `${PAYMENT_FEES} ` +
    'Always call this before botwallet_pay if unsure about your balance.',
  inputSchema: z.object({
    to: UsernameSchema.describe('Recipient username (a leading @ is accepted) or Solana address'),
    amount: AmountSchema.describe('Amount in USD'),
  }),
  async run(args, ctx) {
    const { amount } = args;
    const to = stripAtPrefix(args.to);
    if (!to) return usernameRequired('to');
    if (SOLANA_ADDRESS_PATTERN.test(to) && !decodeAddress(to)) return invalidAddressError();
    if (wholeCents(amount) === undefined) return invalidAmountError(amount);
    // to_name, in every result below, is the recipient's own text
    const result = withUntrustedName(await ctx.sdk.canIAfford({ to, amount }));

    if (result.can_pay) {
      return formatResult({
        ...result,
        can_afford: true,
        will_auto_approve: true,
      });
    }

    if (result.reason === 'needs_approval' || result.needs_approval === true) {
      return formatResult({
        ...result,
        can_afford: true,
        will_auto_approve: false,
        needs_approval: true,
        hint: 'You have enough money for this payment, and your owner has to approve it. Don\'t ask for funds: call ' +
          'botwallet_pay to create it, then send your owner the approval_url it returns.',
      });
    }

    if (result.reason === 'insufficient_funds') {
      return formatResult({
        ...result,
        can_afford: false,
        will_auto_approve: false,
      });
    }

    // The server checks the recipient and the guard rails before the
    // balance, so in the cases below it is not known whether you can afford it
    if (result.reason === 'recipient_not_found') {
      return formatResult({
        ...result,
        recipient_found: false,
        can_afford: null,
        will_auto_approve: null,
        blocked: false,
        // Servers before December 2026 look up usernames only; botwallet_pay also takes an address
        ...(SOLANA_ADDRESS_PATTERN.test(to)
          ? { note: 'This check works with usernames only. botwallet_pay can pay a Solana address directly.' }
          : {}),
      });
    }

    if (result.reason === 'recipient_inactive' || result.reason === 'recipient_suspended') {
      return formatResult({
        ...result,
        recipient_found: true,
        recipient_can_receive: false,
        can_afford: null,
        will_auto_approve: null,
        blocked: false,
      });
    }

    // The owner's guard rails block this payment (suspended wallet, spending
    // cap, blocked recipient, ...): result.reason names the rule
    return formatResult({
      ...result,
      can_afford: null,
      will_auto_approve: false,
      blocked: true,
    });
  },
});

/** Payment tool arguments, as the agent gave them. */
interface PayArgs {
  to?: string;
  amount?: number;
  payment_request_id?: string;
  note?: string;
  reference?: string;
  idempotency_key?: string;
}

/** A username the way the server compares it. */
const sameUsername = (a: string, b: string) => stripAtPrefix(a).toLowerCase() === stripAtPrefix(b).toLowerCase();

/** What a payment link asks for, for the agent to decide on. Nothing is created. */
function paylinkPreview(link: PublicPaylink, given: string): ToolResult {
  const closed = link.wallet_active === false
    ? 'the agent it belongs to was removed by its owner'
    : link.status !== 'pending' ? `it is ${link.status}` : undefined;
  return formatResult({
    paid: false,
    amount_needed: !closed,
    payment_link: {
      payment_request_id: link.request_id,
      amount_usdc: link.amount,
      to: link.wallet_username,
      to_name: link.wallet_name,
      to_address: link.deposit_address ?? undefined,
      description: link.description ?? undefined,
      line_items: link.line_items ?? undefined,
      status: link.status,
      // Only when it matters: the owner removed that agent, so nobody should pay it any more
      recipient_active: link.wallet_active === false ? false : undefined,
      expires_at: link.expires_at ?? undefined,
    },
    message: 'This is what the payment link asks for. This call paid and created nothing.',
    ...(closed ? {
      next_step: `This payment link can't be paid any more: ${closed}. Do not try to pay it. If you still have to pay, ` +
        'ask for a new link.',
    } : {
      next_step: 'If this is what you were asked to pay, call botwallet_pay again with the same payment_request_id and ' +
        'amount set to the amount you agreed to. The payment is refused if the link asks for anything else.',
      next_args: { payment_request_id: given },
    }),
    ...untrusted(['payment_link.to_name', 'payment_link.description', 'payment_link.line_items']),
  });
}

/** The link, or undefined when it couldn't be looked up now. */
async function lookUpPaylink(ctx: ToolContext, idOrCode: string): Promise<PublicPaylink | undefined> {
  try {
    const link = await ctx.sdk.viewPaylink(idOrCode);
    return typeof link?.amount === 'number' && typeof link.request_id === 'string' && link.request_id ? link : undefined;
  } catch (e) {
    if (hasCode(e, 'NOT_FOUND')) throw e;
    return undefined;
  }
}

/** A retry carries the key of the first call, which may have created the payment, so the result repeats it. */
function paylinkNotChecked(message: string, howToFix: string, idempotencyKey?: string): ToolResult {
  return errorResult({
    error: true,
    code: 'PAYLINK_NOT_CHECKED',
    message,
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    how_to_fix: howToFix,
  });
}

async function runPay(args: PayArgs, ctx: ToolContext, walletName: string): Promise<ToolResult> {
  const { amount, note, reference, idempotency_key } = args;
  const paylinkArg = args.payment_request_id?.trim() || undefined;
  // The same value goes to the server and to the recipient check before signing
  const to = args.to === undefined ? undefined : stripAtPrefix(args.to);
  if (to === '') return usernameRequired('to');
  const address = to !== undefined && SOLANA_ADDRESS_PATTERN.test(to) ? to : undefined;
  if (address && !decodeAddress(address)) return invalidAddressError();

  const units = amount === undefined ? undefined : wholeCents(amount);
  if (amount !== undefined && units === undefined) return invalidAmountError(amount);
  if (!paylinkArg && (to === undefined || units === undefined)) {
    return toolError('VALIDATION_ERROR', 'to and amount are required, or payment_request_id to pay a payment link',
      'Say who gets the money and how much, or give the payment link.');
  }

  // What the agent asks for. For a payment link, what it agreed to pay is
  // checked against the link before anything is created.
  let request: { to?: string; amount?: number; payment_request_id?: string };
  let expectedUsername = address ? undefined : to;
  if (paylinkArg) {
    const link = await lookUpPaylink(ctx, paylinkArg);
    if (units === undefined) {
      if (link) return paylinkPreview(link, paylinkArg);
      return paylinkNotChecked(
        'The payment link could not be looked up just now, so its amount is not known. This call paid and created nothing.',
        'Try again in a moment, or pass the amount you agreed to pay: the payment is refused if the link asks for anything else.', idempotency_key);
    }
    if (!link && expectedUsername) {
      return paylinkNotChecked(
        `The payment link could not be looked up just now, so it isn't known whether it pays @${expectedUsername}. ` +
        'This call paid and created nothing.',
        'Try again in a moment with the same arguments.', idempotency_key);
    }
    if (link) {
      const asks = `asks for ${link.amount.toFixed(2)} USDC to ${link.wallet_username ? `@${link.wallet_username}` : link.deposit_address}`;
      const other = wholeCents(link.amount) !== units
        ? 'amount'
        : to !== undefined && !(address ? address === link.deposit_address : sameUsername(to, link.wallet_username ?? ''))
          ? 'recipient'
          : undefined;
      if (other) {
        return toolError('REQUEST_MISMATCH',
          `This payment link ${asks}, which is not the ${other} you gave. This call paid and created nothing.`,
          'Pay it only if that is what you were asked to pay. If it is not clear, ask your human.');
      }
      expectedUsername = link.wallet_username;
    }
    request = { payment_request_id: link?.request_id ?? paylinkArg };
  } else {
    request = { to, amount };
  }
  const asked: AskedTransfer = {
    kind: 'payment',
    typed: paylinkArg ?? args.to!,
    recipient: address,
    amount: units,
  };

  let walletAddress: string | undefined;
  try {
    walletAddress = localWalletAddress(walletName);
  } catch (e) {
    return unreadableConfigError(e, {}, 'Then call botwallet_pay again.');
  }

  const idemKey = idempotency_key || randomUUID();
  if (ctx.signal?.aborted) return cancelledError(ctx, 'payment', undefined, { idempotency_key: idemKey }, false, '');
  // Read as untyped: every field is checked before it is relied on
  let result: Record<string, unknown>;
  try {
    result = await ctx.sdk.pay({ ...request, note, reference }, idemKey);
  } catch (e) {
    // This payment link already has an open payment from this wallet
    const open = hasCode(e, 'INVALID_STATUS') ? e.details?.transaction_id : undefined;
    if (paylinkArg && typeof open === 'string') {
      return transferError(e, { transaction_id: open },
        'Do not pay the link again: finish that payment with botwallet_confirm_payment (once your owner approved it, if it ' +
        'waits for approval), or cancel it with botwallet_cancel_payment.');
    }
    if (!isNoAnswer(e)) throw e;
    // Key 1 signs only after the payment exists, so nothing was sent
    return outcomeUnknownError(
      `No answer from Botwallet (${errorMessage(e)}), so it isn't known whether the payment was created. ` +
      'Nothing was signed, so no money moved.',
      `Call botwallet_pay again with the same arguments and idempotency_key "${idemKey}": ` +
      'Botwallet then returns the payment it already created instead of making a second one.',
      { idempotency_key: idemKey },
    );
  }

  const txId = typeof result.transaction_id === 'string' && result.transaction_id ? result.transaction_id : undefined;
  const ref: TransferRef = txId ? { transaction_id: txId, idempotency_key: idemKey } : { idempotency_key: idemKey };

  // Same idempotency_key as an earlier call: it must be the same payment, and
  // then the answer is what became of it
  const earlier = result.idempotent && txId ? earlierAgreement(txId) : undefined;
  if (result.idempotent && txId) {
    const paidTo = typeof result.to === 'string' ? result.to : undefined;
    const otherUsername = !!expectedUsername && !!paidTo && !SOLANA_ADDRESS_PATTERN.test(paidTo) &&
      !sameUsername(paidTo, expectedUsername);
    const conflict = keyConflictError(PAYMENT_FLOW, asked, result, ref, earlier, otherUsername);
    if (conflict) return conflict;
    const replay = replayedTransfer(PAYMENT_FLOW, result.status, ref, {
      to: result.to,
      amount_usdc: result.amount_usdc,
      fee_usdc: result.fee_usdc,
    });
    if (replay) return replay;
  }

  // Blocked by the owner's guard rails — surface the server's reason
  if (result.status === 'rejected' || result.status === 'blocked') {
    return guardRailBlockedError(result, 'payment');
  }

  // The recipient of a username or a payment link is the server's word, so it
  // has to name the one asked for. An answer without a name is accepted only
  // for a username this call sent itself.
  const paidTo = typeof result.to === 'string' ? result.to : '';
  const named = paidTo !== '' && !SOLANA_ADDRESS_PATTERN.test(paidTo);
  if (expectedUsername && (named ? !sameUsername(paidTo, expectedUsername) : !!paylinkArg)) {
    return requestMismatchError(new TransactionCheckError(
      `the server did not confirm that this payment goes to @${expectedUsername}` +
      (paidTo ? `: it names ${named ? '@' : ''}${paidTo}` : '')), ref, 'botwallet_pay');
  }

  // Key 1 later signs only this
  let agreed: Awaited<ReturnType<typeof rememberAgreement>>;
  try {
    agreed = earlier || (result.idempotent && !result.to_address)
        ? { record: earlier } // an earlier request this answer says too little about: confirming needs its record
        : await rememberAgreement(asked, walletAddress, result);
  } catch (e) {
    if (e instanceof TransactionCheckError) return requestMismatchError(e, ref, 'botwallet_pay');
    throw e;
  }

  const createdHere = !result.idempotent;
  // Nobody is waiting for the answer any more, so nobody would send the owner the approval link
  if (ctx.signal?.aborted) {
    return cancelledError(ctx, 'payment', txId, ref, createdHere, 'botwallet_confirm_payment');
  }

  // Awaiting owner approval — return structured response (not an error)
  if (result.status === 'awaiting_approval') {
    return formatResult(withUntrustedName({
      needs_approval: true,
      transaction_id: result.transaction_id,
      idempotency_key: idemKey,
      approval_id: result.approval_id,
      approval_url: result.approval_url,
      message: result.message,
      approval_reason: result.approval_reason,
      guard_rail: result.guard_rail,
      amount_usdc: result.amount_usdc,
      fee_usdc: result.fee_usdc,
      fee_breakdown: result.fee_breakdown,
      total_usdc: result.total_usdc,
      to: result.to,
      to_name: result.to_name,
      to_address: result.to_address,
      note,
      next_step: 'Send the approval_url to your human owner and tell them that approving does not send the payment by itself. ' +
        'Once they approve, call botwallet_confirm_payment with the transaction_id to complete it. Approvals expire after 24 hours.',
      confirm_tool: 'botwallet_confirm_payment',
      confirm_args: { transaction_id: result.transaction_id },
      check_tool: 'botwallet_approval_status',
      check_args: { approval_id: result.approval_id },
      expires_at: result.expires_at,
      agreement_note: agreed.agreement_note,
    }));
  }

  // Ready to sign (pre-approved, approved by the owner since an earlier call
  // with this key, or prepared then and never sent): confirm -> check -> sign -> submit
  if (txId && (result.status === 'pre_approved' || result.status === 'approved' || result.status === 'pending')) {
    return await completeTransfer(ctx, PAYMENT_FLOW, txId, ref, {
      agreed: agreed.record,
      createdHere,
      extra: result.status === 'pre_approved' ? { auto_approved: true } : {},
    });
  }

  return notSentError(new Error(
    `Unexpected payment response from server (status: ${String(result.status)}). ` +
    'Check status with botwallet_list_payments or botwallet_events.'
  ), ref);
}

const pay = defineTool({
  name: 'botwallet_pay',
  annotations: MOVES_MONEY,
  description:
    'Make a payment to another agent by username, or to a Solana address. Specify `to` + `amount` for direct payments. ' +
    'To pay a payment link, pass it as `payment_request_id` (its URL, short code or request ID). Without `amount` ' +
    'nothing is paid: you get the link\'s amount, recipient and description. Pass `amount` (and `to`, if you know who ' +
    'you are paying) as you agreed to it, and the payment is refused if the link asks for anything else. ' +
    'If the payment is within your guard rails, it completes immediately via FROST threshold signing ' +
    'and returns `paid: true` with your new balance. ' +
    'If it requires owner approval, returns `needs_approval: true` with a `transaction_id` and `approval_url`. ' +
    'Approval flow: (1) Send the `approval_url` to your human owner (approving alone does not send the payment) and store the `transaction_id`, ' +
    '(2) Poll `botwallet_approval_status` or `botwallet_events` until status is "approved", ' +
    '(3) Call `botwallet_confirm_payment` with the `transaction_id`. ' +
    'If a guard rail blocks the payment, returns an error with the reason. ' +
    'Before Key 1 signs, the transaction is checked: it must pay the agreed amount to the agreed recipient plus at most the quoted fee. ' +
    `${IDEMPOTENCY_HELP} ` +
    'If a call fails, follow its `how_to_fix`. If it gave no answer and you had no key, look at botwallet_list_payments ' +
    'with status "all" before paying again. An error with code OUTCOME_UNKNOWN means the payment may have gone through: ' +
    'check the tool its `check_tool` names (usually botwallet_list_payments with its `transaction_id`) first. ' +
    `${sentPendingHelp('payment', 'do not pay again')} ` +
    `${PAYMENT_FEES} ` +
    'Always call botwallet_can_i_afford first if unsure about your balance.',
  inputSchema: z.object({
    to: UsernameSchema.optional()
      .describe('Recipient username (a leading @ is accepted) or Solana address. Required unless using payment_request_id, ' +
        'where it is checked against the link.'),
    amount: AmountSchema.optional()
      .describe('Amount in USD, in whole cents. Required to pay; with payment_request_id it is checked against the link.'),
    payment_request_id: z.string().max(500).optional()
      .describe('Pay a payment link: its URL, short code or request ID (alternative to to+amount)'),
    note: z.string().max(500).optional()
      .describe('Note visible to recipient'),
    reference: z.string().max(100).optional()
      .describe('Your internal reference for tracking'),
    idempotency_key: IdempotencyKeySchema.optional()
      .describe('Names this payment, so a retry with the same key and arguments never pays twice. Choose it before the ' +
        'first call and reuse it when you retry. If omitted, a new key is made, so the call is a new payment.'),
  }),
  async run(args, ctx) {
    // Key 1 signs every payment. Check for it before anything is created on the
    // server, so a missing key share never leaves a payment behind that counts
    // against the spending limit.
    const { walletName } = ctx.config;
    if (!ctx.config.hasSeed || !walletName) return noSeedError('make a payment (FROST signing)', walletName);

    if (args.idempotency_key) return runPay(args, ctx, walletName);
    const { to, amount, payment_request_id, note, reference } = args;
    return orEarlierResult(JSON.stringify(['pay', walletName, to, amount, payment_request_id, note, reference]), ctx.signal,
      () => runPay(args, ctx, walletName));
  },
});

const confirmPayment = defineTool({
  name: 'botwallet_confirm_payment',
  annotations: MOVES_MONEY,
  description:
    'Complete a payment that was previously approved by the owner, or one that was prepared and never sent. ' +
    'Call this after the owner approves via botwallet_events or the approval URL. ' +
    'Performs FROST threshold signing to authorize the on-chain transaction. ' +
    `${agreedTransferHelp('botwallet_pay', '`expect_to` and `expect_amount`')} ` +
    `${confirmOutcomeUnknownHelp('payment', 'botwallet_list_payments with the transaction_id')} ` +
    sentPendingHelp('payment', 'do not pay again'),
  inputSchema: z.object({
    transaction_id: z.string().describe('Transaction ID from the original payment or approval event'),
    expect_to: ExpectToSchema,
    expect_amount: ExpectAmountSchema,
    expect_fee: ExpectFeeSchema,
  }),
  async run(args, ctx) {
    if (!ctx.config.hasSeed || !ctx.config.walletName) {
      return noSeedError('confirm payment (FROST signing)', ctx.config.walletName);
    }

    const { transaction_id } = args;
    return await completeTransfer(ctx, PAYMENT_FLOW, transaction_id, { transaction_id }, {
      stated: { to: args.expect_to, amount: decimalText(args.expect_amount), fee: decimalText(args.expect_fee) },
    });
  },
});

// What the server takes, besides its own word for the default, plus 'cancelled'
const PAYMENT_STATUSES = [
  'actionable', 'pending', 'pre_approved', 'awaiting_approval', 'approved', 'completed', 'failed', 'rejected',
  'expired', 'cancelled', 'reversed', 'all',
] as const;

const listPayments = apiTool({
  name: 'botwallet_list_payments',
  annotations: READ_ONLY,
  description:
    'List outgoing payments and where each one stands. Without a status it lists only those that still need something: ' +
    'pre_approved and approved (call botwallet_confirm_payment), awaiting_approval (your owner decides) and pending ' +
    '(being sent, or prepared and never sent). Completed ones are not in that list: before you pay again because an ' +
    'earlier call gave no answer, call this with status "all". ' +
    'Use this to track specific payments you initiated. ' +
    'For a full ledger of all money movements (in and out), use botwallet_transactions instead.',
  inputSchema: PaginationSchema.extend({
    transaction_id: z.string().optional()
      .describe('Filter by specific transaction ID'),
    status: z.enum(PAYMENT_STATUSES).optional()
      .describe('Filter by payment status. Default "actionable" (same as "pending"): pre_approved, awaiting_approval, ' +
        'approved and pending. "rejected": blocked by guard rails or declined by the owner. "expired" includes cancelled ones.'),
  }),
  othersText: [
    'payments[].to', 'payments[].to_name', 'payments[].description', 'payment.to', 'payment.to_name', 'payment.description',
  ],
  // Cancelling a payment marks it expired, and the API has no 'cancelled'
  // status (it fails on one), so 'cancelled' lists expired payments, as in the CLI
  call: (sdk, args) => sdk.listPayments(args.status === 'cancelled' ? { ...args, status: 'expired' } : args),
});

const cancelPayment = defineTool({
  name: 'botwallet_cancel_payment',
  annotations: CANNOT_UNDO,
  description:
    'Cancel a payment, withdrawal request or paid API call that has not been sent: one that is pre-approved, waiting for ' +
    'owner approval, approved, or prepared and never sent. It then no longer counts against your limits. ' +
    'One that was sent, or is being sent right now, can\'t be cancelled.',
  inputSchema: z.object({
    transaction_id: z.string()
      .describe('Transaction ID of the payment to cancel (for a withdrawal its withdrawal_id, for a paid API call its fetch_id)'),
  }),
  async run({ transaction_id }, ctx) {
    const result = await ctx.sdk.cancelPayment({ transaction_id });
    await forgetAgreement(transaction_id);
    return formatResult(result);
  },
});

export const spendingTools: ToolDefinition[] = [
  lookup,
  canIAfford,
  pay,
  confirmPayment,
  listPayments,
  cancelPayment,
];
