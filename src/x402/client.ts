// Requests to paid APIs: probing a URL without paying, and the request that
// carries the signed payment.
//
// Ported from the CLI (packages/cli-go/x402/client.go), which is the
// reference. Where a request may go is decided in addresses.ts.

import { bareHost, checkHost, validateUrl, X402RequestError } from './addresses.js';
import { sendRequest, type ApiResponse } from './request.js';
import { USER_AGENT } from '../utils/user-agent.js';

/** Largest API response read (as the CLI). */
const MAX_RESPONSE_BODY = 10 * 1024 * 1024;
/** Time allowed for a probe, including reading its body (as the CLI). */
const PROBE_TIMEOUT_MS = 30_000;
/** Bounds for a paid request: the API holds the payment, so giving up early loses what was paid for. */
const PAID_TIMEOUT_MIN_MS = 30_000;
const PAID_TIMEOUT_MAX_MS = 180_000;
/** For the way there and back, on top of the time the API says it needs. */
const PAID_TIMEOUT_MARGIN_MS = 10_000;
const MAX_REDIRECTS = 5;

/**
 * `typed` without spaces, tabs and line breaks around it, and with every byte
 * outside printable ASCII (0x21 to 0x7e of its UTF-8 text) percent-encoded in
 * its path, query and fragment: a space becomes %20 and "ü" becomes %C3%BC. The
 * Botwallet API takes URLs in this form only. The scheme and the host stay as
 * typed, and so does everything else that is printable ASCII, %XX sequences
 * included. The same as the CLI's EncodeURL: the two find each other's
 * payments by the URL.
 */
export function encodeUrl(typed: string): string {
  // Not trim(): it removes more characters than the CLI does. Two loops, so a long
  // run of spaces costs no more than reading it.
  let from = 0;
  let to = typed.length;
  while (from < to && ' \t\r\n'.includes(typed[from])) from++;
  while (to > from && ' \t\r\n'.includes(typed[to - 1])) to--;
  const url = typed.slice(from, to);
  const scheme = url.indexOf('://');
  if (scheme < 0) return url;
  const hostLength = url.slice(scheme + 3).search(/[/?#]/);
  if (hostLength < 0) return url;
  const start = scheme + 3 + hostLength;
  let encoded = url.slice(0, start);
  for (const byte of new TextEncoder().encode(url.slice(start))) {
    encoded += byte < 0x21 || byte > 0x7e
      ? `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
      : String.fromCharCode(byte);
  }
  return encoded;
}

/**
 * Refuses a probe's answer that came from another host than the one probed
 * (a subdomain is another host), as the CLI's CheckAnsweringHost. The payment
 * is prepared for the URL that answered, and the paid request sends the
 * caller's headers there. Those headers were meant for the host that was
 * probed, and the probe itself kept them from every other origin, so a request
 * for payment from another host is not prepared. Another path, port or scheme on the same host
 * is still the API that was probed.
 * Throws X402RequestError.
 */
export function checkAnsweringHost(probedUrl: string, answeredUrl: string): void {
  const probed = bareHost(new URL(probedUrl));
  const answered = bareHost(new URL(answeredUrl));
  if (probed !== answered) {
    throw new X402RequestError(
      `${probed} redirected to another host, ${answered}. Nothing was prepared or paid. ` +
      'To pay that host, probe its URL directly and pass only the headers meant for it',
    );
  }
}

/** A paid request must use HTTPS: the signed payment must never travel in plain text. Throws X402RequestError. */
export function requireHttps(url: string): void {
  const protocol = validateUrl(url).protocol;
  if (protocol !== 'https:') {
    throw new X402RequestError(
      `x402 payments need an HTTPS URL (got ${protocol.replace(':', '')}), so the signed payment cannot be read or changed on the way`,
    );
  }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

// Set by the connection itself. A Host header of its own would reach another
// site at the same address, and the others change where a request ends.
const CONNECTION_HEADERS = new Set([
  'connection', 'content-length', 'expect', 'host', 'keep-alive', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade',
]);

/** Throws X402RequestError for a header that can't be sent. */
function requestHeaders(headers: Record<string, string> | undefined, xPayment?: string): Headers {
  const out = new Headers({ 'User-Agent': USER_AGENT, Accept: '*/*' });
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (CONNECTION_HEADERS.has(name.toLowerCase())) {
      throw new X402RequestError(`The ${name} header can't be set: the request sets it itself`);
    }
    try {
      out.set(name, value);
    } catch (e) {
      throw new X402RequestError(`Invalid HTTP header: ${(e as Error).message}`);
    }
  }
  // Set last, so no caller header (in any letter case) can replace it
  if (xPayment !== undefined) out.set('X-Payment', xPayment);
  return out;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// The headers that go along once a redirect left the probed site: they
// describe the request. An API key can be in a header of any other name.
const PORTABLE_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent']);

export interface ProbeResult {
  response: ApiResponse;
  /** Where the response came from, after any redirects. */
  url: string;
  /** The method of the last request (a 303 turns it into GET). */
  method: string;
  /** The body of the last request (a redirect can have dropped it). */
  body?: string;
}

/**
 * Probe a URL to determine if it requires x402 payment, without paying.
 * Follows up to 5 redirects, checking every address again.
 * Returns the response directly - caller checks status. Aborting `cancelled` stops it.
 */
export async function probeUrl(
  url: string,
  method: string = 'GET',
  headers?: Record<string, string>,
  body?: string,
  cancelled?: AbortSignal,
): Promise<ProbeResult> {
  const signal = timeoutOr(PROBE_TIMEOUT_MS, cancelled);
  const sent = requestHeaders(headers);
  let current = url;
  let currentMethod = method.toUpperCase();
  let currentBody = body || undefined; // sent with any method, GET included, as the CLI does

  for (let redirects = 0; ; redirects++) {
    validateUrl(current);
    const response = await sendRequest(current,
      { method: currentMethod, headers: sent, body: currentBody, signal });

    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null;
    if (!location) return { response, url: current, method: currentMethod, body: currentBody };
    if (redirects >= MAX_REDIRECTS) {
      throw new Error(`${url} redirected more than ${MAX_REDIRECTS} times`);
    }
    await response.body?.cancel().catch(() => undefined);

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error(`${current} redirected to an invalid URL`);
    }
    // Same rules as fetch: 303 (and 301/302 after a POST) continue as GET
    // without a body. fetch has no GET with a body; the CLI drops it here too
    if ((response.status === 303 && currentMethod !== 'HEAD') ||
        ((response.status === 301 || response.status === 302) && (currentMethod === 'POST' || currentMethod === 'GET'))) {
      currentMethod = 'GET';
      currentBody = undefined;
      sent.delete('content-type');
    }
    if (next.origin !== new URL(current).origin) {
      for (const name of [...sent.keys()]) {
        if (!PORTABLE_HEADERS.has(name)) sent.delete(name);
      }
    }
    current = next.toString();
  }
}

/** A signal for `ms` from now, or sooner when `other` is aborted. */
function timeoutOr(ms: number, other: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (!other) return timeout;
  // AbortSignal.any needs Node 20
  const both = new AbortController();
  for (const signal of [timeout, other]) {
    if (signal.aborted) both.abort(signal.reason);
    signal.addEventListener('abort', () => both.abort(signal.reason), { once: true, signal: both.signal });
  }
  return both.signal;
}

/**
 * Everything that can rule out a paid request before Key 1 signs it: the URL
 * (HTTPS, public address, DNS answers included), the method and the caller's
 * headers. Throws X402RequestError, or a plain Error when the host can't be
 * looked up.
 */
export async function checkPaidRequest(url: string, method: string, headers: Record<string, string>): Promise<void> {
  requireHttps(url);
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method)) throw new X402RequestError(`Invalid HTTP method "${method}"`);
  requestHeaders(headers, '');
  await checkHost(bareHost(new URL(url)));
}

