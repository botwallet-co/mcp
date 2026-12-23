// What the agent agreed to send, on disk from the tool that starts a transfer
// to the one that signs it, also after a restart of this server: a payment
// the owner approves hours later is checked against what was asked at the
// start.
//
// One file per request, ~/.botwallet/agreed/<id>.json. Format and rules are
// the CLI's (packages/cli-go/config: "Agreed transfers" in doc.go, and
// agreed.go), so a payment started with one program can be confirmed with the
// other; both run tests/fixtures/agreed-transfer.json. transfers/agreement.ts
// fills the records in and checks transactions against them.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { rfc3339Seconds } from '../utils/bytes.js';
import { ensurePrivateDir, fsErrorCode, writeFileAtomic } from './files.js';
import { withConfigLock } from './lock.js';
import { configDir } from './paths.js';

export const AGREED_VERSION = 1;

/** How long a record lives when the server named no expiry: a request can be confirmed for 48 hours. */
export const AGREED_TTL_MS = 48 * 60 * 60 * 1000;

/** Files that are no record of this version go once no request they could be for is still open. */
const UNKNOWN_FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type AgreedKind = 'payment' | 'withdrawal' | 'x402';

/** The paid API of an x402 record. */
export interface AgreedApi {
  /** The URL that asked for payment. */
  url: string;
  /** The method of the probe. */
  method: string;
  /** The network name in the API's offer, sent back in X-PAYMENT. */
  network: string;
  /** What x402_prepare was sent with; undefined in records without it. */
  idempotencyKey?: string;
  /** How long the API's offer says a paid answer takes; undefined when it doesn't say. */
  maxTimeoutSeconds?: number;
  // The probe came with headers or a body. What they held is never recorded:
  // it can be an API key
  hadHeaders?: boolean;
  hadBody?: boolean;
}

/** One record. Amounts are USDC base units; in the file they are strings of digits. */
export interface AgreedTransfer {
  id: string;
  kind: AgreedKind;
  /** Deposit address of the wallet that pays; '' if not on file. */
  wallet: string;
  /** 'mainnet-beta' or 'devnet'; '' if the server's answer named none. */
  network: string;
  /** The recipient as the agent gave it: @name, address, payment link or code. */
  recipientInput: string;
  /** The wallet address that receives the money. */
  recipient: string;
  /** What the recipient gets. */
  amount: bigint;
  /** The fee shown, without the account setup fee. */
  fee: bigint;
  /** The one-time account setup fee shown, or 0. */
  setupFee: bigint;
  x402?: AgreedApi;
  createdAt: Date;
  expiresAt: Date;
  /** x402: when the server first handed out the transaction. */
  messageAt?: Date;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const UNITS_PATTERN = /^(0|[1-9][0-9]{0,18})$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/** An RFC 3339 time, or undefined for anything else. */
export function parseTime(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !RFC3339.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms);
}

/** An amount in base units as records and x402 offers write it, or undefined. */
export function parseBaseUnits(value: unknown): bigint | undefined {
  return typeof value === 'string' && UNITS_PATTERN.test(value) ? BigInt(value) : undefined;
}

function agreedDir(): string {
  return path.join(configDir(), 'agreed');
}

function agreedFile(id: string): string {
  return path.join(agreedDir(), `${id}.json`);
}

