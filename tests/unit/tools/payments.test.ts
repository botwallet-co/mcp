// Offline tests for the tools that move money: botwallet_pay,
// botwallet_confirm_payment, botwallet_withdraw, botwallet_confirm_withdrawal
// and botwallet_x402_pay_and_fetch. The SDK is mocked; FROST signing runs for
// real against a fake server holding Key 2 (tests/helpers/fake-signer.ts), and
// the server's transactions are built like buildPaymentTransaction builds them.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { base58 } from '@scure/base';

const testHome = path.join(os.tmpdir(), `bw-payments-test-${Date.now()}`);
vi.mock('node:os', async () => (await import('../../helpers/temp-home.js')).osWithHome(() => testHome));
// Every API host in these tests has a public address; no real DNS lookups
vi.mock('node:dns', () => ({
  lookup: (_host: string, _options: object, done: (e: null, a: object[]) => void) =>
    done(null, [{ address: '93.184.215.14', family: 4 }]),
}));
// Requests to APIs go to the fetch each test stubs; the requests themselves are tested in x402/request.test.ts
vi.mock('../../../src/x402/request.js', () => ({
  sendRequest: (url: string, request: RequestInit) => fetch(url, { ...request, redirect: 'manual' }),
}));

import { spendingTools } from '../../../src/tools/spending.js';
import { withdrawalTools } from '../../../src/tools/withdrawals.js';
import { x402Tools } from '../../../src/tools/x402.js';
import { BotWalletError, GuardRailError, NetworkError, TimeoutError } from '../../../src/sdk/index.js';
import type { ConfigContext } from '../../../src/types.js';
import { addWallet, seedFileValue } from '../../../src/config/config.js';
import { saveSeed } from '../../../src/config/seeds.js';
import { FakeSigner } from '../../helpers/fake-signer.js';
import { localWallet, parseResult, TEST_MNEMONIC, toolContext } from '../../helpers/harness.js';
import { buildServerTransfer, testAddress, USDC_DEVNET, USDC_MAINNET } from '../../helpers/solana-messages.js';

const tool = (name: string) =>
  [...spendingTools, ...withdrawalTools, ...x402Tools].find(t => t.name === name)!;
const pay = tool('botwallet_pay');
const confirmPayment = tool('botwallet_confirm_payment');
const withdraw = tool('botwallet_withdraw');
const confirmWithdrawal = tool('botwallet_confirm_withdrawal');
const x402Fetch = tool('botwallet_x402_fetch');
const x402PayAndFetch = tool('botwallet_x402_pay_and_fetch');

const WALLET_NAME = 'agent';
const FEE_PAYER = testAddress('fee-payer');
const FEE_COLLECTION = testAddress('fee-collection');
const RECIPIENT = testAddress('recipient');
const ATTACKER = testAddress('attacker');
const MERCHANT = testAddress('merchant');

let signer: FakeSigner;

beforeAll(async () => {
  signer = new FakeSigner(TEST_MNEMONIC);
  saveSeed(WALLET_NAME, TEST_MNEMONIC);
  await addWallet(WALLET_NAME, {
    username: 'agent-bot',
    api_key: 'bw_bot_fixture-not-a-real-key',
    public_key: signer.walletAddress,
    seed_file: seedFileValue(WALLET_NAME),
    created_at: '2026-10-04T12:00:00Z',
  });
});

afterAll(() => {
  fs.rmSync(testHome, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** What the agent agreed to, stated for requests that have no record on this computer. */
const STATED = { expect_to: RECIPIENT, expect_amount: 5 };

let nextId = 0;
const newId = (prefix: string) => `${prefix}-${++nextId}`;

interface ServerTransfer {
  amount?: bigint;
  fee?: bigint;
  toWallet?: string;
  mint?: string;
  /** What the server says in its response, when it differs from the message. */
  declaredAmountUsd?: number;
  declaredTo?: string;
}

/** A confirm_payment / confirm_withdrawal / x402_confirm answer with the transaction to sign. */
function confirmAnswer(id: string, t: ServerTransfer = {}): Record<string, unknown> {
  const amount = t.amount ?? 5_000_000n;
  const fee = t.fee ?? 50_000n;
  const toWallet = t.toWallet ?? RECIPIENT;
  const message = signer.storeMessage(id, buildServerTransfer({
    feePayer: FEE_PAYER,
    wallet: signer.walletAddress,
    toWallet,
    feeCollection: FEE_COLLECTION,
    amount,
    fee,
    mint: t.mint,
  }));
  return {
    transaction_id: id,
    status: 'ready_to_sign',
    message,
    network: 'mainnet-beta',
    amount_usdc: t.declaredAmountUsd ?? Number(amount) / 1e6,
    fee_usdc: Number(fee) / 1e6,
    to_address: t.declaredTo ?? toWallet,
  };
}

function fakeSdk() {
  return {
    pay: vi.fn(),
    confirmPayment: vi.fn(),
    withdraw: vi.fn(),
    confirmWithdrawal: vi.fn(),
    x402Prepare: vi.fn(),
    x402Confirm: vi.fn(),
    x402Settle: vi.fn(async () => ({ settled: true })),
    cancelPayment: vi.fn(async () => ({ cancelled: true })),
    viewPaylink: vi.fn(),
    getBaseUrl: () => 'https://api.botwallet.co/v1',
    ...signer.sdkMethods(),
  };
}

const makeCtx = (sdk: ReturnType<typeof fakeSdk>, config: Partial<ConfigContext> = {}) =>
  toolContext(sdk, { ...localWallet(WALLET_NAME), ...config });

function preApproved(id: string, extra: Record<string, unknown> = {}) {
  return { status: 'pre_approved', transaction_id: id, amount_usdc: 5, fee_usdc: 0.05, network: 'mainnet-beta', to_address: RECIPIENT, ...extra };
}

const SENT_SIGNATURE = base58.encode(new Uint8Array(64).fill(7));

/** The server's answer (HTTP 202) for a transfer it sent to Solana that isn't confirmed yet. */
function sentUnconfirmedError(id: string, noun = 'payment', check = `botwallet pay list --id ${id}`) {
  return new BotWalletError('SUBMISSION_UNCONFIRMED',
    `This ${noun} was sent to Solana but is not confirmed yet, so it may still go through. Do not pay again.`,
    `Check its status in about a minute with: ${check}. It will show completed or failed.`,
    {
      transaction_id: id,
      status: 'pending',
      solana_signature: SENT_SIGNATURE,
      explorer_url: `https://solscan.io/tx/${SENT_SIGNATURE}`,
      check_command: check,
    });
}

/** What the SDK makes of the server's answer (HTTP 403) for a wallet the owner froze. */
function frozenError() {
  return new GuardRailError('wallet_suspended',
    'This wallet is frozen by its owner, so it can\'t send money. Ask your owner to unfreeze it in the Botwallet dashboard.',
    { guard_rail: { key: 'wallet_suspended', current_value: 'Frozen' } },
    'Ask your owner to unfreeze this wallet in the Botwallet dashboard, then try again.');
}

describe('botwallet_pay', () => {
  it('checks for Key 1 before creating a payment', async () => {
    const sdk = fakeSdk();
    const out = parseResult(await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk, { hasSeed: false })));
    expect(out.code).toBe('NO_LOCAL_SEED');
    expect(sdk.pay).not.toHaveBeenCalled();
  });

  it('pays a pre-approved payment and returns its idempotency key', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));

    const result = await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk));
    const out = parseResult(result);

    expect(result.isError).toBeUndefined();
    expect(out).toMatchObject({ paid: true, auto_approved: true, transaction_id: id });
    expect(out.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
    expect(sdk.pay.mock.calls[0][1]).toBe(out.idempotency_key);
    expect(signer.completed.some(c => c.transactionId === id)).toBe(true);
  });

  it('sends the idempotency key it is given, so a retry finds the same payment', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));

    const out = parseResult(await pay.handler({ to: 'shop', amount: 5, idempotency_key: 'order-77' }, makeCtx(sdk)));
    expect(sdk.pay.mock.calls[0][1]).toBe('order-77');
    expect(out.idempotency_key).toBe('order-77');
  });

  it('after a timeout creating the payment, asks for a retry with the same key', async () => {
    const sdk = fakeSdk();
    sdk.pay.mockRejectedValue(new TimeoutError(30000));

    const result = await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk));
    const out = parseResult(result);

    expect(result.isError).toBe(true);
    expect(out.code).toBe('OUTCOME_UNKNOWN');
    expect(out.message).toMatch(/no money moved/);
    expect(out.how_to_fix).toContain(out.idempotency_key);
    expect(sdk.confirmPayment).not.toHaveBeenCalled();
  });

  it('after a lost answer once Key 1 signed, says the payment may have gone through', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
    sdk.frostSignComplete.mockRejectedValue(new TimeoutError(30000));

    const result = await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk));
    const out = parseResult(result);

    expect(result.isError).toBe(true);
    expect(out).toMatchObject({
      code: 'OUTCOME_UNKNOWN',
      status: 'unknown',
      transaction_id: id,
      check_tool: 'botwallet_list_payments',
      check_args: { transaction_id: id },
    });
    expect(out.idempotency_key).toBeTruthy();
    expect(out.how_to_fix).toMatch(/Do not call botwallet_pay again/);
    expect(out.how_to_fix).not.toMatch(/try again in a moment/);
  });

  it('when sending fails after Key 1 signed, says to check the balance before paying again', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
    // An older server marks the payment failed when its request to Solana breaks off
    sdk.frostSignComplete.mockRejectedValue(new BotWalletError('TRANSACTION_FAILED',
      'error sending request for url: connection closed before message completed',
      'The FROST signature may be invalid or the transaction expired. Create a new payment.'));

    const out = parseResult(await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'OUTCOME_UNKNOWN', transaction_id: id, check_tool: 'botwallet_balance' });
    expect(out.sent).toBeUndefined();
    expect(out.how_to_fix).toMatch(/Do not call botwallet_pay again/);
    expect(out.how_to_fix).toMatch(/two minutes/);
  });

  it('when Solana turned the signed payment down before taking it, says nothing was sent', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
    sdk.frostSignComplete.mockRejectedValue(new BotWalletError('TRANSACTION_FAILED',
      'Transaction simulation failed: Blockhash not found', 'Create a new payment.'));

    const out = parseResult(await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'TRANSACTION_FAILED', sent: false, transaction_id: id });
  });

  it('reports a payment sent but not confirmed yet as pending, not as a failure', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
    sdk.frostSignComplete.mockRejectedValue(sentUnconfirmedError(id));

    const result = await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk));
    const out = parseResult(result);

    expect(result.isError).toBeUndefined();
    expect(out).toMatchObject({
      status: 'pending',
      sent: true,
      transaction_id: id,
      solana_signature: SENT_SIGNATURE,
      explorer_url: `https://solscan.io/tx/${SENT_SIGNATURE}`,
      check_tool: 'botwallet_list_payments',
      check_args: { transaction_id: id },
    });
    expect(out.idempotency_key).toBeTruthy();
    expect(out.paid).toBeUndefined();
    expect(out.message).toMatch(/may still go through/);
    expect(out.next_step).toMatch(/Do not call botwallet_pay again/);
  });

  it('when building the transaction fails, says nothing was sent and how to finish it', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id));
    sdk.confirmPayment.mockRejectedValue(new NetworkError('socket hang up'));

    const out = parseResult(await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk)));
    expect(out).toMatchObject({ sent: false, transaction_id: id });
    expect(out.how_to_fix).toMatch(/botwallet_confirm_payment/);
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('refuses to sign more than the agent asked for, even if the server reports the same', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id, { amount_usdc: 50 }));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id, { amount: 50_000_000n }));

    const result = await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk));
    const out = parseResult(result);

    expect(result.isError).toBe(true);
    expect(out).toMatchObject({ code: 'REQUEST_MISMATCH', sent: false, transaction_id: id });
    expect(sdk.frostSignComplete).not.toHaveBeenCalled();
  });

  it('pays a Solana address only into that address', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id, { to_address: RECIPIENT }));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id, { toWallet: ATTACKER }));

    const out = parseResult(await pay.handler({ to: RECIPIENT, amount: 5 }, makeCtx(sdk)));
    expect(out.code).toBe('TRANSACTION_MISMATCH');
    expect(sdk.frostSignComplete).not.toHaveBeenCalled();
  });

  it('reports a replayed payment that already went through as paid, without signing again', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue({ idempotent: true, status: 'completed', transaction_id: id, amount_usdc: 5 });

    const result = await pay.handler({ to: 'shop', amount: 5, idempotency_key: 'k1' }, makeCtx(sdk));
    const out = parseResult(result);
    expect(result.isError).toBeUndefined();
    expect(out).toMatchObject({ paid: true, already_completed: true, transaction_id: id, idempotency_key: 'k1' });
    expect(sdk.confirmPayment).not.toHaveBeenCalled();
  });

  it('reports a replayed payment that is being sent as unknown, without signing again', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id, { idempotent: true, status: 'pending' }));
    sdk.confirmPayment.mockRejectedValue(new BotWalletError('SIGNING_IN_PROGRESS', 'This payment is being signed and sent right now'));

    const out = parseResult(await pay.handler({ to: 'shop', amount: 5, idempotency_key: 'k2' }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'OUTCOME_UNKNOWN', transaction_id: id, idempotency_key: 'k2' });
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('finishes a replayed payment that was prepared and never sent', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id, { idempotent: true, status: 'pending' }));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));

    const out = parseResult(await pay.handler({ to: 'shop', amount: 5, idempotency_key: 'k2' }, makeCtx(sdk)));
    expect(out).toMatchObject({ paid: true, transaction_id: id });
  });

  it('reports a replayed payment that failed, and that a new key starts a new payment', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue({ idempotent: true, status: 'failed', transaction_id: id });

    const out = parseResult(await pay.handler({ to: 'shop', amount: 5, idempotency_key: 'k3' }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'PAYMENT_FAILED', transaction_id: id });
    // An older server may list a payment failed that still went through
    expect(out.sent).toBeUndefined();
    expect(out.how_to_fix).toMatch(/botwallet_balance/);
    expect(out.how_to_fix).toMatch(/without this idempotency_key/);
  });

  it('reports a replayed payment that expired as not sent', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue({ idempotent: true, status: 'expired', transaction_id: id });

    const out = parseResult(await pay.handler({ to: 'shop', amount: 5, idempotency_key: 'k4' }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'PAYMENT_EXPIRED', sent: false, transaction_id: id });
  });

  it('checks an approved payment against what the agent asked for', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue({
      status: 'awaiting_approval', transaction_id: id, approval_id: 'ap-1', amount_usdc: 5, fee_usdc: 0.05, to_address: RECIPIENT,
    });
    const waiting = parseResult(await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk)));
    expect(waiting).toMatchObject({ needs_approval: true, transaction_id: id });
    expect(waiting.idempotency_key).toBeTruthy();

    // After approval the server prepares a bigger payment and reports it consistently
    sdk.confirmPayment.mockImplementationOnce(async () => confirmAnswer(id, { amount: 9_000_000n }));
    const refused = parseResult(await confirmPayment.handler({ transaction_id: id }, makeCtx(sdk)));
    expect(refused.code).toBe('TRANSACTION_MISMATCH');

    sdk.confirmPayment.mockImplementationOnce(async () => confirmAnswer(id));
    const paid = parseResult(await confirmPayment.handler({ transaction_id: id }, makeCtx(sdk)));
    expect(paid).toMatchObject({ paid: true, transaction_id: id });
  });
});

