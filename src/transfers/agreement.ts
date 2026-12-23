// What Key 1 may sign for one transfer: what the agent asked for when it
// started the transfer, kept on disk (config/agreed.ts) until it is sent, or
// what the agent states when there is no record. The server's own answers are
// checked against that and never fill it in.
//
// Port of packages/cli-go/cmd/agreed_transfer.go; both run the cases in
// tests/fixtures/agreed-transfer.json.

import {
  AGREED_TTL_MS,
  deleteAgreedTransfer,
  loadAgreedTransfer,
  parseBaseUnits,
  parseTime,
  saveAgreedTransfer,
  type AgreedApi,
  type AgreedKind,
  type AgreedTransfer,
} from '../config/index.js';
import { decodeAddress, TransactionCheckError, type ExpectedTransfer } from '../solana/index.js';
import { errorMessage } from '../utils/errors.js';
import { encodeUrl } from '../x402/client.js';

type Reply = Record<string, unknown>;

/** What the agent asked for in its tool call, or what an API's own 402 answer asked for. */
export interface AskedTransfer {
  kind: AgreedKind;
  /** The recipient as given: @name, address, payment link or code. */
  typed: string;
  /** The address, when that is what was given. */
  recipient?: string;
  /** What the recipient gets, in base units. Undefined for a payment link: its amount is the one shown. */
  amount?: bigint;
  api?: AgreedApi;
  /** x402: the cluster of the offer. */
  cluster?: string;
}

const CENT = 10_000n;

function refuse(reason: string): never {
  throw new TransactionCheckError(reason);
}

/** The first of `keys` that holds a non-empty string, or ''. */
export function firstString(reply: Reply, ...keys: string[]): string {
  for (const key of keys) {
    const value = reply[key];
    if (typeof value === 'string' && value) return value;
  }
  return '';
}

/** Base units as USDC text, with at least two decimals: 2500n is "0.0025". */
export function formatUsdc(units: bigint): string {
  const digits = units.toString().padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0{1,4}$/, '');
  return `${digits.slice(0, -6)}.${fraction}`;
}

/** Round up to a whole cent, as the server shows x402 prices. */
export function roundUpToCent(units: bigint): bigint {
  return (units + CENT - 1n) / CENT * CENT;
}

/** A USD amount from a tool call in base units; undefined unless it is a positive number of whole cents. */
export function wholeCents(usd: number): bigint | undefined {
  const cents = Math.round(usd * 100);
  // Floating point only: 0.29 * 100 is 28.999999999999996
  if (!Number.isSafeInteger(cents) || cents <= 0 || Math.abs(usd * 100 - cents) > 1e-6) return undefined;
  return BigInt(cents) * CENT;
}

/** A whole-cent USDC amount from the server's answer. */
function usdcField(reply: Reply, key: string): bigint {
  const value = reply[key];
  if (typeof value !== 'number') return refuse('the server did not say how much this payment is');
  if (!Number.isFinite(value) || value < 0 || value > 1e12) {
    return refuse(`the server sent an amount that is not valid (${value})`);
  }
  return BigInt(Math.round(value * 100)) * CENT;
}

/** usdcField for the first of `keys` that holds a number, or 0. */
function optionalUsdcField(reply: Reply, ...keys: string[]): bigint {
  const key = keys.find(k => typeof reply[k] === 'number');
  return key ? usdcField(reply, key) : 0n;
}

/** The most the one-time account setup fee may be. It is $0.25 now; Botwallet can raise it, after notice, up to this. */
const SETUP_FEE_MAX = 50n * CENT;

/** The one-time account setup fee an answer names, or 0. Refuses one above the published ceiling. */
function setupFeeField(reply: Reply): bigint {
  const breakdown = reply.fee_breakdown && typeof reply.fee_breakdown === 'object' ? reply.fee_breakdown as Reply : {};
  const fee = optionalUsdcField(breakdown, 'account_setup_fee_usdc');
  if (fee > SETUP_FEE_MAX) {
    refuse(`the account setup fee of ${formatUsdc(fee)} USDC is above Botwallet's highest, ${formatUsdc(SETUP_FEE_MAX)} USDC`);
  }
  return fee;
}