/**
 * How long to wait for the answer to a paid request: what the API's offer
 * says it needs (maxTimeoutSeconds), within bounds. When that isn't known (0
 * says nothing either), the longest.
 */
export function paidTimeoutMs(maxTimeoutSeconds: number | undefined): number {
  if (!maxTimeoutSeconds || !Number.isFinite(maxTimeoutSeconds)) return PAID_TIMEOUT_MAX_MS;
  return Math.min(PAID_TIMEOUT_MAX_MS, Math.max(PAID_TIMEOUT_MIN_MS, maxTimeoutSeconds * 1000 + PAID_TIMEOUT_MARGIN_MS));
}

/**
 * Send a request with an x402 payment header. HTTPS only, and redirects are
 * not followed, so the signed payment goes to this URL and nowhere else.
 * X402RequestError means nothing was sent; any other error means the
 * payment may have reached the API.
 */
export async function fetchWithPayment(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  xPayment: string,
  timeoutMs: number = PAID_TIMEOUT_MAX_MS,
): Promise<ApiResponse> {
  requireHttps(url);
  return sendRequest(url, {
    method: method.toUpperCase(),
    headers: requestHeaders(headers, xPayment),
    body: body || undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * Read a response body, keeping at most `maxBytes` (the rest is dropped and
 * `truncated` is set). When the connection breaks, `error` is set and the
 * part that arrived is returned.
 */
export async function readResponseBytes(
  response: Pick<Response, 'body'>,
  maxBytes: number = MAX_RESPONSE_BODY,
): Promise<{ bytes: Uint8Array; truncated: boolean; error?: Error }> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  let error: Error | undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - size));
        size = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } catch (e) {
    error = e instanceof Error ? e : new Error(String(e));
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated, ...(error ? { error } : {}) };
}
