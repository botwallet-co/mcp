import { randomUUID } from 'node:crypto';
import { z } from 'zod/v3';
import type { ToolDefinition } from '../types.js';
import { READ_ONLY, MOVES_MONEY } from '../utils/annotations.js';
import { formatResult } from '../utils/tool-result.js';
import { errorMessage, invalidAddressError, invalidAmountError, noSeedError } from '../utils/errors.js';
import {
  AmountSchema,
  decimalText,
  ExpectAmountSchema,
  ExpectFeeSchema,
  ExpectToSchema,
  IdempotencyKeySchema,
} from '../utils/schemas.js';
import { isNoAnswer } from '../sdk/index.js';
import { decodeAddress, TransactionCheckError } from '../solana/index.js';
import {
  cancelledError,
  completeTransfer,
  earlierAgreement,
  keyConflictError,
  localWalletAddress,
  notSentError,
  outcomeUnknownError,
  rememberAgreement,
  replayedTransfer,
  requestMismatchError,
  unreadableConfigError,
  wholeCents,
  WITHDRAWAL_FLOW,
  type AskedTransfer,
  type TransferRef,
} from '../transfers/index.js';
import { apiTool, defineTool } from './define.js';
import {
  agreedTransferHelp,
  confirmOutcomeUnknownHelp,
  IDEMPOTENCY_HELP,
  sentPendingHelp,
  WITHDRAWAL_FEES,
} from './descriptions.js';

const withdraw = defineTool({
  name: 'botwallet_withdraw',
  annotations: MOVES_MONEY,
  description:
    'Request a withdrawal of USDC to an external Solana address. ' +
    'Every withdrawal needs your human owner\'s approval: this returns `needs_approval: true` with a `transaction_id` and an `approval_url`. ' +
    'Approval flow: (1) Send the `approval_url` to your human owner (approving alone does not move the money) and store the `transaction_id`, ' +
    '(2) Poll `botwallet_approval_status` or `botwallet_events` until status is "approved" (approvals expire after 24 hours), ' +
    '(3) Call `botwallet_confirm_withdrawal` with the `transaction_id` to co-sign and send it. ' +
    `${IDEMPOTENCY_HELP} ` +
    'If this call fails, follow its `how_to_fix`. ' +
    WITHDRAWAL_FEES,
  inputSchema: z.object({
    amount: AmountSchema.describe('Amount to withdraw in USD, in whole cents'),
    to_address: z.string().min(32).max(44)
      .describe('Solana wallet address to send USDC to'),
    reason: z.string().min(1).max(500)
      .describe('Why you are withdrawing (shown to owner for approval)'),
    idempotency_key: IdempotencyKeySchema.optional()
      .describe('Names this withdrawal, so a retry with the same key and arguments never makes a second one. Choose it ' +
        'before the first call and reuse it when you retry. If omitted, a new key is made, so the call is a new request.'),
  }),
  async run(args, ctx) {
    const { amount, to_address, reason, idempotency_key } = args;
    if (!decodeAddress(to_address)) return invalidAddressError();
    const units = wholeCents(amount);
    if (units === undefined) return invalidAmountError(amount);

    // Key 1 signs the withdrawal once it is approved. Check for it before
    // asking the owner to approve one that could never be sent.
    if (!ctx.config.hasSeed || !ctx.config.walletName) {
      return noSeedError('withdraw (FROST signing)', ctx.config.walletName);
    }

    let walletAddress: string | undefined;
    try {
      walletAddress = localWalletAddress(ctx.config.walletName);
    } catch (e) {
      return unreadableConfigError(e, {}, 'Then call botwallet_withdraw again.');
    }
    const asked: AskedTransfer = { kind: 'withdrawal', typed: to_address, recipient: to_address, amount: units };

    const idemKey = idempotency_key || randomUUID();
    if (ctx.signal?.aborted) return cancelledError(ctx, 'withdrawal', undefined, { idempotency_key: idemKey }, false, '');
    // Read as untyped: every field is checked before it is relied on
    let result: Record<string, unknown>;
    try {
      result = await ctx.sdk.withdraw({ amount, to_address, reason }, idemKey);
    } catch (e) {
      if (!isNoAnswer(e)) throw e;
      // Key 1 signs only after the owner approves, so nothing was sent
      return outcomeUnknownError(
        `No answer from Botwallet (${errorMessage(e)}), so it isn't known whether the withdrawal request was created. ` +
        'Nothing was signed, so no money moved.',
        `Call botwallet_withdraw again with the same arguments and idempotency_key "${idemKey}": ` +
        'Botwallet then returns the request it already created instead of making a second one.',
        { idempotency_key: idemKey },
      );
    }

    const txId = typeof result.withdrawal_id === 'string' && result.withdrawal_id ? result.withdrawal_id : undefined;
    const ref: TransferRef = txId
      ? { transaction_id: txId, withdrawal_id: txId, idempotency_key: idemKey }
      : { idempotency_key: idemKey };

    // Same idempotency_key as an earlier call: it must be the same withdrawal,
    // and then the answer is what became of it
    const earlier = result.idempotent && txId ? earlierAgreement(txId) : undefined;
    if (result.idempotent && txId) {
      const conflict = keyConflictError(WITHDRAWAL_FLOW, asked, result, ref, earlier);
      if (conflict) return conflict;
      const replay = replayedTransfer(WITHDRAWAL_FLOW, result.status, ref, {
        to_address: result.to_address,
        amount_usdc: result.amount_usdc,
      });
      if (replay) return replay;
    }

    // Key 1 later signs only this amount, to this address, for at most the quoted fee
    let agreed: Awaited<ReturnType<typeof rememberAgreement>>;
    try {
      agreed = earlier || (result.idempotent && !result.to_address)
        ? { record: earlier } // an earlier request this answer says too little about: confirming needs its record
        : await rememberAgreement(asked, walletAddress, result);
    } catch (e) {
      if (e instanceof TransactionCheckError) return requestMismatchError(e, ref, 'botwallet_withdraw');
      throw e;
    }

    // Nobody is waiting for the answer any more, so nobody would send the owner the approval link
    if (ctx.signal?.aborted) {
      return cancelledError(ctx, 'withdrawal', txId, ref, !result.idempotent, 'botwallet_confirm_withdrawal');
    }

    // Awaiting owner approval — return structured response (not an error)
    if (result.status === 'awaiting_approval') {
      return formatResult({
        needs_approval: true,
        transaction_id: result.withdrawal_id,
        withdrawal_id: result.withdrawal_id,
        idempotency_key: idemKey,
        approval_id: result.approval_id,
        approval_url: result.approval_url,
        amount_usdc: result.amount_usdc,
        network_fee_usdc: result.network_fee_usdc,
        fee_breakdown: result.fee_breakdown,
        you_receive_usdc: result.you_receive_usdc,
        to_address: result.to_address,
        reason: result.reason,
        message: result.message,
        next_step: 'Send the approval_url to your human owner and tell them that approving does not send the withdrawal by itself. ' +
          'Once they approve, call botwallet_confirm_withdrawal with the transaction_id to complete it. Approvals expire after 24 hours.',
        confirm_tool: 'botwallet_confirm_withdrawal',
        confirm_args: { transaction_id: result.withdrawal_id },
        check_tool: 'botwallet_approval_status',
        check_args: { approval_id: result.approval_id },
        agreement_note: agreed.agreement_note,
      });
    }

    // Approved since an earlier call with this key, or prepared then and never
    // sent: confirm -> check -> FROST sign -> submit
    if (txId && (result.status === 'approved' || result.status === 'pre_approved' || result.status === 'pending')) {
      return await completeTransfer(ctx, WITHDRAWAL_FLOW, txId, ref, { agreed: agreed.record });
    }

    return notSentError(new Error(
      'Unexpected withdrawal response from server. Check status with botwallet_get_withdrawal or botwallet_events.'
    ), ref);
  },
});