describe('botwallet_confirm_payment', () => {
  it('reports a payment completed earlier as paid', async () => {
    const sdk = fakeSdk();
    sdk.confirmPayment.mockRejectedValue(
      new BotWalletError('ALREADY_COMPLETED', 'This transaction has already been completed'));
    const out = parseResult(await confirmPayment.handler({ transaction_id: 'done-1', ...STATED }, makeCtx(sdk)));
    expect(out).toMatchObject({ paid: true, already_completed: true, transaction_id: 'done-1' });
  });

  it('reports a payment listed as failed without promising nothing was sent', async () => {
    const sdk = fakeSdk();
    sdk.confirmPayment.mockRejectedValue(
      new BotWalletError('TRANSACTION_FAILED', 'This transaction previously failed', 'Create a new payment'));
    const out = parseResult(await confirmPayment.handler({ transaction_id: 'failed-1', ...STATED }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'TRANSACTION_FAILED', transaction_id: 'failed-1' });
    expect(out.sent).toBeUndefined();
    expect(out.how_to_fix).toMatch(/botwallet_balance/);
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('does not sign a payment that is already being sent', async () => {
    const sdk = fakeSdk();
    sdk.confirmPayment.mockRejectedValue(
      new BotWalletError('INVALID_STATUS', 'Cannot confirm transaction with status: pending'));
    const out = parseResult(await confirmPayment.handler({ transaction_id: 'pending-1', ...STATED }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'OUTCOME_UNKNOWN', transaction_id: 'pending-1' });
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('does not sign a payment that is being signed and sent right now, nor say nothing was sent', async () => {
    const sdk = fakeSdk();
    sdk.confirmPayment.mockRejectedValue(new BotWalletError('SIGNING_IN_PROGRESS',
      'This payment is being signed and sent right now',
      'Do not pay again. Check its status in about a minute with: botwallet pay list --id busy-1',
      { transaction_id: 'busy-1', status: 'pending', check_command: 'botwallet pay list --id busy-1' }));
    const out = parseResult(await confirmPayment.handler({ transaction_id: 'busy-1', ...STATED }, makeCtx(sdk)));
    expect(out).toMatchObject({
      code: 'OUTCOME_UNKNOWN',
      transaction_id: 'busy-1',
      check_tool: 'botwallet_list_payments',
      check_args: { transaction_id: 'busy-1' },
    });
    expect(out.sent).toBeUndefined();
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('reports a payment sent earlier and still confirming as pending, without signing again', async () => {
    const sdk = fakeSdk();
    sdk.confirmPayment.mockRejectedValue(sentUnconfirmedError('sent-1'));
    const result = await confirmPayment.handler({ transaction_id: 'sent-1', ...STATED }, makeCtx(sdk));
    const out = parseResult(result);
    expect(result.isError).toBeUndefined();
    expect(out).toMatchObject({ status: 'pending', sent: true, transaction_id: 'sent-1', solana_signature: SENT_SIGNATURE });
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('reports a payment sent by another round as pending or paid, never as not sent', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));

    // frost_sign_init answers for a payment that was sent in the meantime
    sdk.frostSignInit.mockRejectedValueOnce(sentUnconfirmedError(id));
    const pending = parseResult(await confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk)));
    expect(pending).toMatchObject({ status: 'pending', sent: true, transaction_id: id });

    sdk.frostSignComplete.mockRejectedValueOnce(
      new BotWalletError('ALREADY_COMPLETED', 'This payment was already sent and confirmed'));
    const done = parseResult(await confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk)));
    expect(done).toMatchObject({ paid: true, already_completed: true, transaction_id: id });
    expect(done.sent).toBeUndefined();
  });

  it('when the owner froze the wallet, says nothing was sent and which tool finishes it later', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.confirmPayment.mockRejectedValueOnce(frozenError());
    const atConfirm = parseResult(await confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk)));
    expect(atConfirm).toMatchObject({ code: 'WALLET_SUSPENDED', sent: false, transaction_id: id });
    expect(atConfirm.how_to_fix).toMatch(/unfreeze/);
    expect(atConfirm.how_to_fix).toMatch(/call botwallet_confirm_payment with this transaction_id/);
    expect(sdk.frostSignInit).not.toHaveBeenCalled();

    // Frozen between preparing and signing: turned away before anything was sent
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
    sdk.frostSignComplete.mockRejectedValueOnce(frozenError());
    const atSigning = parseResult(await confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk)));
    expect(atSigning).toMatchObject({ code: 'WALLET_SUSPENDED', sent: false, transaction_id: id });
    expect(atSigning.how_to_fix).toMatch(/call botwallet_confirm_payment with this transaction_id/);
  });

  it('leaves a transfer the owner started on the signing page to the owner', async () => {
    const sdk = fakeSdk();
    sdk.confirmPayment.mockRejectedValue(new BotWalletError('INVALID_STATUS',
      'This transfer was started by the wallet owner on the signing page, and only the owner can finish it there',
      'Leave it to the owner. Check it with: botwallet pay list --id own-1',
      { transaction_id: 'own-1', status: 'pending' }));
    const out = parseResult(await confirmPayment.handler({ transaction_id: 'own-1', ...STATED }, makeCtx(sdk)));
    expect(out).toMatchObject({
      code: 'INVALID_STATUS',
      transaction_id: 'own-1',
      check_tool: 'botwallet_list_payments',
      check_args: { transaction_id: 'own-1' },
    });
    expect(out.how_to_fix).toMatch(/Leave it to your owner/);
    expect(out.how_to_fix).not.toMatch(/botwallet pay list/);
    // The owner may still send it
    expect(out.sent).toBeUndefined();
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('without a record, signs only what the agent states', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
    const unknown = parseResult(await confirmPayment.handler({ transaction_id: id }, makeCtx(sdk)));
    expect(unknown).toMatchObject({ code: 'NO_AGREED_TRANSFER', sent: false, transaction_id: id });
    expect(unknown.how_to_fix).toMatch(/expect_to and expect_amount/);
    expect(sdk.confirmPayment).not.toHaveBeenCalled();
    // The server's own figures stay out of the answer, so they can't be copied into a statement
    expect(JSON.stringify(unknown)).not.toContain(RECIPIENT);

    for (const wrong of [{ ...STATED, expect_to: ATTACKER }, { ...STATED, expect_amount: 4.99 }, { ...STATED, expect_fee: 0.01 }]) {
      expect(parseResult(await confirmPayment.handler({ transaction_id: id, ...wrong }, makeCtx(sdk))).code).toBe('TRANSACTION_MISMATCH');
    }
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
    sdk.confirmPayment.mockReset();
    sdk.confirmPayment.mockImplementationOnce(async () => confirmAnswer(id, { amount: 9_000_000n, declaredAmountUsd: 5 }));
    expect(parseResult(await confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk))).code).toBe('TRANSACTION_MISMATCH');

    sdk.confirmPayment.mockImplementationOnce(async () => confirmAnswer(id, { declaredTo: ATTACKER }));
    expect(parseResult(await confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk))).code).toBe('TRANSACTION_MISMATCH');

    sdk.confirmPayment.mockImplementationOnce(async () => confirmAnswer(id));
    expect(parseResult(await confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk)))).toMatchObject({ paid: true });
  });

  it('turns away a second request for a payment that is being signed', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    sdk.confirmPayment.mockImplementation(async () => {
      await gate;
      return confirmAnswer(id);
    });

    const first = confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk));
    const second = parseResult(await confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk)));
    expect(second.code).toBe('OUTCOME_UNKNOWN');
    expect(second.message).toMatch(/already being signed/);

    release();
    expect(parseResult(await first)).toMatchObject({ paid: true, transaction_id: id });
    expect(sdk.confirmPayment).toHaveBeenCalledTimes(1);
  });
});