/**
 * Refuse a fee far above Botwallet's prices, whatever was shown: more than 5%
 * of the amount (10% for a withdrawal) plus 0.50 USDC, which covers the
 * one-time account setup fee.
 */
function checkFeeCeiling(kind: AgreedKind, amount: bigint, fee: bigint): void {
  const percent = kind === 'withdrawal' ? 10n : 5n;
  if (fee > roundUpToCent(amount) / 100n * percent + SETUP_FEE_MAX) {
    refuse(`the fee of ${formatUsdc(fee)} USDC is far above Botwallet's prices`);
  }
}

/**
 * The most Botwallet's published fees come to: 1% (at least 1 cent) of a
 * payment or 3% of a withdrawal, a cent for rounding, and up to 0.50 USDC for
 * a recipient that needs a USDC account.
 */
function publishedFeeLimit(kind: AgreedKind, amount: bigint): bigint {
  const percent = kind === 'withdrawal' ? 3n : 1n;
  const fee = roundUpToCent(roundUpToCent(amount) / 100n * percent);
  return (fee < CENT ? CENT : fee) + CENT + SETUP_FEE_MAX;
}

/**
 * The record of what the agent agreed to: what it asked for, and for the rest
 * what the server's answer showed it. Throws TransactionCheckError for an
 * answer that differs from what was asked.
 */
export function agreementFromReply(
  asked: AskedTransfer,
  wallet: string,
  reply: Reply,
  now: Date = new Date(),
): AgreedTransfer {
  const id = requestId(reply);
  if (!id) refuse('the server did not name the request it created');
  const to = firstString(reply, 'to_address', 'pay_to');
  if (!decodeAddress(to)) refuse('the server did not say which address receives this payment');
  if (asked.recipient && to !== asked.recipient) {
    refuse(`the server's request pays ${to}, not ${asked.recipient} as asked`);
  }

  const shown = usdcField(reply, 'amount_usdc');
  const amount = asked.amount ?? shown;
  if (shown !== roundUpToCent(amount)) {
    refuse(`the server's request is for ${formatUsdc(shown)} USDC, not ${formatUsdc(amount)} USDC as asked`);
  }
  if (amount === 0n) refuse("the server's request is for 0 USDC");

  const fee = optionalUsdcField(reply, 'fee_usdc', 'network_fee_usdc');
  const setupFee = setupFeeField(reply);
  if (setupFee > fee) refuse("the server's fee figures do not add up");
  checkFeeCeiling(asked.kind, amount, fee);

  let network = firstString(reply, 'solana_network');
  // x402 answers name the offer's network in `network`, not the wallet's
  if (!asked.api && !network) network = firstString(reply, 'network');
  if (asked.cluster) {
    if (network && network !== asked.cluster) {
      refuse(`the API asks for USDC on Solana ${asked.cluster}, and this wallet is on ${network}`);
    }
    network = asked.cluster;
  }

  return {
    id,
    kind: asked.kind,
    wallet,
    network,
    recipientInput: asked.typed,
    recipient: to,
    amount,
    fee: fee - setupFee,
    setupFee,
    ...(asked.api ? { x402: asked.api } : {}),
    createdAt: now,
    expiresAt: new Date(now.getTime() + replyLifetime(reply)),
  };
}

/** The id the server gave a request, or ''. */
export function requestId(reply: Reply): string {
  return firstString(reply, 'transaction_id', 'withdrawal_id', 'fetch_id');
}

/** How long the server keeps a request: from its own created_at, so a wrong clock here does not matter. */
function replyLifetime(reply: Reply): number {
  const created = parseTime(reply.created_at);
  const expires = parseTime(reply.expires_at);
  const life = created && expires ? expires.getTime() - created.getTime() : 0;
  return life > 0 && life < AGREED_TTL_MS ? life : AGREED_TTL_MS;
}

