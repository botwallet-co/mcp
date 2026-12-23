// One HTTP request to an API. node:http and not fetch, because the
// connection has to use the addresses that were checked (publicLookup), which
// fetch has no way to set. The Host header and the TLS name stay the ones of
// the URL. Redirects are not followed.

import * as http from 'node:http';
import * as https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { publicLookup } from './addresses.js';

/** The part of a fetch Response this package reads. */
export type ApiResponse = Pick<Response, 'status' | 'statusText' | 'ok' | 'headers' | 'body'>;

export interface ApiRequest {
  method: string;
  headers: Headers;
  body?: string;
  /** Stops the request, also while its answer is read. */
  signal: AbortSignal;
}

/** The answer's body, unpacked: a server may compress it without being asked. */
function unpacked(answer: http.IncomingMessage): Readable {
  // Nothing to unpack, whatever the headers say
  if (answer.statusCode === 204 || answer.statusCode === 304 || answer.headers['content-length'] === '0') return answer;
  const encoding = (answer.headers['content-encoding'] ?? '').trim().toLowerCase();
  const unpack = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip()
    : encoding === 'deflate' ? createInflate()
      : encoding === 'br' ? createBrotliDecompress()
        : undefined;
  if (!unpack) return answer;
  answer.on('error', error => unpack.destroy(error));
  unpack.on('close', () => answer.destroy());
  return answer.pipe(unpack);
}

/**
 * The body as a web stream. Readable.toWeb isn't used: on Node 18, giving up an
 * answer that has already arrived (the page of a redirect) makes it throw where
 * nothing can catch it, and that stops the MCP server.
 */
function webStream(body: Readable): ReadableStream<Uint8Array> {
  const chunks = body[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await chunks.next() as IteratorResult<Uint8Array>;
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      body.destroy();
    },
  });
}

/** Send one request. `lookup` is only replaced by tests. */
export function sendRequest(
  url: string,
  { method, headers, body, signal }: ApiRequest,
  lookup: LookupFunction = publicLookup,
): Promise<ApiResponse> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);

    const target = new URL(url);
    const payload = body === undefined ? undefined : Buffer.from(body, 'utf8');
    const sent: Record<string, string> = Object.fromEntries(headers);
    // No body, but a method that usually has one: say so, as servers may wait for it
    if (payload || (method !== 'GET' && method !== 'HEAD')) sent['content-length'] = String(payload?.length ?? 0);

    const request = (target.protocol === 'https:' ? https : http).request(target, {
      method,
      headers: sent,
      lookup,
      agent: false, // never a connection that was opened for something else
    });

    let answer: http.IncomingMessage | undefined;
    const stop = () => {
      const reason = signal.reason as Error;
      answer?.destroy(reason);
      request.destroy(reason);
    };
    signal.addEventListener('abort', stop, { once: true });
    request.on('error', reject);
    // An answer of 101 comes as 'upgrade', or as 'response' when it names no
    // protocol. No answer to this request follows it
    const switched = () => {
      request.destroy();
      reject(new Error('The API switched protocols instead of answering'));
    };
    request.on('upgrade', (_message, socket) => {
      socket.destroy();
      switched();
    });
    request.on('close', () => {
      signal.removeEventListener('abort', stop);
      if (!answer) reject(new Error('The connection closed without an answer'));
    });
    request.on('response', message => {
      if (message.statusCode === 101) return switched();
      answer = message;
      const received = new Headers();
      for (let i = 0; i + 1 < message.rawHeaders.length; i += 2) {
        received.append(message.rawHeaders[i], message.rawHeaders[i + 1]);
      }
      const status = message.statusCode ?? 0;
      resolve({
        status,
        statusText: message.statusMessage ?? '',
        ok: status >= 200 && status < 300,
        headers: received,
        body: webStream(unpacked(message)),
      });
    });
    request.end(payload);
  });
}