const confirmWithdrawal = defineTool({
  name: 'botwallet_confirm_withdrawal',
  annotations: MOVES_MONEY,
  description:
    'Complete a withdrawal that was previously approved by the owner. ' +
    'Performs FROST threshold signing to authorize the on-chain transaction. ' +
    `${agreedTransferHelp('botwallet_withdraw', '`expect_to` and `expect_amount`')} ` +
    `${confirmOutcomeUnknownHelp('withdrawal', 'botwallet_get_withdrawal')} ` +
    sentPendingHelp('withdrawal', 'do not request it again'),
  inputSchema: z.object({
    transaction_id: z.string().describe('Transaction ID from the withdrawal or approval event'),
    expect_to: ExpectToSchema,
    expect_amount: ExpectAmountSchema,
    expect_fee: ExpectFeeSchema,
  }),
  async run(args, ctx) {
    if (!ctx.config.hasSeed || !ctx.config.walletName) {
      return noSeedError('confirm withdrawal (FROST signing)', ctx.config.walletName);
    }

    const { transaction_id } = args;
    return await completeTransfer(ctx, WITHDRAWAL_FLOW, transaction_id, {
      transaction_id,
      withdrawal_id: transaction_id,
    }, {
      stated: { to: args.expect_to, amount: decimalText(args.expect_amount), fee: decimalText(args.expect_fee) },
    });
  },
});

const getWithdrawal = apiTool({
  name: 'botwallet_get_withdrawal',
  annotations: READ_ONLY,
  description: 'Check the status of a withdrawal by ID. Shows amount, fees, and current status. When completed, includes the Solana transaction hash.',
  inputSchema: z.object({
    withdrawal_id: z.string().describe('Withdrawal ID to look up'),
  }),
  call: (sdk, { withdrawal_id }) => sdk.getWithdrawal({ withdrawal_id }),
});

export const withdrawalTools: ToolDefinition[] = [
  withdraw,
  confirmWithdrawal,
  getWithdrawal,
];