/**
 * Record what the agent agreed to for a request the server just created.
 * Returns a note for the result when the record can't be written; the
 * confirm tool then asks the agent to state it. Throws TransactionCheckError
 * when the server's answer is not what was asked.
 */
export async function rememberAgreement(
  asked: AskedTransfer,
  wallet: string | undefined,
  reply: Reply,
): Promise<{ record?: AgreedTransfer; agreement_note?: string }> {
  if (reply.status === 'rejected' || reply.status === 'blocked') return {};
  const record = agreementFromReply(asked, wallet ?? '', reply);
  try {
    await saveAgreedTransfer(record);
    return { record };
  } catch (e) {
    return {
      record,
      agreement_note: `Could not record what you agreed to on this computer (${errorMessage(e)}). To finish this later, ` +
        'state it in the confirming tool (expect_to and expect_amount): keep the recipient address and the amount shown here.',
    };
  }
}

/** The record of a request made earlier, if there is one that can be read. */
export function earlierAgreement(id: string): AgreedTransfer | undefined {
  try {
    return loadAgreedTransfer(id);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// What a confirming tool signs for
// ---------------------------------------------------------------------------

/** What the agent says it agreed to, for a request with no record on this computer. */
export interface StatedTransfer {
  to?: string;
  amount?: string;
  fee?: string;
  url?: string;
}

/** Nothing on this computer says what the agent agreed to, and it did not state it. */
export class NoAgreementError extends Error {
  constructor() {
    super('There is no record on this computer of what you agreed to for this request ' +
      '(it was made elsewhere, by an older version, or it expired or was already confirmed)');
    this.name = 'NoAgreementError';
  }
}

/** The record, or what the agent stated, can't be used for this request. */
export class InvalidAgreementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAgreementError';
  }
}

/** A USDC amount with up to 6 decimals ("0.0025"), or undefined. */
function parseUsdc(value: string): bigint | undefined {
  const match = /^\$?(\d*)(?:\.(\d{0,6}))?$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  return parseBaseUnits((match[1] + (match[2] ?? '').padEnd(6, '0')).replace(/^0+(?=\d)/, ''));
}

/** Solana forgets a transaction's blockhash after 60 to 90 seconds. */
const MESSAGE_LIFETIME_MS = 60_000;

/** What Key 1 may sign for. */
export class Agreement {
  private constructor(
    readonly kind: AgreedKind,
    /** '' when it was never shown. */
    readonly network: string,
    readonly recipient: string,
    /** Exactly what the recipient gets. */
    readonly amount: bigint,
    /** With any account setup fee. */
    readonly maxFee: bigint,
    /** x402 */
    readonly url: string | undefined,
    readonly record: AgreedTransfer | undefined,
  ) {}

  /**
   * The record, what the agent stated when there is none, or both when they
   * agree. URLs are compared, and paid, as botwallet_x402_fetch encodes them.
   */
  static find(
    kind: AgreedKind,
    record: AgreedTransfer | undefined,
    stated: StatedTransfer,
    wallet: string | undefined,
  ): Agreement {
    const statedUrl = stated.url && encodeUrl(stated.url);
    const agreedUrl = record?.x402 && encodeUrl(record.x402.url);
    if (record) {
      if (record.kind !== kind) {
        throw new InvalidAgreementError(`This id belongs to a different kind of request (${record.kind})`);
      }
      if (record.wallet && wallet && record.wallet !== wallet) {
        throw new InvalidAgreementError(`This request was made by another wallet on this computer (${record.wallet})`);
      }
    } else if (!stated.to || !stated.amount || (kind === 'x402' && !statedUrl)) {
      throw new NoAgreementError();
    }

    if (stated.to && !decodeAddress(stated.to)) {
      throw new InvalidAgreementError(`expect_to must be the recipient's Solana address, got "${stated.to}"`);
    }
    const amount = stated.amount ? parseUsdc(stated.amount) : undefined;
    if (stated.amount && !amount) {
      throw new InvalidAgreementError(`expect_amount must be an amount in USDC such as 10.00, got "${stated.amount}"`);
    }
    const fee = stated.fee ? parseUsdc(stated.fee) : undefined;
    if (stated.fee && fee === undefined) {
      throw new InvalidAgreementError(`expect_fee must be an amount in USDC such as 0.10, got "${stated.fee}"`);
    }

    if (!record) {
      return new Agreement(kind, '', stated.to!, amount!, fee ?? publishedFeeLimit(kind, amount!), statedUrl, undefined);
    }
    if (stated.to && stated.to !== record.recipient) {
      throw new InvalidAgreementError(
        `expect_to is not the recipient you agreed to for this request (${record.recipient})`);
    }
    if (amount !== undefined && amount !== record.amount) {
      throw new InvalidAgreementError(
        `expect_amount is not the amount you agreed to for this request (${formatUsdc(record.amount)} USDC)`);
    }
    if (statedUrl && statedUrl !== agreedUrl) {
      throw new InvalidAgreementError('expect_url is not the URL you agreed to for this request');
    }
    const agreedFee = record.fee + record.setupFee;
    return new Agreement(kind, record.network, record.recipient, record.amount,
      fee !== undefined && fee < agreedFee ? fee : agreedFee, agreedUrl, record);
  }