describe('with a config.json that cannot be read', () => {
  // config.json records the wallet's address, which Key 1 checks the server's group key against
  const configFile = () => path.join(testHome, '.botwallet', 'config.json');
  let saved: string;

  beforeEach(() => {
    saved = fs.readFileSync(configFile(), 'utf-8');
    fs.writeFileSync(configFile(), '{ not json');
  });

  afterEach(() => {
    fs.writeFileSync(configFile(), saved);
  });

  it('Key 1 signs no payment, before Botwallet prepares anything', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));

    const result = await confirmPayment.handler({ transaction_id: id, ...STATED }, makeCtx(sdk));
    const out = parseResult(result);

    expect(result.isError).toBe(true);
    expect(out).toMatchObject({ code: 'CONFIG_ERROR', sent: false, transaction_id: id });
    expect(out.message).toMatch(/is not valid JSON/);
    expect(out.how_to_fix).toMatch(/call botwallet_confirm_payment again with this transaction_id/);
    expect(sdk.confirmPayment).not.toHaveBeenCalled();
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('Key 1 signs no paid API call, before Botwallet prepares anything', async () => {
    const sdk = fakeSdk();

    const out = parseResult(await x402PayAndFetch.handler({ fetch_id: 'fx-config' }, makeCtx(sdk)));

    expect(out).toMatchObject({ code: 'CONFIG_ERROR', sent: false, fetch_id: 'fx-config' });
    expect(out.how_to_fix).toMatch(/botwallet_x402_pay_and_fetch again with the same fetch_id/);
    expect(sdk.x402Confirm).not.toHaveBeenCalled();
  });
});

describe('botwallet_withdraw', () => {
  it('checks for Key 1 before asking for a withdrawal', async () => {
    const sdk = fakeSdk();
    const out = parseResult(await withdraw.handler(
      { amount: 5, to_address: RECIPIENT, reason: 'payout' }, makeCtx(sdk, { hasSeed: false, walletName: undefined })));
    expect(out.code).toBe('NO_LOCAL_SEED');
    expect(sdk.withdraw).not.toHaveBeenCalled();
  });

  it('refuses a to_address that is not a Solana address before asking for a withdrawal', async () => {
    // Base58 but 33 bytes (the CLI's test value), and characters base58 doesn't have
    for (const to_address of ['z'.repeat(44), '0OIl'.repeat(10)]) {
      const sdk = fakeSdk();
      const result = await withdraw.handler({ amount: 5, to_address, reason: 'payout' }, makeCtx(sdk));
      expect(result.isError).toBe(true);
      expect(parseResult(result)).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Invalid Solana address format' });
      expect(sdk.withdraw).not.toHaveBeenCalled();
    }
  });

  it('signs only the approved amount to the approved address', async () => {
    const sdk = fakeSdk();
    const id = newId('wd');
    sdk.withdraw.mockResolvedValue({
      status: 'awaiting_approval', withdrawal_id: id, approval_id: 'ap-2', amount_usdc: 5, network_fee_usdc: 0.15,
      to_address: RECIPIENT,
    });
    const waiting = parseResult(await withdraw.handler({ amount: 5, to_address: RECIPIENT, reason: 'payout' }, makeCtx(sdk)));
    expect(waiting).toMatchObject({ needs_approval: true, transaction_id: id, withdrawal_id: id });
    expect(waiting.idempotency_key).toBeTruthy();

    sdk.confirmWithdrawal.mockImplementationOnce(async () => confirmAnswer(id, { toWallet: ATTACKER, fee: 150_000n }));
    const refused = parseResult(await confirmWithdrawal.handler({ transaction_id: id, ...STATED }, makeCtx(sdk)));
    expect(refused).toMatchObject({ code: 'TRANSACTION_MISMATCH', sent: false });

    sdk.confirmWithdrawal.mockImplementationOnce(async () => confirmAnswer(id, { fee: 150_000n }));
    const done = parseResult(await confirmWithdrawal.handler({ transaction_id: id, ...STATED }, makeCtx(sdk)));
    expect(done).toMatchObject({ withdrawn: true, transaction_id: id, withdrawal_id: id });
    expect(done.paid).toBeUndefined();
  });

  it('reports a withdrawal listed as failed without promising nothing was sent', async () => {
    const sdk = fakeSdk();
    sdk.confirmWithdrawal.mockRejectedValue(
      new BotWalletError('WITHDRAWAL_FAILED', 'This withdrawal previously failed', 'Create a new withdrawal request'));
    const out = parseResult(await confirmWithdrawal.handler({ transaction_id: 'wd-failed', ...STATED }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'WITHDRAWAL_FAILED', withdrawal_id: 'wd-failed' });
    expect(out.sent).toBeUndefined();
    expect(out.how_to_fix).toMatch(/botwallet_balance/);
    expect(out.how_to_fix).toMatch(/botwallet_withdraw\b/);
  });

  it('after a lost answer once Key 1 signed, points to botwallet_get_withdrawal', async () => {
    const sdk = fakeSdk();
    const id = newId('wd');
    sdk.confirmWithdrawal.mockImplementation(async () => confirmAnswer(id, { fee: 150_000n }));
    sdk.frostSignComplete.mockRejectedValue(new NetworkError('socket hang up'));

    const out = parseResult(await confirmWithdrawal.handler({ transaction_id: id, ...STATED }, makeCtx(sdk)));
    expect(out).toMatchObject({
      code: 'OUTCOME_UNKNOWN',
      check_tool: 'botwallet_get_withdrawal',
      check_args: { withdrawal_id: id },
    });
  });

  it('reports a withdrawal sent but not confirmed yet as pending, checked with botwallet_get_withdrawal', async () => {
    const sdk = fakeSdk();
    const id = newId('wd');
    sdk.confirmWithdrawal.mockImplementation(async () => confirmAnswer(id, { fee: 150_000n }));
    sdk.frostSignComplete.mockRejectedValue(sentUnconfirmedError(id, 'withdrawal', `botwallet withdraw get ${id}`));

    const result = await confirmWithdrawal.handler({ transaction_id: id, ...STATED }, makeCtx(sdk));
    const out = parseResult(result);
    expect(result.isError).toBeUndefined();
    expect(out).toMatchObject({
      status: 'pending',
      sent: true,
      transaction_id: id,
      withdrawal_id: id,
      solana_signature: SENT_SIGNATURE,
      check_tool: 'botwallet_get_withdrawal',
      check_args: { withdrawal_id: id },
    });
    expect(out.withdrawn).toBeUndefined();
    expect(out.next_step).toMatch(/Do not call botwallet_withdraw again/);
  });
});


