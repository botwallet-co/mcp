// What Key 1 may sign, case by case, from the fixture shared with the Agent
// CLI (packages/cli-go/config/testdata/agreed-transfer.json): both programs
// must record, accept and refuse the same.

import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const testHome = path.join(os.tmpdir(), `bw-agreement-test-${Date.now()}`);
vi.mock('node:os', async () => (await import('../../helpers/temp-home.js')).osWithHome(() => testHome));

import { agreedTransferJson, parseAgreedTransfer, type AgreedApi, type AgreedKind } from '../../../src/config/agreed.js';
import { TransactionCheckError } from '../../../src/solana/index.js';
import {
  Agreement,
  agreementFromReply,
  formatUsdc,
  InvalidAgreementError,
  NoAgreementError,
  roundUpToCent,
  wholeCents,
  type StatedTransfer,
} from '../../../src/transfers/agreement.js';

type Json = Record<string, unknown>;
interface Fixture {
  wallet: string;
  now: string;
  records: Array<{ name: string; valid: boolean; record: Json }>;
  requests: Array<{
    name: string;
    asked: { kind: AgreedKind; recipient_input: string; recipient: string; amount: string; x402?: AgreedApi & { idempotency_key?: string }; cluster?: string };
    reply: Json;
    record: Json | null;
  }>;
  confirms: Array<{
    name: string;
    kind: AgreedKind;
    record: Json | null;
    stated: StatedTransfer;
    confirm: Json;
    intent?: { network: string; recipient: string; amount: string; max_fee: string } | null;
    refused?: 'no_record' | 'invalid' | 'mismatch';
  }>;
  resumes: Array<{ name: string; resumed: boolean; message_at?: string; now: string; signs: boolean }>;
}

const fixture = JSON.parse(
  fs.readFileSync(new URL('../../fixtures/agreed-transfer.json', import.meta.url), 'utf-8')) as Fixture;

afterAll(() => {
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe('records', () => {
  it.each(fixture.records)('$name', ({ record, valid }) => {
    if (valid) expect(agreedTransferJson(parseAgreedTransfer(record))).toEqual(record);
    else expect(() => parseAgreedTransfer(record)).toThrow();
  });
});

describe('what is recorded when a transfer starts', () => {
  it.each(fixture.requests)('$name', ({ asked, reply, record }) => {
    const make = () => agreementFromReply({
      kind: asked.kind,
      typed: asked.recipient_input,
      recipient: asked.recipient || undefined,
      amount: asked.amount === '0' ? undefined : BigInt(asked.amount),
      api: asked.x402 && { ...asked.x402, idempotencyKey: asked.x402.idempotency_key },
      cluster: asked.cluster,
    }, fixture.wallet, reply, new Date(fixture.now));

    if (record) expect(agreedTransferJson(make())).toEqual(record);
    else expect(make).toThrow(TransactionCheckError);
  });
});

describe('what Key 1 signs for', () => {
  it.each(fixture.confirms)('$name', ({ kind, record, stated, confirm, intent, refused }) => {
    const find = () => Agreement.find(kind, record ? parseAgreedTransfer(record) : undefined, stated, fixture.wallet);
    if (refused === 'no_record') return expect(find).toThrow(NoAgreementError);
    if (refused === 'invalid') return expect(find).toThrow(InvalidAgreementError);
    const agreement = find();
    if (refused === 'mismatch') return expect(() => agreement.intent(confirm)).toThrow(TransactionCheckError);
    expect(agreement.intent(confirm)).toEqual({
      network: intent!.network, recipient: intent!.recipient, amount: BigInt(intent!.amount), maxFee: BigInt(intent!.max_fee),
    });
  });
});

describe('the account setup fee', () => {
  const to = String(fixture.confirms.find(c => c.record)!.record!.recipient);
  const answer = (setup: number) => ({
    transaction_id: 'tx-setup', to_address: to, amount_usdc: 100, fee_usdc: 0.2 + setup, network: 'mainnet-beta',
    fee_breakdown: { account_setup_fee_usdc: setup },
  });
  const start = (reply: Json) =>
    agreementFromReply({ kind: 'payment', typed: to, recipient: to, amount: 100_000_000n }, fixture.wallet, reply);

  it.each([[0.49, true], [0.5, true], [0.51, false], [0.8, false]])('of $%d is allowed: %s', (setup, allowed) => {
    // The whole fee is within its own ceiling every time: only the setup fee can be refused
    const agreement = Agreement.find('payment', start({ ...answer(0.5), fee_usdc: 1 }), {}, fixture.wallet);
    if (allowed) {
      expect(start(answer(setup)).setupFee).toBe(BigInt(setup * 100) * 10_000n);
      expect(agreement.intent(answer(setup)).amount).toBe(100_000_000n);
    } else {
      expect(() => start(answer(setup))).toThrow(/account setup fee of 0\.\d+ USDC is above Botwallet's highest, 0\.50 USDC/);
      expect(() => agreement.intent(answer(setup))).toThrow(TransactionCheckError);
    }
  });
});

describe('an x402 transaction handed out again', () => {
  const x402Record = fixture.records.find(r => r.name === 'x402')!.record;

  it.each(fixture.resumes)('$name', async ({ resumed, message_at, now, signs }) => {
    const record = parseAgreedTransfer({ ...x402Record, message_at });
    const agreement = Agreement.find('x402', record, {}, fixture.wallet);
    expect(await agreement.checkMessageAge({ resumed }, new Date(now))).toBe(signs);
  });
});

describe('amounts', () => {
  it('takes whole cents only', () => {
    expect(wholeCents(0.29)).toBe(290_000n);
    expect(wholeCents(1234.56)).toBe(1_234_560_000n);
    for (const usd of [0, -1, 0.001, 1.005, Number.NaN, Infinity]) expect(wholeCents(usd), String(usd)).toBeUndefined();
  });

  it('shows and rounds base units exactly', () => {
    expect([2500n, 10_000n, 1_500_000n, 123_456_789_012n].map(formatUsdc)).toEqual(['0.0025', '0.01', '1.50', '123456.789012']);
    expect([1n, 10_000n, 10_001n].map(roundUpToCent)).toEqual([10_000n, 10_000n, 20_000n]);
  });
});