  /** find() with the record on disk for `id`. Throws a plain Error when the record can't be read. */
  static load(kind: AgreedKind, id: string, stated: StatedTransfer, wallet: string | undefined): Agreement {
    return Agreement.find(kind, loadAgreedTransfer(id), stated, wallet);
  }

  /**
   * Checks the server's answer to a confirm against the agreement and returns
   * what the transaction must do. Throws TransactionCheckError when it differs.
   */
  intent(confirm: Reply): ExpectedTransfer {
    const to = firstString(confirm, 'to_address');
    if (to !== this.recipient) {
      refuse(`the server's transaction pays ${to || 'nobody it names'}, and you agreed to pay ${this.recipient}`);
    }
    const shown = usdcField(confirm, 'amount_usdc');
    if (shown !== roundUpToCent(this.amount)) {
      refuse(`the server's transaction is for ${formatUsdc(shown)} USDC, and you agreed to ${formatUsdc(this.amount)} USDC`);
    }
    const fee = optionalUsdcField(confirm, 'fee_usdc'); // no fee_usdc: no fee may be charged
    if (fee > this.maxFee) {
      refuse(`the server's fee is ${formatUsdc(fee)} USDC, and you agreed to at most ${formatUsdc(this.maxFee)} USDC`);
    }
    checkFeeCeiling(this.kind, this.amount, fee);
    setupFeeField(confirm);
    const network = firstString(confirm, 'network');
    if (this.network && network !== this.network) {
      refuse(`the server's transaction is for network "${network}", and you agreed to pay on "${this.network}"`);
    }
    if (this.kind === 'x402' && encodeUrl(firstString(confirm, 'url')) !== this.url) {
      refuse("the server's payment is for another URL than the one you agreed to pay for");
    }
    return { network, recipient: this.recipient, amount: this.amount, maxFee: fee };
  }

  /**
   * False for an x402 payment whose transaction is too old for Solana. The
   * server says `resumed` when it hands out the transaction of an earlier
   * confirm; the record says when that was.
   */
  async checkMessageAge(confirm: Reply, now: Date = new Date()): Promise<boolean> {
    if (confirm.resumed !== true) {
      if (this.record) {
        this.record.messageAt = now;
        // Without it a resume is refused, which is safe
        await saveAgreedTransfer(this.record).catch(() => undefined);
      }
      return true;
    }
    if (!this.record?.messageAt) return false;
    const age = now.getTime() - this.record.messageAt.getTime();
    return age >= 0 && age < MESSAGE_LIFETIME_MS;
  }

  /** Remove the record once its request can't be confirmed again. */
  async forget(): Promise<void> {
    if (this.record) await forgetAgreement(this.record.id);
  }
}

/** Remove what was agreed for a request that is finished or cancelled. A record left behind expires by itself. */
export async function forgetAgreement(id: string): Promise<void> {
  await deleteAgreedTransfer(id).catch(() => undefined);
}