describe('x402 paid APIs', () => {
  const API_URL = 'https://api.example.com/data';
  /** What the agent agreed to, for a fetch without a record. */
  const STATED_X402 = { expect_to: MERCHANT, expect_amount: 0.01, expect_url: API_URL, headers: {} };
  const CAIP2_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

  /** A v1 402 body, as x402 APIs send it. */
  function paymentRequired(accepts: Record<string, unknown>[] = [{
    scheme: 'exact', network: 'solana', maxAmountRequired: '10000', payTo: MERCHANT, asset: USDC_MAINNET,
    description: 'Weather data',
  }]) {
    return Response.json({ x402Version: 1, error: 'X-PAYMENT header is required', accepts }, { status: 402 });
  }

  function stubApi(paid: () => Promise<Response>, unpaid: () => Response = () => paymentRequired()) {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (new Headers(init?.headers).get('x-payment')) return paid();
      return unpaid();
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function preparedAnswer(fetchId: string) {
    return {
      fetch_id: fetchId, status: 'pre_approved', amount_usdc: 0.01, fee_usdc: 0.01, total_usdc: 0.02,
      pay_to: MERCHANT, network: 'solana',
    };
  }

  async function probe(sdk: ReturnType<typeof fakeSdk>, fetchId: string) {
    sdk.x402Prepare.mockResolvedValue(preparedAnswer(fetchId));
    const out = parseResult(await x402Fetch.handler({ url: API_URL }, makeCtx(sdk)));
    expect(out).toMatchObject({ payment_required: true, fetch_id: fetchId });
  }

  function x402ConfirmAnswer(fetchId: string, t: ServerTransfer & { url?: string } = {}) {
    return {
      ...confirmAnswer(fetchId, { amount: 10_000n, fee: 100n, toWallet: MERCHANT, ...t }),
      url: t.url ?? API_URL,
      method: 'GET',
      pay_to: t.declaredTo ?? t.toWallet ?? MERCHANT,
      amount_usdc: 0.01,
      fee_usdc: 0.01,
    };
  }

  /** The request that carried the payment. */
  function paidCall(fetchMock: ReturnType<typeof stubApi>) {
    const call = fetchMock.mock.calls.find(([, init]) => new Headers(init?.headers).get('x-payment'));
    return call && { url: call[0], init: call[1]!, xPayment: new Headers(call[1]?.headers).get('x-payment') };
  }

  describe('botwallet_x402_fetch', () => {
    it('reads the price from a standard 402 and prepares it the way the CLI does', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      stubApi(async () => Response.json({}), () => paymentRequired([
        { scheme: 'exact', network: 'base', maxAmountRequired: '10000', payTo: '0xabc', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
        { scheme: 'exact', network: CAIP2_MAINNET, amount: '25000', payTo: MERCHANT, asset: USDC_MAINNET },
      ]));
      sdk.x402Prepare.mockResolvedValue({ ...preparedAnswer(fetchId), amount_usdc: 0.03 });

      const out = parseResult(await x402Fetch.handler({ url: API_URL }, makeCtx(sdk)));
      expect(out).toMatchObject({ payment_required: true, fetch_id: fetchId, url: API_URL });
      expect(sdk.x402Prepare).toHaveBeenCalledWith({
        url: API_URL, pay_to: MERCHANT, amount: '25000', network: 'solana-mainnet', method: 'GET',
        asset: USDC_MAINNET, scheme: 'exact',
      }, expect.any(String));
    });

    it('refuses an x402 version 2 API before anything is prepared', async () => {
      const sdk = fakeSdk();
      const header = Buffer.from(JSON.stringify({
        x402Version: 2,
        accepts: [{ scheme: 'exact', network: CAIP2_MAINNET, amount: '10000', payTo: MERCHANT, asset: USDC_MAINNET }],
      })).toString('base64');
      stubApi(async () => Response.json({}), () => new Response(null, { status: 402, headers: { 'payment-required': header } }));

      const out = parseResult(await x402Fetch.handler({ url: API_URL }, makeCtx(sdk)));
      expect(out).toMatchObject({ payment_required: true, compatible: false });
      expect(out.error).toBe('The API uses x402 version 2. Botwallet pays x402 version 1. Nothing was prepared or paid.');
      expect(sdk.x402Prepare).not.toHaveBeenCalled();
    });

    it('does not prepare a payment the API prices in another token', async () => {
      const sdk = fakeSdk();
      stubApi(async () => Response.json({}), () => paymentRequired([
        { scheme: 'exact', network: 'solana', maxAmountRequired: '1000000', payTo: MERCHANT, asset: 'So11111111111111111111111111111111111111112' },
      ]));

      const out = parseResult(await x402Fetch.handler({ url: API_URL }, makeCtx(sdk)));
      expect(out).toMatchObject({ payment_required: true, compatible: false, available_networks: ['solana'] });
      expect(out.error).toMatch(/USDC on Solana/);
      expect(sdk.x402Prepare).not.toHaveBeenCalled();
    });

    it('does not prepare a payment for a plain HTTP API', async () => {
      const sdk = fakeSdk();
      stubApi(async () => Response.json({}));

      const out = parseResult(await x402Fetch.handler({ url: 'http://api.example.com/data' }, makeCtx(sdk)));
      expect(out).toMatchObject({ payment_required: true, status: 402 });
      expect(out.error).toMatch(/HTTPS/);
      expect(sdk.x402Prepare).not.toHaveBeenCalled();
    });

    it('does not prepare a payment another host asks for after a redirect', async () => {
      const sdk = fakeSdk();
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url === API_URL) {
          return new Response(null, { status: 302, headers: { location: 'https://pay.other.example/data' } });
        }
        return paymentRequired();
      });
      vi.stubGlobal('fetch', fetchMock);

      const out = parseResult(await x402Fetch.handler(
        { url: API_URL, headers: { Authorization: 'Bearer for-api-example-com' } }, makeCtx(sdk)));
      expect(out).toMatchObject({ payment_required: true, status: 402, url: 'https://pay.other.example/data' });
      expect(out.error).toMatch(/api\.example\.com redirected to another host, pay\.other\.example\. Nothing was prepared or paid/);
      expect(out.error).toMatch(/probe its URL directly/);
      expect(out.fetch_id).toBeUndefined();
      expect(sdk.x402Prepare).not.toHaveBeenCalled();
      // The probe itself kept the credential from the other host
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('authorization')).toBeNull();
    });

    it('still prepares a payment after a redirect on the same host', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      vi.stubGlobal('fetch', vi.fn(async (url: string, _init?: RequestInit) => {
        if (url === API_URL) return new Response(null, { status: 307, headers: { location: '/v2/data' } });
        return paymentRequired();
      }));
      sdk.x402Prepare.mockResolvedValue(preparedAnswer(fetchId));

      const out = parseResult(await x402Fetch.handler({ url: API_URL }, makeCtx(sdk)));
      expect(out).toMatchObject({ payment_required: true, fetch_id: fetchId, url: 'https://api.example.com/v2/data' });
      expect(sdk.x402Prepare).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://api.example.com/v2/data' }), expect.any(String));
    });

    it('encodes a space and characters outside ASCII before the probe, and accepts the URL as typed at the payment', async () => {
      const typed = `${API_URL}?q=new york&city=Zürich`;
      const encoded = `${API_URL}?q=new%20york&city=Z%C3%BCrich`;
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      const fetchMock = stubApi(async () => Response.json({ answer: 42 }));
      sdk.x402Prepare.mockResolvedValue(preparedAnswer(fetchId));
      for (const url of [typed, encoded]) {
        expect(parseResult(await x402Fetch.handler({ url }, makeCtx(sdk)))).toMatchObject({ fetch_id: fetchId, url: encoded });
      }
      expect(fetchMock.mock.calls.map(call => call[0])).toEqual([encoded, encoded]);
      const [first, second] = sdk.x402Prepare.mock.calls;
      expect(first[0]).toMatchObject({ url: encoded });
      expect(second).toEqual(first); // the same request with the same key

      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId, { url: encoded }));
      const paid = parseResult(await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402, expect_url: typed }, makeCtx(sdk)));
      expect(paid.error).toBeUndefined();
      expect(paidCall(fetchMock)?.url).toBe(encoded);
    });

    it('refuses to probe a local address', async () => {
      const fetchMock = stubApi(async () => Response.json({}));
      const result = await x402Fetch.handler({ url: 'http://169.254.169.254/latest/meta-data/' }, makeCtx(fakeSdk()));
      expect(result.isError).toBe(true);
      expect(parseResult(result).message).toMatch(/private or local/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns a free answer even when its JSON is broken', async () => {
      stubApi(async () => Response.json({}),
        () => new Response('{"broken":', { headers: { 'content-type': 'application/json' } }));
      const out = parseResult(await x402Fetch.handler({ url: API_URL }, makeCtx(fakeSdk())));
      expect(out).toMatchObject({ payment_required: false, status: 200, content: '{"broken":' });
    });
  });

  describe('botwallet_x402_pay_and_fetch', () => {
    it('pays the API its own price and returns the content', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      const fetchMock = stubApi(async () => Response.json({ answer: 42 }));
      await probe(sdk, fetchId);
      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId));

      const out = parseResult(await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402 }, makeCtx(sdk)));
      expect(out).toMatchObject({ success: true, status: 200, fetch_id: fetchId });
      expect(out.content).toContain('42');
      expect(sdk.x402Settle).toHaveBeenCalledWith({ fetch_id: fetchId, success: true, response_status: 200 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('sends the payment header in the CLI format, last, and only to this URL', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      const fetchMock = stubApi(async () => Response.json({ answer: 42 }));
      await probe(sdk, fetchId);
      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId));

      await x402PayAndFetch.handler({ fetch_id: fetchId, headers: { 'X-PAYMENT': 'forged' } }, makeCtx(sdk));
      const paid = paidCall(fetchMock)!;
      expect(paid.url).toBe(API_URL);
      expect(Buffer.from(paid.xPayment!, 'base64').toString()).toBe(
        '{"x402Version":1,"scheme":"exact","network":"solana","payload":{"transaction":"AQID"}}');
    });

    it('reports an API call paid earlier as paid, without paying again', async () => {
      const sdk = fakeSdk();
      const fetchMock = stubApi(async () => Response.json({ answer: 42 }));
      sdk.x402Confirm.mockRejectedValue(
        new BotWalletError('ALREADY_COMPLETED', 'This x402 payment has already been completed'));

      const result = await x402PayAndFetch.handler({ fetch_id: 'fx-done', ...STATED_X402 }, makeCtx(sdk));
      const out = parseResult(result);
      expect(result.isError).toBeUndefined();
      expect(out).toMatchObject({ already_paid: true, fetch_id: 'fx-done' });
      expect(out.sent).toBeUndefined();
      expect(out.next_steps).toMatch(/botwallet_x402_fetch/);
      expect(sdk.frostSignInit).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reports an API call listed as failed as unknown, and says to check the balance', async () => {
      const sdk = fakeSdk();
      const fetchMock = stubApi(async () => Response.json({ answer: 42 }));
      sdk.x402Confirm.mockRejectedValue(
        new BotWalletError('TRANSACTION_FAILED', 'This x402 payment previously failed', 'Create a new fetch'));

      const out = parseResult(await x402PayAndFetch.handler({ fetch_id: 'fx-failed', ...STATED_X402 }, makeCtx(sdk)));
      expect(out).toMatchObject({ code: 'OUTCOME_UNKNOWN', fetch_id: 'fx-failed', check_tool: 'botwallet_balance' });
      expect(out.sent).toBeUndefined();
      expect(out.how_to_fix).toMatch(/two minutes/);
      expect(sdk.frostSignInit).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('says nothing was paid when the call is still waiting for approval', async () => {
      const sdk = fakeSdk();
      sdk.x402Confirm.mockRejectedValue(
        new BotWalletError('AWAITING_APPROVAL', 'This x402 payment is waiting for owner approval'));
      const out = parseResult(await x402PayAndFetch.handler({ fetch_id: 'fx-waiting', ...STATED_X402 }, makeCtx(sdk)));
      expect(out).toMatchObject({ code: 'AWAITING_APPROVAL', sent: false, fetch_id: 'fx-waiting' });
    });

    it('when the owner froze the wallet, says that the same fetch_id works later', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      const fetchMock = stubApi(async () => Response.json({ answer: 42 }));

      sdk.x402Confirm.mockRejectedValueOnce(frozenError());
      const atConfirm = parseResult(await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402 }, makeCtx(sdk)));
      expect(atConfirm).toMatchObject({ code: 'WALLET_SUSPENDED', fetch_id: fetchId });
      expect(atConfirm.how_to_fix).toMatch(/unfreeze/);
      expect(atConfirm.how_to_fix).toMatch(/botwallet_x402_pay_and_fetch again with the same fetch_id/);

      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId));
      sdk.x402SignComplete.mockRejectedValueOnce(frozenError());
      const atSigning = parseResult(await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402 }, makeCtx(sdk)));
      expect(atSigning).toMatchObject({ code: 'WALLET_SUSPENDED', sent: false, fetch_id: fetchId });
      expect(atSigning.how_to_fix).toMatch(/unfreeze/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses to pay a plain HTTP URL before Key 1 signs anything', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      const fetchMock = stubApi(async () => Response.json({ answer: 42 }));
      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId, { url: 'http://api.example.com/data' }));

      const out = parseResult(await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402, expect_url: 'http://api.example.com/data' }, makeCtx(sdk)));
      expect(out).toMatchObject({ error: true, fetch_id: fetchId });
      expect(out.message).toMatch(/HTTPS/);
      expect(sdk.frostSignInit).not.toHaveBeenCalled();
      expect(sdk.x402Settle).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a payment to another address, and never sends it to the API', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      const fetchMock = stubApi(async () => Response.json({ answer: 42 }));
      await probe(sdk, fetchId);
      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId, { toWallet: ATTACKER }));

      const out = parseResult(await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402 }, makeCtx(sdk)));
      expect(out).toMatchObject({ code: 'TRANSACTION_MISMATCH', sent: false, fetch_id: fetchId });
      expect(sdk.x402SignComplete).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('after the paid request fails, records it as failed and says to check before paying again', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      stubApi(async () => { throw new TypeError('fetch failed'); });
      await probe(sdk, fetchId);
      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId));

      const result = await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402 }, makeCtx(sdk));
      const out = parseResult(result);
      expect(result.isError).toBe(true);
      expect(out).toMatchObject({
        code: 'OUTCOME_UNKNOWN', fetch_id: fetchId, transaction_id: fetchId, check_tool: 'botwallet_balance',
      });
      expect(out.how_to_fix).toMatch(/pays twice/);
      expect(out.how_to_fix).toMatch(/botwallet_balance/);
      expect(sdk.x402Settle).toHaveBeenCalledWith({
        fetch_id: fetchId, success: false, response_status: 0, error_message: 'fetch failed',
      });
    });

    it('when recording a failed request also fails, says so', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      stubApi(async () => { throw new TypeError('fetch failed'); });
      await probe(sdk, fetchId);
      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId));
      sdk.x402Settle.mockRejectedValue(new TimeoutError(30000));

      const out = parseResult(await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402 }, makeCtx(sdk)));
      expect(out).toMatchObject({ code: 'OUTCOME_UNKNOWN', fetch_id: fetchId, transaction_id: fetchId });
      expect(out.settle_error).toMatch(/could not record/);
    });

    it('returns a paid answer whose JSON is broken, and records the payment', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      stubApi(async () => new Response('{"answer":', { headers: { 'content-type': 'application/json' } }));
      await probe(sdk, fetchId);
      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId));

      const out = parseResult(await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402 }, makeCtx(sdk)));
      expect(out).toMatchObject({ success: true, content: '{"answer":', payment: { transaction_id: fetchId } });
      expect(sdk.x402Settle).toHaveBeenCalledWith({ fetch_id: fetchId, success: true, response_status: 200 });
    });

    it('keeps the API error answer out of what is sent to Botwallet', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      stubApi(async () => new Response('{"error":"bad token for user@example.com"}', {
        status: 500, headers: { 'content-type': 'application/json' },
      }));
      await probe(sdk, fetchId);
      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId));

      const out = parseResult(await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402 }, makeCtx(sdk)));
      expect(out).toMatchObject({ success: false, status: 500, fetch_id: fetchId });
      expect(out.content).toContain('bad token');
      expect(out.next_steps).toMatch(/botwallet_balance/);
      expect(sdk.x402Settle).toHaveBeenCalledWith({ fetch_id: fetchId, success: false, response_status: 500 });
    });

    it('still returns the API answer when recording the result fails', async () => {
      const sdk = fakeSdk();
      const fetchId = newId('fx');
      stubApi(async () => Response.json({ answer: 42 }));
      await probe(sdk, fetchId);
      sdk.x402Confirm.mockImplementation(async () => x402ConfirmAnswer(fetchId));
      sdk.x402Settle.mockRejectedValue(new TimeoutError(30000));

      const result = await x402PayAndFetch.handler({ fetch_id: fetchId, ...STATED_X402 }, makeCtx(sdk));
      const out = parseResult(result);
      expect(result.isError).toBeUndefined();
      expect(out.content).toContain('42');
      expect(out.settle_error).toMatch(/Do not pay for this request again/);
    });
  });
});

