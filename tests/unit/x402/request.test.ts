// Requests to APIs against a local HTTP server, and what of an API's answer
// goes to the agent.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import { X402RequestError } from '../../../src/x402/addresses.js';
import { readAnswer } from '../../../src/x402/answer.js';
import { sendRequest } from '../../../src/x402/request.js';

const received: Array<{ method?: string; host?: string; length?: string; body: string }> = [];
let server: http.Server;
let port: number;

/** Stands in for publicLookup: the name's one address is this computer. */
const toThisComputer: LookupFunction = (_host, options, done) => (options.all
  ? done(null, [{ address: '127.0.0.1', family: 4 }])
  : done(null, '127.0.0.1', 4));

beforeAll(async () => {
  server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      received.push({ method: request.method, host: request.headers.host, length: request.headers['content-length'], body });
      if (request.url === '/slow') return;
      if (request.url === '/moved') return void response.writeHead(302, { location: '/' }).end();
      if (request.url === '/gzip') return void response.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync('unpacked'));
      if (request.url === '/empty') return void response.writeHead(200, { 'content-encoding': 'gzip', 'content-length': '0' }).end();
      if (request.url === '/nothing') return void response.writeHead(204, { 'content-encoding': 'gzip' }).end();
      if (request.url === '/damaged') return void response.writeHead(200, { 'content-encoding': 'gzip' }).end('not gzip');
      if (request.url === '/closed') return void response.socket!.end();
      if (request.url?.startsWith('/switch')) {
        response.socket!.write(`HTTP/1.1 101 Switching Protocols\r\n${request.url === '/switch' ? 'Upgrade: other\r\nConnection: Upgrade\r\n' : ''}\r\n`);
        return;
      }
      if (request.url === '/half') {
        response.writeHead(200, { 'content-length': '100' });
        response.write('half');
        return void setTimeout(() => response.destroy(), 20);
      }
      response.writeHead(402, { 'X-Test': 'yes' }).end('pay');
    });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const send = (target: string, request: { method?: string; body?: string; signal?: AbortSignal } = {}, lookup = toThisComputer) =>
  sendRequest(`http://api.example.com:${port}${target}`,
    { method: 'GET', headers: new Headers(), signal: AbortSignal.timeout(5000), ...request }, lookup);

const text = async (r: { body: ReadableStream<Uint8Array> | null }) => new Response(r.body).text();

describe('sendRequest', () => {
  it('connects to the address the lookup gives, and names the host of the URL', async () => {
    const response = await send('/', { method: 'POST', body: '{"q":"ü"}' });
    expect(response).toMatchObject({ status: 402, ok: false });
    expect(response.headers.get('x-test')).toBe('yes');
    expect(await text(response)).toBe('pay');
    expect(received.at(-1)).toEqual({ method: 'POST', host: `api.example.com:${port}`, length: '10', body: '{"q":"ü"}' });
  });

  it('sends the body of a GET', async () => {
    await text(await send('/', { body: '{"q":1}' }));
    expect(received.at(-1)).toMatchObject({ method: 'GET', length: '7', body: '{"q":1}' });
  });

  it('says that a POST has no body', async () => {
    await text(await send('/', { method: 'POST' }));
    expect(received.at(-1)?.length).toBe('0');
  });

  it('refuses to connect when the lookup refuses the address', async () => {
    const before = received.length;
    const refuse: LookupFunction = (_host, _options, done) => done(new X402RequestError('a private or local address'), '', 4);
    await expect(send('/', {}, refuse)).rejects.toThrow(X402RequestError);
    expect(received).toHaveLength(before);
  });

  it('does not follow a redirect, and unpacks a compressed answer', async () => {
    expect((await send('/moved')).status).toBe(302);
    expect(await text(await send('/gzip'))).toBe('unpacked');
  });

  // An error here that nothing catches fails the run. scripts/check-package.mjs does this on Node 18
  it('lets go of an answer, before and after it has arrived', async () => {
    for (const target of ['/', '/moved', '/gzip', '/damaged', '/half']) {
      for (const ms of [0, 50]) {
        const { body } = await send(target);
        await new Promise(resolve => { setTimeout(resolve, ms); });
        await body!.cancel().catch(() => undefined); // it rejects when the answer broke off
      }
    }
    await vi.waitFor(() => new Promise<void>((resolve, reject) => {
      server.getConnections((_error, open) => (open === 0 ? resolve() : reject(new Error(`${open} connections are open`))));
    }));
  });

  it.each(['/switch', '/switch-without-upgrade', '/closed'])('fails at once when %s gives no answer to read', async (target) => {
    const start = Date.now();
    await expect(send(target)).rejects.toThrow(/instead of answering|without an answer|hang up/);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('stops when told to', async () => {
    const call = new AbortController();
    const answer = send('/slow', { signal: call.signal });
    setTimeout(() => call.abort(new Error('cancelled')), 30);
    await expect(answer).rejects.toThrow('cancelled');
  });
});

describe('readAnswer', () => {
  const URL_ASKED = 'https://api.example.com/data';
  const answerTo = (body: ConstructorParameters<typeof Response>[0], type = 'application/json') =>
    readAnswer(new Response(body, { headers: { 'content-type': type } }), URL_ASKED);

  it('gives text to the agent exactly as the API sent it, marked as the API\'s words', async () => {
    const body = '{"id": 12345678901234567890, "price": 1.10}';
    const answer = await answerTo(body);
    expect(answer).toMatchObject({ content: body, content_type: 'application/json', source_url: URL_ASKED });
    expect(answer.untrusted).toMatchObject({ fields: ['content', 'content_file', 'content_type'] });
    expect(answer.content_file).toBeUndefined();
  });

  it('puts a long or binary answer in a new file, whole', async () => {
    const long = 'é'.repeat(50_000);
    const binary = crypto.randomBytes(2000);
    binary[5] = 0;
    for (const [bytes, type] of [[Buffer.from(long), 'text/plain'], [binary, 'image/png']] as const) {
      const answer = await answerTo(new Uint8Array(bytes), type);
      const file = answer.content_file as { path: string; size_bytes: number; sha256: string };
      try {
        expect(fs.readFileSync(file.path).equals(bytes)).toBe(true);
        expect(file).toMatchObject({ size_bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
        if (type === 'text/plain') {
          expect(answer).toMatchObject({ content: 'é'.repeat(32 * 1024), content_cut: true });
        } else {
          expect(answer.content).toBeUndefined();
        }
      } finally {
        fs.rmSync(path.dirname(file.path), { recursive: true });
      }
    }
  });

  it('keeps what arrived of an answer that broke off, and says so', async () => {
    const answer = await readAnswer(await send('/half'), URL_ASKED);
    expect(answer.content).toBe('half');
    expect(answer.read_error).toMatch(/could not be read in full/);
  });

  it('reads an empty answer that is marked as compressed, and always gives a reason for a broken one', async () => {
    for (const target of ['/empty', '/nothing']) {
      const answer = await readAnswer(await send(target), URL_ASKED);
      expect(answer.content, target).toBe('');
      expect(answer.read_error, target).toBeUndefined();
    }
    expect((await readAnswer(await send('/damaged'), URL_ASKED)).read_error).toMatch(/in full \(.+\)/);
    const broken = new ReadableStream<Uint8Array>({ start: controller => controller.error(new Error('')) });
    expect((await readAnswer(new Response(broken), URL_ASKED)).read_error).toContain('the connection broke');
  });
});