/** The record a parsed file holds. Throws unless it is a complete record of this version. */
export function parseAgreedTransfer(value: unknown): AgreedTransfer {
  const refuse = (reason: string): never => { throw new Error(reason); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse('not a record');
  const v = value as Record<string, unknown>;
  const text = (key: string): string => {
    const s = v[key] ?? '';
    return typeof s === 'string' ? s : refuse(`${key} is not text`);
  };
  const units = (key: string): bigint =>
    parseBaseUnits(v[key]) ?? (v[key] === undefined ? 0n : refuse(`${key} is not an amount in USDC base units`));
  const time = (key: string): Date => parseTime(v[key]) ?? refuse(`${key} is not a time`);

  if (v.version !== AGREED_VERSION) refuse(`record version ${String(v.version)} is not supported`);
  const kind = text('kind');
  if (kind !== 'payment' && kind !== 'withdrawal' && kind !== 'x402') return refuse(`unknown kind "${kind}"`);

  const record: AgreedTransfer = {
    id: text('id'),
    kind,
    wallet: text('wallet'),
    network: text('network'),
    recipientInput: text('recipient_input'),
    recipient: text('recipient'),
    amount: units('amount'),
    fee: units('fee'),
    setupFee: units('setup_fee'),
    createdAt: time('created_at'),
    expiresAt: time('expires_at'),
  };
  if (v.message_at !== undefined && v.message_at !== null) record.messageAt = time('message_at');
  if (v.x402 !== undefined && v.x402 !== null) {
    if (typeof v.x402 !== 'object') refuse('x402 is not an object');
    const api = v.x402 as Record<string, unknown>;
    const { url, method, network } = api;
    if (typeof url !== 'string' || typeof method !== 'string' || typeof network !== 'string') {
      return refuse('the record does not name the API request');
    }
    const key = api.idempotency_key ?? '';
    if (typeof key !== 'string') return refuse('idempotency_key is not text');
    const seconds = api.max_timeout_seconds ?? 0;
    if (!isInt64(seconds)) return refuse('max_timeout_seconds is not a whole number');
    const flag = (name: string): boolean => {
      const on = api[name] ?? false;
      return typeof on === 'boolean' ? on : refuse(`${name} is not true or false`);
    };
    record.x402 = {
      url, method, network,
      ...(key ? { idempotencyKey: key } : {}),
      ...(seconds ? { maxTimeoutSeconds: seconds } : {}),
      ...(flag('had_headers') ? { hadHeaders: true } : {}),
      ...(flag('had_body') ? { hadBody: true } : {}),
    };
  }
  checkRecord(record);
  return record;
}

/** A whole number the CLI can read back: it refuses a record with any other. */
function isInt64(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 2 ** 63;
}

function checkRecord(t: AgreedTransfer): void {
  if (!ID_PATTERN.test(t.id)) throw new Error(`"${t.id}" is not an id a record can be kept under`);
  if (!t.recipient) throw new Error('the record names no recipient');
  if (t.amount <= 0n) throw new Error('the record has no amount');
  if ((t.kind === 'x402') !== (t.x402 !== undefined)) throw new Error('x402 details belong to x402 records only');
  if (t.x402 && (!t.x402.url || !t.x402.method || !t.x402.network)) {
    throw new Error('the record does not name the API request');
  }
}

/** The record as the file holds it, in the CLI's field order. */
export function agreedTransferJson(t: AgreedTransfer): Record<string, unknown> {
  return {
    version: AGREED_VERSION,
    id: t.id,
    kind: t.kind,
    wallet: t.wallet,
    network: t.network,
    recipient_input: t.recipientInput,
    recipient: t.recipient,
    amount: t.amount.toString(),
    fee: t.fee.toString(),
    setup_fee: t.setupFee.toString(),
    ...(t.x402 ? {
      x402: {
        url: t.x402.url,
        method: t.x402.method,
        network: t.x402.network,
        ...(t.x402.idempotencyKey ? { idempotency_key: t.x402.idempotencyKey } : {}),
        ...(t.x402.maxTimeoutSeconds ? { max_timeout_seconds: t.x402.maxTimeoutSeconds } : {}),
        ...(t.x402.hadHeaders ? { had_headers: true } : {}),
        ...(t.x402.hadBody ? { had_body: true } : {}),
      },
    } : {}),
    created_at: rfc3339Seconds(t.createdAt),
    expires_at: rfc3339Seconds(t.expiresAt),
    ...(t.messageAt ? { message_at: rfc3339Seconds(t.messageAt) } : {}),
  };
}

/** Write a record, replacing an earlier one of the same id, and remove the expired ones. */
export async function saveAgreedTransfer(t: AgreedTransfer): Promise<void> {
  checkRecord(t);
  await withConfigLock(() => {
    ensurePrivateDir(agreedDir());
    removeExpired(new Date());
    writeFileAtomic(agreedFile(t.id), JSON.stringify(agreedTransferJson(t), null, 2) + '\n');
  });
}

/**
 * The record of `id`, or undefined when there is none, it has expired, or it
 * is not one this version understands. Throws when the file is there but
 * can't be read. The file is only ever replaced whole, so this needs no lock.
 */
export function loadAgreedTransfer(id: string, now: Date = new Date()): AgreedTransfer | undefined {
  if (!ID_PATTERN.test(id)) return undefined; // such an id was never recorded
  let raw: string;
  try {
    raw = fs.readFileSync(agreedFile(id), 'utf-8');
  } catch (e) {
    if (fsErrorCode(e) === 'ENOENT') return undefined;
    throw e;
  }
  const record = readRecord(raw);
  return record && record.id === id && now < record.expiresAt ? record : undefined;
}

/**
 * The records that have not expired, newest first. Files that are no record of
 * this version, or can't be read, are left out.
 */
export function agreedTransfers(now: Date = new Date()): AgreedTransfer[] {
  if (!fs.existsSync(agreedDir())) return [];
  const records: AgreedTransfer[] = [];
  for (const name of fs.readdirSync(agreedDir())) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = readRecord(fs.readFileSync(path.join(agreedDir(), name), 'utf-8'));
      if (record && now < record.expiresAt) records.push(record);
    } catch {
      // Left out
    }
  }
  return records.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

function readRecord(raw: string): AgreedTransfer | undefined {
  try {
    return parseAgreedTransfer(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** Remove the record of `id`, if there is one. */
export async function deleteAgreedTransfer(id: string): Promise<void> {
  if (!ID_PATTERN.test(id) || !fs.existsSync(agreedFile(id))) return;
  await withConfigLock(() => fs.rmSync(agreedFile(id), { force: true }));
}

/** Called with the config lock held. */
function removeExpired(now: Date): void {
  for (const name of fs.readdirSync(agreedDir())) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(agreedDir(), name);
    try {
      const record = readRecord(fs.readFileSync(file, 'utf-8'));
      const old = record
        ? now >= record.expiresAt
        : now.getTime() - fs.statSync(file).mtimeMs > UNKNOWN_FILE_TTL_MS;
      if (old) fs.rmSync(file, { force: true });
    } catch {
      // Tidying up only: a file that can't be read or removed stays
    }
  }
}