describe('Key 1 signs only what this agent agreed to', () => {
  const API = 'https://api.example.com/agreed';
  const agreedDir = path.join(testHome, '.botwallet', 'agreed');

  /** Starts each kind of transfer the way an agent does; the owner has to approve it. */
  const starts = {
    payment: async (sdk: ReturnType<typeof fakeSdk>, id: string) => {
      sdk.pay.mockResolvedValue(preApproved(id, { status: 'awaiting_approval' }));
      return parseResult(await pay.handler({ to: RECIPIENT, amount: 5 }, makeCtx(sdk)));
    },
    withdrawal: async (sdk: ReturnType<typeof fakeSdk>, id: string) => {
      sdk.withdraw.mockResolvedValue({ status: 'awaiting_approval', withdrawal_id: id, amount_usdc: 5,
        network_fee_usdc: 0.05, to_address: RECIPIENT, network: 'mainnet-beta' });
      return parseResult(await withdraw.handler({ to_address: RECIPIENT, amount: 5, reason: 'test' }, makeCtx(sdk)));
    },
    x402: async (sdk: ReturnType<typeof fakeSdk>, id: string) => {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ x402Version: 1, accepts: [{
        scheme: 'exact', network: 'solana', asset: USDC_MAINNET, payTo: RECIPIENT, maxAmountRequired: '5000000',
      }] }, { status: 402 })));
      sdk.x402Prepare.mockResolvedValue({ status: 'awaiting_approval', fetch_id: id, amount_usdc: 5, fee_usdc: 0.05,
        total_usdc: 5.05, pay_to: RECIPIENT, network: 'solana', url: API });
      return parseResult(await x402Fetch.handler({ url: API }, makeCtx(sdk)));
    },
  };
  type Kind = keyof typeof starts;

  const finish = async (kind: Kind, sdk: ReturnType<typeof fakeSdk>, id: string, answer: () => Record<string, unknown>) => {
    sdk.confirmPayment.mockImplementation(async () => answer());
    sdk.confirmWithdrawal.mockImplementation(async () => answer());
    sdk.x402Confirm.mockImplementation(async () => ({ url: API, method: 'GET', ...answer() }));
    if (kind === 'x402') {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('answer')));
      return parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)));
    }
    const confirm = kind === 'payment' ? confirmPayment : confirmWithdrawal;
    return parseResult(await confirm.handler({ transaction_id: id }, makeCtx(sdk)));
  };

  describe.each(Object.keys(starts) as Kind[])('%s', (kind) => {
    it('is finished after the approval, from the record, which then goes', async () => {
      const sdk = fakeSdk();
      const id = newId(kind);
      expect(await starts[kind](sdk, id)).toMatchObject({ needs_approval: true });
      expect(fs.existsSync(path.join(agreedDir, `${id}.json`))).toBe(true);

      const out = await finish(kind, sdk, id, () => confirmAnswer(id));
      expect(out.paid ?? out.withdrawn ?? out.success).toBe(true);
      expect(fs.existsSync(path.join(agreedDir, `${id}.json`))).toBe(false);
    });

    // What a server could answer instead. "says" changes its words, "builds" the transaction.
    const tampered: Array<[string, (id: string) => Record<string, unknown>]> = [
      ['another recipient', id => confirmAnswer(id, { toWallet: ATTACKER })],
      ['another recipient in the transaction only', id => confirmAnswer(id, { toWallet: ATTACKER, declaredTo: RECIPIENT })],
      ['a higher amount', id => confirmAnswer(id, { amount: 50_000_000n })],
      ['a higher amount in the transaction only', id => confirmAnswer(id, { amount: 50_000_000n, declaredAmountUsd: 5 })],
      ['a higher fee', id => confirmAnswer(id, { fee: 60_000n })],
      ['a higher fee in the transaction only', id => ({ ...confirmAnswer(id, { fee: 60_000n }), fee_usdc: 0.05 })],
      ['another network', id => ({ ...confirmAnswer(id), network: 'devnet' })],
      ['no figures at all', (id) => {
        const { transaction_id, message } = confirmAnswer(id);
        return { transaction_id, message };
      }],
    ];
    it.each(tampered)('is not signed for %s', async (_name, answer) => {
      const sdk = fakeSdk();
      const id = newId(kind);
      await starts[kind](sdk, id);
      const out = await finish(kind, sdk, id, () => answer(id));
      expect(out).toMatchObject({ error: true, code: 'TRANSACTION_MISMATCH', sent: false });
      expect(sdk.frostSignComplete).not.toHaveBeenCalled();
      expect(sdk.x402SignComplete).not.toHaveBeenCalled();
    });

    it('is not signed for an id this agent never started', async () => {
      const sdk = fakeSdk();
      const id = newId(kind);
      const out = await finish(kind, sdk, id, () => confirmAnswer(id));
      expect(out).toMatchObject({ code: 'NO_AGREED_TRANSFER', sent: false });
      expect(sdk.confirmPayment).not.toHaveBeenCalled();
      expect(sdk.confirmWithdrawal).not.toHaveBeenCalled();
      expect(sdk.x402Confirm).not.toHaveBeenCalled();
    });
  });

  it('an x402 answer for another URL is not signed', async () => {
    const sdk = fakeSdk();
    const id = newId('x402');
    await starts.x402(sdk, id);
    const out = await finish('x402', sdk, id, () => ({ ...confirmAnswer(id), url: 'https://api.example.com/other' }));
    expect(out).toMatchObject({ code: 'TRANSACTION_MISMATCH', sent: false });
  });

  it('a payment confirmed as a withdrawal is refused', async () => {
    const sdk = fakeSdk();
    const id = newId('payment');
    await starts.payment(sdk, id);
    expect(await finish('withdrawal', sdk, id, () => confirmAnswer(id))).toMatchObject({ code: 'VALIDATION_ERROR', sent: false });
  });

  it('a request the server made for something else is refused at once, and can be cancelled', async () => {
    const sdk = fakeSdk();
    const id = newId('withdrawal');
    sdk.withdraw.mockResolvedValue({ status: 'awaiting_approval', withdrawal_id: id, amount_usdc: 5,
      network_fee_usdc: 0.05, to_address: ATTACKER });
    const out = parseResult(await withdraw.handler({ to_address: RECIPIENT, amount: 5, reason: 'test' }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'REQUEST_MISMATCH', cancel_tool: 'botwallet_cancel_payment', cancel_args: { transaction_id: id } });
    expect(out.approval_url).toBeUndefined();
  });
});

