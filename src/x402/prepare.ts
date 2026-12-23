// The idempotency key x402_prepare is sent with. Port of
// packages/cli-go/cmd/x402_prepare.go: both programs make the same key for the
// same probe, so each finds a payment the other prepared.
//
// Preparing a payment holds its price against the wallet's limits and can ask
// the owner for approval. The same probe made again must not hold it, or ask,
// a second time:
//
//  1. The key is "x402-" and a hash of the request and the offer.
//  2. A payment made with that key stays known to the server after it was
//     paid, cancelled or expired. The next one gets a random suffix, and its
//     key is in its record (AgreedApi), where the same probe finds it again.

import { createHash, randomBytes } from 'node:crypto';
import { agreedTransfers, loadAgreedTransfer } from '../config/index.js';
import { BotWalletError, isNoAnswer, type BotWallet, type X402PrepareParams, type X402PrepareResponse } from '../sdk/index.js';

/** The states of a prepared payment that botwallet_x402_pay_and_fetch can still pay. */
const OPEN_STATUSES = new Set(['pre_approved', 'awaiting_approval', 'approved']);

/** A string as Go's encoding/json writes it, which escapes a few characters more than JSON.stringify. */
function goJson(text: string): string {
  return JSON.stringify(text)
    .replace(/[<>&\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * The key of a probe by `wallet` (its address, or the API key when no address
 * is on file): the same request and offer give the same key. The hashed text
 * is the JSON array the CLI hashes, with the headers sorted by name.
 */
export function x402ProbeKey(
  wallet: string,
  params: X402PrepareParams,
  headers: Record<string, string>,
  body: string | undefined,
): string {
  const { url, method, pay_to, amount, asset = '', network } = params;
  // Written by hand: an object puts names that are numbers first, whatever the order
  const sorted = Object.entries(headers)
    .map(([name, value]) => [name.trim(), value.trim()])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${goJson(name)}:${goJson(value)}`);
  const strings = [wallet, url, method, pay_to, amount, asset, network].map(goJson);
  const text = `[${strings.join(',')},{${sorted.join(',')}},${goJson(body ?? '')}]`;
  return `x402-${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32)}`;
}

/** The key of a payment on this computer that was prepared for the probe and is not finished, or `probeKey` itself. */
function openKey(probeKey: string): string {
  try {
    // Newest first. A key with a suffix was made because the plain one is used up
    const open = agreedTransfers().find(r => r.x402?.idempotencyKey?.startsWith(`${probeKey}-`));
    return open?.x402?.idempotencyKey ?? probeKey;
  } catch {
    return probeKey; // the records only save a second hold
  }
}

/** True for an answer about an earlier payment that can't be paid any more. */
function isFinished(reply: X402PrepareResponse): boolean {
  if (reply.idempotent !== true || OPEN_STATUSES.has(reply.status)) return false;
  // "pending" is a payment that was confirmed: not signed yet, or on its way.
  // Its record goes when it is handed to the API, so with a record it is open
  return !(reply.status === 'pending' && hasRecord(reply.fetch_id, false));
}

function hasRecord(fetchId: string, ifUnreadable: boolean): boolean {
  try {
    return loadAgreedTransfer(fetchId) !== undefined;
  } catch {
    return ifUnreadable;
  }
}

function isKeyConflict(error: unknown): boolean {
  return error instanceof BotWalletError && error.code === 'IDEMPOTENCY_KEY_CONFLICT';
}

export interface PreparedPayment {
  prepared: X402PrepareResponse;
  /** The idempotency key the payment has, for its record. */
  key: string;
  /** True when this call made the payment, false when it found an earlier probe's. */
  created: boolean;
}

/**
 * Create the payment for a probe, or find the one the same probe already has.
 * Call it before the payment is recorded: a record means an earlier probe.
 */
export async function prepareX402(
  sdk: BotWallet,
  params: X402PrepareParams,
  probeKey: string,
): Promise<PreparedPayment> {
  let answerLost = false;
  // When no answer comes back, ask once more with the same key, which finds a
  // payment that was prepared
  const ask = async (key: string): Promise<X402PrepareResponse> => {
    try {
      return await sdk.x402Prepare(params, key);
    } catch (e) {
      if (!isNoAnswer(e)) throw e;
      answerLost = true;
      return sdk.x402Prepare(params, key);
    }
  };
  const payment = (prepared: X402PrepareResponse, key: string): PreparedPayment => ({
    prepared,
    key,
    // After a lost answer, "idempotent" can be about the payment that request made
    created: prepared.idempotent !== true || (answerLost && !hasRecord(prepared.fetch_id, true)),
  });

  const key = openKey(probeKey);
  try {
    // A conflict can also mean that a request with this key is being carried
    // out right now, such as one whose answer was lost. Asked again, the
    // server knows its payment
    const prepared = await ask(key).catch((e: unknown) => {
      if (!isKeyConflict(e)) throw e;
      return ask(key);
    });
    if (!isFinished(prepared)) return payment(prepared, key);
  } catch (e) {
    if (!isKeyConflict(e)) throw e;
  }
  const next = `${probeKey}-${randomBytes(8).toString('hex')}`;
  return payment(await ask(next), next);
}