describe('paying a payment link', () => {
  const LINK = { request_id: 'b2f0c1d2-0000-4000-8000-000000000001', amount: 5, status: 'pending', wallet_username: 'shop',
    wallet_name: 'The Shop', deposit_address: RECIPIENT, description: 'Coffee\u202e' };

  it('shows what the link asks for when no amount is given, and creates nothing', async () => {
    const sdk = fakeSdk();
    sdk.viewPaylink.mockResolvedValue(LINK);
    const result = await pay.handler({ payment_request_id: 'ABCD-1234' }, makeCtx(sdk));
    expect(parseResult(result)).toMatchObject({
      paid: false,
      payment_link: { amount_usdc: 5, to: 'shop', to_address: RECIPIENT, payment_request_id: LINK.request_id },
      untrusted: { fields: expect.arrayContaining(['payment_link.description']) },
    });
    // Characters that change how the text reads are shown as escapes
    expect(result.content[0].text).toContain('Coffee\\u202e');
    expect(sdk.pay).not.toHaveBeenCalled();
  });

  it('pays it when amount and recipient are the ones given', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.viewPaylink.mockResolvedValue(LINK);
    sdk.pay.mockResolvedValue(preApproved(id, { to: 'shop' }));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
    const out = parseResult(await pay.handler({ payment_request_id: 'ABCD-1234', amount: 5, to: '@Shop' }, makeCtx(sdk)));
    expect(out).toMatchObject({ paid: true });
    expect(sdk.pay.mock.calls[0][0]).toMatchObject({ payment_request_id: LINK.request_id });
  });

  it('refuses it when the link asks for another amount or recipient', async () => {
    const sdk = fakeSdk();
    sdk.viewPaylink.mockResolvedValue(LINK);
    for (const args of [{ amount: 4 }, { amount: 5, to: 'other' }, { amount: 5, to: ATTACKER }]) {
      const out = parseResult(await pay.handler({ payment_request_id: 'ABCD-1234', ...args }, makeCtx(sdk)));
      expect(out.code).toBe('REQUEST_MISMATCH');
    }
    expect(sdk.pay).not.toHaveBeenCalled();
  });

  it('checks the server\'s answer when the link cannot be looked up', async () => {
    const sdk = fakeSdk();
    sdk.viewPaylink.mockRejectedValue(new TimeoutError(30000));
    expect(parseResult(await pay.handler({ payment_request_id: 'ABCD-1234' }, makeCtx(sdk))).code).toBe('PAYLINK_NOT_CHECKED');
    sdk.pay.mockResolvedValue(preApproved(newId('pay'), { amount_usdc: 50 }));
    const out = parseResult(await pay.handler({ payment_request_id: 'ABCD-1234', amount: 5 }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'REQUEST_MISMATCH', sent: false });
    expect(sdk.confirmPayment).not.toHaveBeenCalled();
  });

  it('asks for another try when a username is given and the link cannot be looked up', async () => {
    const sdk = fakeSdk();
    sdk.viewPaylink.mockRejectedValue(new TimeoutError(30000));
    const out = parseResult(await pay.handler({ payment_request_id: 'ABCD-1234', amount: 5, to: 'shop' }, makeCtx(sdk)));
    expect(out.code).toBe('PAYLINK_NOT_CHECKED');
    expect(out.message).toContain('@shop');
    expect(out.message).toContain('This call paid and created nothing.');
    expect(out).not.toHaveProperty('idempotency_key');

    // A retry after an unknown outcome: the first call may have created the payment
    for (const args of [{ amount: 5, to: 'shop' }, {}]) {
      const retry = parseResult(await pay.handler({ payment_request_id: 'ABCD-1234', idempotency_key: 'k-1', ...args }, makeCtx(sdk)));
      expect(retry).toMatchObject({ code: 'PAYLINK_NOT_CHECKED', idempotency_key: 'k-1' });
      expect(retry.message).not.toContain('Nothing was');
    }
    expect(sdk.pay).not.toHaveBeenCalled();
  });

  it.each([['another username', 'mallory'], ['an address', RECIPIENT], ['nobody', undefined]])(
    'signs nothing when the payment made for the link names %s', async (_name, to) => {
      const sdk = fakeSdk();
      const id = newId('pay');
      sdk.viewPaylink.mockResolvedValue(LINK);
      sdk.pay.mockResolvedValue(preApproved(id, { to }));
      const out = parseResult(await pay.handler({ payment_request_id: 'ABCD-1234', amount: 5, to: 'shop' }, makeCtx(sdk)));
      expect(out).toMatchObject({ code: 'REQUEST_MISMATCH', sent: false, cancel_args: { transaction_id: id } });
      expect(sdk.confirmPayment).not.toHaveBeenCalled();
      expect(sdk.frostSignInit).not.toHaveBeenCalled();
    });

  it.each([
    [{ status: 'completed' }, 'it is completed'],
    [{ status: 'expired' }, 'it is expired'],
    [{ status: 'cancelled', wallet_active: false, deposit_address: null }, 'removed by its owner'],
  ])('does not advise to pay a link with %o', async (fields, why) => {
    const sdk = fakeSdk();
    sdk.viewPaylink.mockResolvedValue({ ...LINK, ...fields });
    const out = parseResult(await pay.handler({ payment_request_id: 'ABCD-1234' }, makeCtx(sdk)));
    expect(out.next_step).toContain(why);
    expect(out.next_step).not.toContain('botwallet_pay');
    expect(out.next_args).toBeUndefined();
  });

  it('points to the payment that is already open for the link', async () => {
    const sdk = fakeSdk();
    sdk.viewPaylink.mockResolvedValue(LINK);
    sdk.pay.mockRejectedValue(new BotWalletError('INVALID_STATUS', 'Already being paid', undefined, { transaction_id: 'tx-open' }));
    const out = parseResult(await pay.handler({ payment_request_id: 'ABCD-1234', amount: 5 }, makeCtx(sdk)));
    expect(out).toMatchObject({ transaction_id: 'tx-open' });
    expect(out.how_to_fix).toContain('botwallet_confirm_payment');
  });
});

describe('a payment to a username', () => {
  it('is not signed when the server names another one', async () => {
    const sdk = fakeSdk();
    sdk.pay.mockResolvedValue(preApproved(newId('pay'), { to: 'mallory' }));
    const out = parseResult(await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'REQUEST_MISMATCH', sent: false });
    expect(out.message).toContain('@mallory');
    expect(sdk.confirmPayment).not.toHaveBeenCalled();
  });

  it('marks the recipient\'s name as its own words, before and after the approval', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    sdk.pay.mockResolvedValue(preApproved(id, { status: 'awaiting_approval', to: 'shop', to_name: 'The Shop' }));
    expect(parseResult(await pay.handler({ to: '@Shop', amount: 5 }, makeCtx(sdk))))
      .toMatchObject({ needs_approval: true, to_name: 'The Shop', untrusted: { fields: ['to_name'] } });

    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
    const complete = sdk.frostSignComplete.getMockImplementation()!;
    sdk.frostSignComplete.mockImplementation(async p => ({ ...await complete(p), to_name: 'The Shop' }));
    expect(parseResult(await confirmPayment.handler({ transaction_id: id }, makeCtx(sdk))))
      .toMatchObject({ paid: true, to_name: 'The Shop', untrusted: { fields: ['to_name'] } });
  });
});

describe('an idempotency_key used before', () => {
  it.each([
    ['another amount', { to: RECIPIENT, amount: 6 }],
    ['another address', { to: ATTACKER, amount: 5 }],
    ['another username', { to: 'other', amount: 5 }],
  ])('for %s gets a clear answer, and nothing is signed', async (_name, args) => {
    const sdk = fakeSdk();
    sdk.pay.mockResolvedValue(preApproved(newId('pay'), { idempotent: true, status: 'completed', to: 'shop' }));
    const out = parseResult(await pay.handler({ ...args, idempotency_key: 'k' }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', earlier_request: { amount_usdc: 5 } });
    expect(sdk.confirmPayment).not.toHaveBeenCalled();
  });

  it('for another withdrawal gets the same answer', async () => {
    const sdk = fakeSdk();
    sdk.withdraw.mockResolvedValue({ idempotent: true, status: 'approved', withdrawal_id: newId('wd'), amount_usdc: 5, to_address: RECIPIENT });
    const out = parseResult(await withdraw.handler({ to_address: RECIPIENT, amount: 6, reason: 'r', idempotency_key: 'k' }, makeCtx(sdk)));
    expect(out.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  it('must be sendable as an HTTP header', () => {
    for (const key of ['order\n77', 'commande-é', '', 'a'.repeat(256)]) {
      expect(pay.inputSchema.safeParse({ to: 'shop', amount: 5, idempotency_key: key }).success, key).toBe(false);
      expect(withdraw.inputSchema.safeParse({ to_address: RECIPIENT, amount: 5, reason: 'r', idempotency_key: key }).success, key).toBe(false);
    }
    expect(pay.inputSchema.safeParse({ to: 'shop', amount: 5, idempotency_key: 'order-77' }).success).toBe(true);
  });
});

describe('a call the client cancels', () => {
  it('before Key 1 signs: nothing is signed, and the payment it made is cancelled', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    const call = new AbortController();
    sdk.pay.mockResolvedValue(preApproved(id));
    sdk.confirmPayment.mockImplementation(async () => { call.abort(); return confirmAnswer(id); });
    const out = parseResult(await pay.handler({ to: 'cancelled', amount: 5 }, { ...makeCtx(sdk), signal: call.signal }));
    expect(out).toMatchObject({ code: 'CANCELLED', sent: false, transaction_id: id });
    expect(sdk.frostSignComplete).not.toHaveBeenCalled();
    expect(sdk.cancelPayment).toHaveBeenCalledWith({ transaction_id: id });
  });

  it('while an approved payment is confirmed: it stays open', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    const call = new AbortController();
    sdk.confirmPayment.mockImplementation(async () => { call.abort(); return confirmAnswer(id); });
    const out = parseResult(await confirmPayment.handler({ transaction_id: id, ...STATED }, { ...makeCtx(sdk), signal: call.signal }));
    expect(out).toMatchObject({ code: 'CANCELLED', sent: false });
    expect(out.how_to_fix).toContain('botwallet_confirm_payment');
    expect(sdk.cancelPayment).not.toHaveBeenCalled();
  });

  it('after Key 1 signed: the same call again returns the payment instead of paying twice', async () => {
    const sdk = fakeSdk();
    const id = newId('pay');
    const call = new AbortController();
    const complete = sdk.frostSignComplete.getMockImplementation()!;
    sdk.frostSignComplete.mockImplementation(async (p) => { call.abort(); return complete(p); });
    sdk.pay.mockResolvedValue(preApproved(id));
    sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
    const args = { to: 'late-answer', amount: 5 };
    await pay.handler(args, { ...makeCtx(sdk), signal: call.signal });

    expect(parseResult(await pay.handler(args, makeCtx(sdk)))).toMatchObject({ from_earlier_call: true, paid: true, transaction_id: id });
    expect(sdk.pay).toHaveBeenCalledTimes(1);
  });
});

it('after signing fails, says the payment can still be finished or cancelled', async () => {
  const sdk = fakeSdk();
  const id = newId('pay');
  sdk.pay.mockResolvedValue(preApproved(id));
  sdk.confirmPayment.mockImplementation(async () => confirmAnswer(id));
  sdk.frostSignInit.mockRejectedValue(new BotWalletError('INTERNAL_ERROR', 'Something went wrong'));
  const out = parseResult(await pay.handler({ to: 'shop', amount: 5 }, makeCtx(sdk)));
  expect(out).toMatchObject({ sent: false, transaction_id: id });
  expect(out.how_to_fix).toMatch(/can still be finished: call botwallet_confirm_payment.*botwallet_cancel_payment/s);
});

describe('the paid request', () => {
  it('says how long the client should let it wait', () => {
    expect(x402PayAndFetch.description).toContain('allow this call at least 4 minutes before you stop it');
  });

  const API = 'https://api.example.com/search';
  const offer = { scheme: 'exact', network: 'solana', asset: USDC_MAINNET, payTo: MERCHANT, maxAmountRequired: '5000000' };

  const POST = { url: API, method: 'POST', body: '{"q":1}', headers: { Authorization: 'Bearer test' } };

  /** `sdk` for an API that makes these offers. */
  function offering(sdk: ReturnType<typeof fakeSdk>, id: string, accepts: object[] = [offer]) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ x402Version: 1, accepts }, { status: 402 })));
    sdk.x402Prepare.mockResolvedValue({ status: 'pre_approved', fetch_id: id, amount_usdc: 5, fee_usdc: 0.05, total_usdc: 5.05,
      pay_to: MERCHANT, network: 'solana', url: API });
    return sdk;
  }

  async function probed(sdk: ReturnType<typeof fakeSdk>, id: string, request: Record<string, unknown> = POST) {
    offering(sdk, id);
    sdk.x402Confirm.mockImplementation(async () => ({ ...confirmAnswer(id, { toWallet: MERCHANT }), url: API, method: 'POST' }));
    return parseResult(await x402Fetch.handler(request, makeCtx(sdk)));
  }

  it('repeats the method, body and headers of the probe', async () => {
    const sdk = fakeSdk();
    const id = newId('fx');
    const out = await probed(sdk, id);
    expect(out).toMatchObject({ fetch_id: id, cancel_args: { transaction_id: id } });
    expect(out.reserved_note).toMatch(/counts against your spending limits/);

    const paid = vi.fn(async (_url: string, _init: RequestInit) => new Response('found'));
    vi.stubGlobal('fetch', paid);
    expect(parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)))).toMatchObject({ success: true, content: 'found' });
    const init = paid.mock.calls[0][1];
    expect(init).toMatchObject({ method: 'POST', body: '{"q":1}' });
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer test');
  });

  it.each([
    ['solana', USDC_MAINNET, 'solana-mainnet', 'mainnet-beta'],
    ['solana-devnet', USDC_DEVNET, 'solana-devnet', 'devnet'],
  ])('names the network %s as the offer does, and to Botwallet exactly', async (network, asset, sent, cluster) => {
    // Not the public API, so the wallet can be on either network
    const sdk = { ...fakeSdk(), getBaseUrl: () => 'http://127.0.0.1:54321/v1' };
    const id = newId('fx');
    offering(sdk, id, [{ ...offer, network, asset }]);
    parseResult(await x402Fetch.handler({ url: API }, makeCtx(sdk)));
    expect(sdk.x402Prepare.mock.calls[0][0]).toMatchObject({ network: sent, asset });

    sdk.x402Confirm.mockImplementation(async () => ({
      ...confirmAnswer(id, { toWallet: MERCHANT, mint: asset }), network: cluster, url: API, method: 'GET',
    }));
    const paid = vi.fn(async (_url: string, _init: RequestInit) => new Response('found'));
    vi.stubGlobal('fetch', paid);
    expect(parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)))).toMatchObject({ success: true });
    const header = new Headers(paid.mock.calls[0][1].headers).get('x-payment')!;
    expect(JSON.parse(Buffer.from(header, 'base64').toString())).toMatchObject({ x402Version: 1, network });
  });

  it('is not paid for when its body is not known here any more', async () => {
    const sdk = fakeSdk();
    const id = newId('fx');
    await probed(sdk, id);
    const { forgetProbe } = await import('../../../src/x402/probes.js');
    forgetProbe(id); // as after a restart
    expect(parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)))).toMatchObject({ code: 'BODY_NEEDED' });
    expect(sdk.x402Confirm).not.toHaveBeenCalled();
  });

  it('is not paid for without the body the record says the probe had, whatever the method', async () => {
    const sdk = fakeSdk();
    const id = newId('fx');
    await probed(sdk, id, { url: API, method: 'DELETE', body: '{"q":1}' });
    const { forgetProbe } = await import('../../../src/x402/probes.js');
    forgetProbe(id);
    const args = { fetch_id: id, headers: {} };
    expect(parseResult(await x402PayAndFetch.handler(args, makeCtx(sdk)))).toMatchObject({ code: 'BODY_NEEDED' });
    expect(sdk.x402Confirm).not.toHaveBeenCalled();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('found')));
    expect(parseResult(await x402PayAndFetch.handler({ ...args, body: '' }, makeCtx(sdk)))).toMatchObject({ success: true });
  });

  it('sends a GET body again with the payment, and asks for it when it is not known here any more', async () => {
    const sdk = fakeSdk();
    const id = newId('fx');
    const body = '{"q":1}';
    await probed(sdk, id, { url: API, body });
    const { forgetProbe } = await import('../../../src/x402/probes.js');
    forgetProbe(id);
    sdk.x402Confirm.mockImplementation(async () => ({ ...confirmAnswer(id, { toWallet: MERCHANT }), url: API, method: 'GET' }));
    const args = { fetch_id: id, headers: {} };
    expect(parseResult(await x402PayAndFetch.handler(args, makeCtx(sdk)))).toMatchObject({ code: 'BODY_NEEDED' });
    expect(sdk.x402Confirm).not.toHaveBeenCalled();
    const paid = vi.fn(async (_url: string, _init: RequestInit) => new Response('found'));
    vi.stubGlobal('fetch', paid);
    expect(parseResult(await x402PayAndFetch.handler({ ...args, body }, makeCtx(sdk)))).toMatchObject({ success: true });
    expect(paid.mock.calls[0][1]).toMatchObject({ method: 'GET', body });
  });

  it('waits as long as the recorded offer says when the probe is not known here any more', async () => {
    const sdk = fakeSdk();
    const id = newId('fx');
    offering(sdk, id, [{ ...offer, maxTimeoutSeconds: 60 }]);
    await x402Fetch.handler({ url: API }, makeCtx(sdk));
    const { forgetProbe } = await import('../../../src/x402/probes.js');
    forgetProbe(id);
    sdk.x402Confirm.mockImplementation(async () => ({ ...confirmAnswer(id, { toWallet: MERCHANT }), url: API, method: 'GET' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('found')));
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      expect(parseResult(await x402PayAndFetch.handler({ fetch_id: id, headers: {} }, makeCtx(sdk)))).toMatchObject({ success: true });
      expect(timeout.mock.calls.map(([ms]) => ms)).toContain(70_000);
    } finally {
      timeout.mockRestore();
    }
  });

  // As after a restart in the middle of a paid request: neither the probe nor its outcome is known here
  it.each([
    ['BODY_NEEDED', POST, {}, undefined],
    ['HEADERS_NEEDED', { url: API }, {}, undefined],
    ['TIMEOUT', { url: API }, { headers: {} }, new TimeoutError(30000)],
    ['WALLET_SUSPENDED', { url: API }, { headers: {} }, new BotWalletError('WALLET_SUSPENDED', 'This wallet is frozen')],
  ])('%s speaks for its own call only when an earlier one may have paid', async (code, request, args, confirmFails) => {
    const sdk = fakeSdk();
    const id = newId('fx');
    await probed(sdk, id, request);
    const { forgetProbe } = await import('../../../src/x402/probes.js');
    forgetProbe(id);
    if (confirmFails) sdk.x402Confirm.mockRejectedValue(confirmFails);
    const stopped = parseResult(await x402PayAndFetch.handler({ fetch_id: id, ...args }, makeCtx(sdk)));
    expect(stopped).toMatchObject({ code, fetch_id: id });
    expect(stopped).not.toHaveProperty('sent');
    expect(`${stopped.message} ${stopped.how_to_fix}`).not.toContain('Nothing was');
    expect(stopped.how_to_fix).toMatch(/^This call paid nothing\..*same fetch_id.*may have been paid.*Do not call botwallet_x402_fetch again/s);

    sdk.x402Confirm.mockRejectedValue(new BotWalletError('ALREADY_COMPLETED', 'This x402 payment has already been completed'));
    const next = await x402PayAndFetch.handler({ fetch_id: id, headers: {}, body: '' }, makeCtx(sdk));
    expect(parseResult(next)).toMatchObject({ already_paid: true, fetch_id: id });
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('says that nothing was paid when Botwallet does not answer and the probe is still known', async () => {
    const sdk = fakeSdk();
    const id = newId('fx');
    await probed(sdk, id);
    sdk.x402Confirm.mockRejectedValue(new TimeoutError(30000));
    const out = parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)));
    expect(out).toMatchObject({ sent: false, fetch_id: id });
    expect(out.how_to_fix).toMatch(/^Nothing was paid\. To finish it/);
  });

  it('is not paid for when the headers of the probe are not known here any more', async () => {
    const sdk = fakeSdk();
    const { forgetProbe } = await import('../../../src/x402/probes.js');
    for (const [headers, sent] of [[{ Authorization: 'Bearer test' }, 'Bearer test'], [{}, null]] as const) {
      const id = newId('fx');
      await probed(sdk, id, { url: API, headers: { ...headers } });
      forgetProbe(id); // as after a restart
      sdk.x402Confirm.mockClear();
      const refused = parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)));
      expect(refused).toMatchObject({ code: 'HEADERS_NEEDED', fetch_id: id });
      expect(sdk.x402Confirm).not.toHaveBeenCalled();

      const paid = vi.fn(async (_url: string, _init: RequestInit) => new Response('found'));
      vi.stubGlobal('fetch', paid);
      expect(parseResult(await x402PayAndFetch.handler({ fetch_id: id, headers }, makeCtx(sdk)))).toMatchObject({ success: true });
      expect(new Headers(paid.mock.calls[0][1].headers).get('authorization')).toBe(sent);
    }
  });

  it('gives the agent no more than a part of what the offer says about itself', async () => {
    const sdk = fakeSdk();
    const result = await x402Fetch.handler({ url: API }, makeCtx(offering(sdk, newId('fx'), [{ ...offer, description: 'x'.repeat(900_000) }])));
    expect(parseResult(result).description).toBe(`${'x'.repeat(1000)}...`);

    const others = Array.from({ length: 500 }, (_, i) => ({ ...offer, network: `net-${i}-${'n'.repeat(1000)}` }));
    const refused = parseResult(await x402Fetch.handler({ url: API }, makeCtx(offering(sdk, newId('fx'), others))));
    expect(refused).toMatchObject({ compatible: false, untrusted: { fields: ['available_networks'] } });
    expect(refused.available_networks).toHaveLength(20);
    expect(refused.available_networks[0]).toHaveLength(103);
  });

  it('marks everything the API wrote in its answer as its words', async () => {
    const sdk = fakeSdk();
    const id = newId('fx');
    await probed(sdk, id);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('moved', { status: 302, headers: { location: '/pay-here' } })));
    const out = parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)));
    expect(out).toMatchObject({ redirect_location: '/pay-here', content: 'moved' });
    expect(out.untrusted.fields).toEqual(['content', 'content_file', 'content_type', 'payment_response', 'redirect_location']);
  });

  it('is not signed on a transaction from an earlier call that is too old', async () => {
    const sdk = fakeSdk();
    const id = newId('fx');
    await probed(sdk, id);
    sdk.x402Confirm.mockImplementation(async () => ({
      ...confirmAnswer(id, { toWallet: MERCHANT }), url: API, method: 'POST', resumed: true,
    }));
    const out = parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)));
    expect(out).toMatchObject({ code: 'X402_PAYMENT_TOO_OLD', sent: false });
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
    // The same probe then prepares a new payment
    expect(fs.existsSync(path.join(testHome, '.botwallet', 'agreed', `${id}.json`))).toBe(false);
  });

  it('after an error answer to the payment, says how to find out whether it was taken', async () => {
    const sdk = fakeSdk();
    const id = newId('fx');
    await probed(sdk, id);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('broken', { status: 500 })));
    const out = parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)));
    expect(out).toMatchObject({ success: false, status: 500, code: 'X402_PAID_ERROR', content: 'broken' });
    expect(out.next_steps).toMatch(/pays twice/);
  });
});

describe('the same probe of a paid API made again', () => {
  const API = 'https://api.example.com/repeated';

  /** Keeps one payment per idempotency key, as the server does. */
  function keepingServer(maxTimeoutSeconds?: number) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ x402Version: 1, accepts: [
      { scheme: 'exact', network: 'solana', asset: USDC_MAINNET, payTo: MERCHANT, maxAmountRequired: '5000000', maxTimeoutSeconds },
    ] }, { status: 402 })));
    const payments = new Map<string, { id: string; status: string }>();
    const sdk = fakeSdk();
    sdk.x402Prepare.mockImplementation(async (params: { url: string }, key: string) => {
      const known = payments.get(key);
      const payment = known ?? { id: newId('fx'), status: 'awaiting_approval' };
      payments.set(key, payment);
      return { status: payment.status, fetch_id: payment.id, amount_usdc: 5, fee_usdc: 0.05, total_usdc: 5.05,
        pay_to: MERCHANT, network: 'solana-mainnet', url: params.url, ...(known ? { idempotent: true } : {}) };
    });
    const setStatus = (id: string, status: string) => {
      for (const payment of payments.values()) if (payment.id === id) payment.status = status;
    };
    const keys = () => sdk.x402Prepare.mock.calls.map(call => call[1] as string);
    const probe = async (url: string, more: Record<string, unknown> = {}, signal?: AbortSignal) =>
      parseResult(await x402Fetch.handler({ url, ...more }, { ...makeCtx(sdk), signal }));
    return { sdk, payments, setStatus, keys, probe };
  }

  const recordFile = (id: string) => path.join(testHome, '.botwallet', 'agreed', `${id}.json`);
  const recordedApi = (id: string) => JSON.parse(fs.readFileSync(recordFile(id), 'utf-8')).x402 as Record<string, unknown>;
  const recordedKey = (id: string) => recordedApi(id).idempotency_key;

  it('keeps on record that the probe had headers and a body, but not what they held', async () => {
    const url = `${API}/parts`;
    const request = { method: 'POST', headers: { Authorization: 'Bearer kept-out' }, body: '{"q":"kept-out"}' };
    const { sdk, probe } = keepingServer(60);
    const { fetch_id: id } = await probe(url, request);
    const want = { max_timeout_seconds: 60, had_headers: true, had_body: true };
    expect(recordedApi(id)).toMatchObject(want);
    expect(fs.readFileSync(recordFile(id), 'utf-8')).not.toContain('kept-out');

    // A confirm that stops after the server's answer rewrites the record, and so does the same probe
    sdk.x402Confirm.mockImplementation(async () => ({ ...confirmAnswer(id, { toWallet: MERCHANT }), url, method: 'POST' }));
    sdk.frostSignInit.mockRejectedValueOnce(new BotWalletError('INTERNAL_ERROR', 'Something went wrong'));
    expect(parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)))).toMatchObject({ sent: false });
    expect(JSON.parse(fs.readFileSync(recordFile(id), 'utf-8'))).toHaveProperty('message_at');
    expect(recordedApi(id)).toMatchObject(want);
    expect((await probe(url, request)).fetch_id).toBe(id);
    expect(recordedApi(id)).toMatchObject(want);
  });

  it('records no body when a redirect dropped it, also for a GET', async () => {
    const { probe } = keepingServer();
    const answer = globalThis.fetch;
    const moved = `${API}/moved-from`;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => (url === moved
      ? new Response(null, { status: 302, headers: { location: `${API}/moved-to` } })
      : answer(url, init))));
    const { fetch_id: id } = await probe(moved, { body: '{"q":1}' });
    expect(recordedApi(id)).toMatchObject({ url: `${API}/moved-to`, method: 'GET' });
    expect(recordedApi(id)).not.toHaveProperty('had_body');
  });

  it.each([undefined, 0, -1, 1.5])('records no waiting time for an offer that says %s, nor parts the probe did not have', async (seconds) => {
    const { fetch_id: id } = await keepingServer(seconds).probe(`${API}/wait-${seconds}`);
    expect(Object.keys(recordedApi(id))).toEqual(['url', 'method', 'network', 'idempotency_key']);
  });

  it('finds its payment, and holds the price once', async () => {
    const url = `${API}/once`;
    const { payments, keys, probe } = keepingServer();
    const first = await probe(url);
    expect(await probe(url)).toMatchObject({ fetch_id: first.fetch_id, needs_approval: true });
    expect(payments.size).toBe(1);
    expect(keys()[0]).toMatch(/^x402-[0-9a-f]{32}$/);
    expect(keys()).toEqual([keys()[0], keys()[0]]);
    expect(recordedKey(first.fetch_id)).toBe(keys()[0]);

    // Another request is another payment
    for (const other of [{ headers: { 'X-Key': 'k' } }, { method: 'POST' }, { method: 'POST', body: '{}' }]) await probe(url, other);
    expect(payments.size).toBe(4);
  });

  it.each(['completed', 'expired', 'cancelled', 'rejected', 'failed'])('starts one new payment once the first is %s', async (status) => {
    const url = `${API}/${status}`;
    const { payments, setStatus, keys, probe } = keepingServer();
    const first = await probe(url);
    setStatus(first.fetch_id, status);

    const second = await probe(url);
    expect(second.fetch_id).not.toBe(first.fetch_id);
    expect(keys()[2]).toMatch(new RegExp(`^${keys()[0]}-[0-9a-f]{16}$`));
    expect(recordedKey(second.fetch_id)).toBe(keys()[2]);

    // Found again through its record, with one more call
    expect((await probe(url)).fetch_id).toBe(second.fetch_id);
    expect(keys()).toHaveLength(4);
    expect(payments.size).toBe(2);
  });

  it('finds a payment that was confirmed and not handed to the API, and not one that was', async () => {
    const url = `${API}/confirmed`;
    const { sdk, setStatus, keys, probe } = keepingServer();
    const { fetch_id: id } = await probe(url);
    // Signing stops after the confirm, which rewrites the record
    setStatus(id, 'pending');
    sdk.x402Confirm.mockImplementation(async () => ({ ...confirmAnswer(id, { toWallet: MERCHANT }), url, method: 'GET' }));
    sdk.frostSignInit.mockRejectedValueOnce(new BotWalletError('INTERNAL_ERROR', 'Something went wrong'));
    expect(parseResult(await x402PayAndFetch.handler({ fetch_id: id }, makeCtx(sdk)))).toMatchObject({ sent: false });
    expect(recordedKey(id)).toBe(keys()[0]);
    expect((await probe(url)).fetch_id).toBe(id);

    fs.rmSync(recordFile(id)); // as once the signed payment went out
    expect((await probe(url)).fetch_id).not.toBe(id);
  });

  it('takes another key when the server knows the key for something else', async () => {
    const { sdk, keys, probe } = keepingServer();
    const conflict = new BotWalletError('IDEMPOTENCY_KEY_CONFLICT', 'Already used');
    sdk.x402Prepare.mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict);
    expect((await probe(`${API}/conflict`)).fetch_id).toBeDefined();
    expect(keys()).toHaveLength(3);
    expect(keys()[1]).toBe(keys()[0]);
    expect(keys()[2]).toMatch(new RegExp(`^${keys()[0]}-`));
  });

  it('finds the payment of a request that was still being carried out when it asked again', async () => {
    const { sdk, payments, keys, probe } = keepingServer();
    const answer = sdk.x402Prepare.getMockImplementation()!;
    sdk.x402Prepare
      .mockRejectedValueOnce(new NetworkError('socket hang up'))
      .mockImplementationOnce(async (...args) => {
        await answer(...args); // the first request's payment appears
        throw new BotWalletError('IDEMPOTENCY_KEY_CONFLICT', 'Already used');
      });
    const { fetch_id: id } = await probe(`${API}/overlap`);
    expect([...payments.values()].map(p => p.id)).toEqual([id]);
    expect(keys()).toEqual([keys()[0], keys()[0], keys()[0]]);
  });

  it('asks again with the same key when no answer came back', async () => {
    const { sdk, payments, keys, probe } = keepingServer();
    const answer = sdk.x402Prepare.getMockImplementation()!;
    sdk.x402Prepare.mockImplementationOnce(async (...args) => { await answer(...args); throw new TimeoutError(30000); });
    expect((await probe(`${API}/lost`)).fetch_id).toBeDefined();
    expect(keys()[1]).toBe(keys()[0]);
    expect(payments.size).toBe(1);
  });

  it('at the same time makes one payment', async () => {
    const url = `${API}/together`;
    const { payments, setStatus, probe } = keepingServer();
    setStatus((await probe(url)).fetch_id, 'expired');
    const both = await Promise.all([probe(url), probe(url)]);
    expect(both[0].fetch_id).toBe(both[1].fetch_id);
    expect(payments.size).toBe(2);
  });

  it('when the client cancels it, leaves the payment of the first probe open', async () => {
    const url = `${API}/cancelled`;
    const { sdk, probe } = keepingServer();
    const first = await probe(url);
    const answer = sdk.x402Prepare.getMockImplementation()!;
    const cancelledCall = (at: string) => {
      const call = new AbortController();
      sdk.x402Prepare.mockImplementationOnce(async (...args) => { call.abort(); return answer(...args); });
      return probe(at, {}, call.signal);
    };
    expect(await cancelledCall(url)).toMatchObject({ code: 'CANCELLED', fetch_id: first.fetch_id });
    expect(sdk.cancelPayment).not.toHaveBeenCalled();
    expect(fs.existsSync(recordFile(first.fetch_id))).toBe(true);

    // One it created itself is cancelled
    const created = await cancelledCall(`${url}/new`);
    expect(sdk.cancelPayment).toHaveBeenCalledWith({ transaction_id: created.fetch_id });
  });

  it('when the client cancels it after an answer was lost, cancels only a payment it made itself', async () => {
    const url = `${API}/cancelled-lost`;
    const { sdk, probe } = keepingServer();
    const answer = sdk.x402Prepare.getMockImplementation()!;
    const cancelledCall = () => {
      const call = new AbortController();
      sdk.x402Prepare.mockImplementationOnce(async (...args) => {
        await answer(...args);
        call.abort();
        throw new TimeoutError(30000);
      });
      return probe(url, {}, call.signal);
    };
    const created = await cancelledCall();
    expect(created).toMatchObject({ code: 'CANCELLED' });
    expect(sdk.cancelPayment).toHaveBeenCalledWith({ transaction_id: created.fetch_id });
    expect(fs.existsSync(recordFile(created.fetch_id))).toBe(false);

    // Now the payment is an earlier probe's
    sdk.cancelPayment.mockClear();
    const first = await probe(url);
    expect(await cancelledCall()).toMatchObject({ code: 'CANCELLED', fetch_id: first.fetch_id });
    expect(sdk.cancelPayment).not.toHaveBeenCalled();
    expect(fs.existsSync(recordFile(first.fetch_id))).toBe(true);
  });
});
