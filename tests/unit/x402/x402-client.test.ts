// x402 client helpers, offline: parsing 402 answers the way the CLI does
// (packages/cli-go/x402), which payment options Botwallet can pay, the payment
// header, and which addresses the MCP refuses to call. fetch and DNS are mocked.

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const dns = vi.hoisted(() => ({ answers: new Map<string, string[]>() }));
vi.mock('node:dns', () => ({
  lookup: (host: string, _options: object, done: (e: Error | null, a: object[]) => void) => {
    const answer = dns.answers.get(host);
    if (!answer) return done(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }), []);
    done(null, answer.map(address => ({ address, family: address.includes(':') ? 6 : 4 })));
  },
}));
// The requests themselves are tested in request.test.ts
vi.mock('../../../src/x402/request.js', () => ({
  sendRequest: (url: string, request: RequestInit) => fetch(url, request),
}));

import {
  checkAnsweringHost,
  checkPaidRequest,
  encodeUrl,
  fetchWithPayment,
  paidTimeoutMs,
  probeUrl,
  readResponseBytes,
  requireHttps,
} from '../../../src/x402/client.js';
import { checkHost, publicLookup, validateUrl, X402RequestError } from '../../../src/x402/addresses.js';
import {
  availableNetworks,
  buildXPaymentHeader,
  findSolanaOption,
  getAmount,
  serverNetworkName,
  parse402Response,
  parsePaymentResponse,
  whyNotPayable,
  type X402PaymentOption,
} from '../../../src/x402/parser.js';
import encodeCases from '../../fixtures/encode-url.json' with { type: 'json' };
import { testAddress, USDC_DEVNET, USDC_MAINNET } from '../../helpers/solana-messages.js';

const PAY_TO = testAddress('merchant');
const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const CAIP2_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const CAIP2_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

const usdcOption = (extra: Partial<X402PaymentOption> = {}): X402PaymentOption => ({
  scheme: 'exact', network: 'solana', asset: USDC_MAINNET, payTo: PAY_TO, maxAmountRequired: '10000', ...extra,
});

const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

afterEach(() => {
  vi.unstubAllGlobals();
  dns.answers.clear();
});

// The cases are the CLI's (TestEncodeURL in packages/cli-go/x402)
describe('encodeUrl', () => {
  it.each(encodeCases.cases)('$name', ({ url, want }) => {
    expect(encodeUrl(url)).toBe(want);
    expect(encodeUrl(want)).toBe(want);
  });

  it('reads a long run of spaces once', () => {
    const run = ' '.repeat(200_000);
    const started = performance.now();
    expect(encodeUrl(`${run}https://h.co/${run}x${run}`)).toBe(`https://h.co/${'%20'.repeat(200_000)}x`);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('parse402Response', () => {
  it('reads v1 payment options from the JSON body', async () => {
    const res = new Response(JSON.stringify({
      x402Version: 1,
      error: 'X-PAYMENT header is required',
      accepts: [{
        scheme: 'exact', network: 'solana', maxAmountRequired: '10000', resource: 'https://api.example.com/data',
        description: 'Weather data', payTo: PAY_TO, asset: USDC_MAINNET, maxTimeoutSeconds: 60,
        extra: { feePayer: testAddress('facilitator') },
      }],
    }), { status: 402, headers: { 'content-type': 'application/json' } });

    const pr = await parse402Response(res);
    expect(pr.x402Version).toBe(1);
    expect(pr.accepts).toHaveLength(1);
    expect(pr.accepts[0]).toMatchObject({
      scheme: 'exact', network: 'solana', payTo: PAY_TO, asset: USDC_MAINNET, description: 'Weather data',
    });
    expect(getAmount(pr.accepts[0])).toBe('10000');
  });

  it('reads v2 payment options from the base64 Payment-Required header when the body is empty', async () => {
    const header = base64({
      x402Version: 2,
      accepts: [{ scheme: 'exact', network: CAIP2_MAINNET, amount: '25000', payTo: PAY_TO, asset: USDC_MAINNET }],
    });
    const pr = await parse402Response(new Response('', { status: 402, headers: { 'Payment-Required': header } }));
    expect(pr.x402Version).toBe(2);
    expect(getAmount(pr.accepts[0])).toBe('25000');
    expect(serverNetworkName(pr.accepts[0])).toBe('solana-mainnet');
  });

  it('accepts an unpadded header and falls back to it when the body has no options', async () => {
    const header = base64({ accepts: [usdcOption()] }).replace(/=+$/, '');
    const res = new Response('{"error":"pay first"}', { status: 402, headers: { 'payment-required': header } });
    expect((await parse402Response(res)).accepts[0].payTo).toBe(PAY_TO);
  });

  it('falls back to the header when the body is not JSON', async () => {
    const res = new Response('<html>Payment required</html>', {
      status: 402, headers: { 'payment-required': base64({ accepts: [usdcOption()] }) },
    });
    expect((await parse402Response(res)).accepts).toHaveLength(1);
  });

  it('no longer reads the old x-payment response header', async () => {
    const res = new Response('', {
      status: 402, headers: { 'x-payment': JSON.stringify({ accepts: [{ network: 'solana', pay_to: PAY_TO, amount: '1' }] }) },
    });
    await expect(parse402Response(res)).rejects.toThrow(/no payment options/);
  });

  it('says what is missing', async () => {
    await expect(parse402Response(new Response('', { status: 402 })))
      .rejects.toThrow('402 response contains no payment options (empty body, no payment-required header)');
    await expect(parse402Response(new Response('{"accepts":[]}', { status: 402 })))
      .rejects.toThrow(/402 body contains no payment options/);
    await expect(parse402Response(new Response('', { status: 402, headers: { 'payment-required': 'not base64!' } })))
      .rejects.toThrow(/not valid base64/);
    await expect(parse402Response(new Response('', { status: 402, headers: { 'payment-required': base64({ accepts: [] }) } })))
      .rejects.toThrow(/header contains no payment options/);
  });

  it('refuses a 402 body over 1 MB', async () => {
    const big = JSON.stringify({ accepts: [usdcOption({ description: 'x'.repeat(1024 * 1024) })] });
    await expect(parse402Response(new Response(big, { status: 402 }))).rejects.toThrow(/exceeds 1 MB/);
  });

  it('ignores fields of the wrong type instead of trusting them', async () => {
    const res = new Response(JSON.stringify({
      accepts: [{ scheme: 'exact', network: 'solana', asset: USDC_MAINNET, payTo: PAY_TO, maxAmountRequired: 10000 }],
    }), { status: 402 });
    expect(getAmount((await parse402Response(res)).accepts[0])).toBe('');
  });
});

describe('getAmount', () => {
  it('prefers v2 amount over v1 maxAmountRequired, as the CLI does', () => {
    expect(getAmount(usdcOption({ amount: '5', maxAmountRequired: '9' }))).toBe('5');
    expect(getAmount(usdcOption({ amount: undefined, maxAmountRequired: '9' }))).toBe('9');
    expect(getAmount(usdcOption({ amount: '', maxAmountRequired: undefined }))).toBe('');
  });
});

describe('Solana networks', () => {
  it('tells the Botwallet server which Solana network an offer is for', () => {
    const cases: Record<string, string> = {
      solana: 'solana-mainnet',
      'solana-mainnet': 'solana-mainnet',
      [CAIP2_MAINNET]: 'solana-mainnet',
      'solana-devnet': 'solana-devnet',
      'Solana-Devnet': 'solana-devnet',
      [CAIP2_DEVNET]: 'solana-devnet',
    };
    for (const [input, want] of Object.entries(cases)) {
      expect(serverNetworkName(usdcOption({ network: input })), input).toBe(want);
    }
  });

  it('lists the networks on offer once each', () => {
    const pr = { accepts: [usdcOption({ network: 'base' }), usdcOption({ network: 'Base' }), usdcOption()] };
    expect(availableNetworks(pr)).toEqual(['base', 'solana']);
  });
});

describe('which payment options Botwallet can pay', () => {
  const cases: Array<[string, Partial<X402PaymentOption>, boolean]> = [
    ['USDC on solana', {}, true],
    ['USDC on solana-mainnet', { network: 'solana-mainnet' }, true],
    ['USDC on CAIP-2 mainnet', { network: CAIP2_MAINNET }, true],
    ['scheme in capitals', { scheme: 'EXACT' }, true],
    ['USDC-Dev on solana-devnet', { network: 'solana-devnet', asset: USDC_DEVNET }, true],
    ['USDC-Dev on CAIP-2 devnet', { network: CAIP2_DEVNET, asset: USDC_DEVNET }, true],
    ['SOL on solana', { asset: WRAPPED_SOL }, false],
    ['no asset', { asset: undefined }, false],
    ['other scheme', { scheme: 'upto' }, false],
    ['no scheme', { scheme: undefined }, false],
    ['mainnet USDC on devnet', { network: 'solana-devnet' }, false],
    ['devnet USDC on mainnet', { asset: USDC_DEVNET }, false],
    ['CAIP-2 testnet', { network: 'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z' }, false],
    ['USDC on Base', { network: 'base', asset: BASE_USDC }, false],
  ];
  for (const [name, change, want] of cases) {
    it(`${name}: ${want ? 'payable' : 'not payable'}`, () => {
      expect(findSolanaOption({ accepts: [usdcOption(change)] }) !== undefined).toBe(want);
    });
  }

  it('picks the USDC option even when another token comes first', () => {
    const pr = {
      accepts: [
        usdcOption({ network: 'base', asset: BASE_USDC, payTo: '0xabc' }),
        usdcOption({ asset: WRAPPED_SOL, maxAmountRequired: '1000000' }),
        usdcOption(),
      ],
    };
    expect(findSolanaOption(pr)).toMatchObject({ asset: USDC_MAINNET, maxAmountRequired: '10000' });
    expect(findSolanaOption({ accepts: pr.accepts.slice(0, 2) })).toBeUndefined();
  });

  it('refuses what the CLI refuses, and says why', () => {
    const devnet = usdcOption({ network: 'solana-devnet', asset: USDC_DEVNET });
    const facilitator = usdcOption({ extra: { feePayer: testAddress('facilitator') } });
    const cases: Array<[X402PaymentOption, number | undefined, string]> = [
      [devnet, 1, 'The API asks for USDC on Solana devnet, and this wallet is on Solana mainnet. Nothing was prepared or paid.'],
      [usdcOption(), 2, 'The API uses x402 version 2. Botwallet pays x402 version 1. Nothing was prepared or paid.'],
      [facilitator, 1, 'The API wants its own account to pay the Solana network fee (extra.feePayer).'],
      [usdcOption({ network: 'base', asset: BASE_USDC }), 1, 'No option to pay in USDC on Solana.'],
    ];
    for (const [option, x402Version, why] of cases) {
      const pr = { accepts: [option], x402Version };
      expect(findSolanaOption(pr, 'mainnet-beta')).toBeUndefined();
      expect(whyNotPayable(pr, 'mainnet-beta')).toContain(why);
    }
    // Another server's wallet can be on devnet
    expect(findSolanaOption({ accepts: [devnet], x402Version: 1 }, '')).toBe(devnet);
  });
});

describe('payment headers', () => {
  it('writes the x402 version 1 payload the CLI writes, in base64', () => {
    const json = (header: string) => Buffer.from(header, 'base64').toString();
    expect(json(buildXPaymentHeader('AQID', CAIP2_MAINNET)))
      .toBe(`{"x402Version":1,"scheme":"exact","network":"${CAIP2_MAINNET}","payload":{"transaction":"AQID"}}`);
    expect(JSON.parse(json(buildXPaymentHeader('AQID', ''))).network).toBe('solana');
  });

  it('reads what the API reports about the payment', () => {
    const report = { success: true, transaction: '5sig', network: 'solana', payer: 'me' };
    const read = (value: string) => parsePaymentResponse(new Headers({ 'x-payment-response': value }));
    expect(read(base64(report))).toMatchObject(report);
    expect(read(base64(report).replace(/=+$/, ''))).toMatchObject(report);
    expect(read('not base64!')).toBeUndefined();
    expect(parsePaymentResponse(new Headers())).toBeUndefined();
  });
});

describe('validateUrl', () => {
  const refused = [
    'http://localhost:8080/secret',
    'http://LOCALHOST./',
    'http://api.localhost/',
    'http://127.0.0.1/',
    'http://127.0.0.2/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://0.0.0.0/',
    'http://[::1]:8080/',
    'http://[::]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[::7f00:1]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[fd00:ec2::254]/',
    'http://[fe80::1]/',
    'http://10.1.2.3/',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://192.168.1.1/',
    'http://100.64.0.1/',
    'http://100.100.100.200/',
    'http://224.0.0.1/',
    // NAT64 and 6to4 forms of 127.0.0.1, 10.1.2.3 and 169.254.169.254
    'http://[64:ff9b::7f00:1]/',
    'http://[64:ff9b::10.1.2.3]/',
    'http://[64:ff9b:1::1]/',
    'http://[2002:a9fe:a9fe::1]/',
  ];
  for (const url of refused) {
    it(`refuses ${url}`, () => {
      expect(() => validateUrl(url)).toThrow(X402RequestError);
      expect(() => validateUrl(url)).toThrow(/private or local/);
    });
  }

  it('refuses other schemes and invalid URLs', () => {
    expect(() => validateUrl('ftp://example.com/file')).toThrow(/Only HTTP\(S\)/);
    expect(() => validateUrl('file:///etc/passwd')).toThrow(X402RequestError);
    expect(() => validateUrl('not a url')).toThrow(/Invalid URL/);
  });

  for (const url of ['https://api.example.com/data', 'http://8.8.8.8/', 'https://[2606:4700:4700::1111]/', 'http://172.32.0.1/', 'http://100.128.0.1/', 'https://[64:ff9b::8.8.8.8]/']) {
    it(`allows ${url}`, () => {
      expect(() => validateUrl(url)).not.toThrow();
    });
  }
});

describe('host names', () => {
  type Answer = { error: Error | null; address: unknown };
  const connectTo = (host: string, all: boolean) => new Promise<Answer>(resolve =>
    publicLookup(host, { all }, (error, address) => resolve({ error, address })));

  it('refuses a name when any address it points to is local, also for the connection itself', async () => {
    dns.answers.set('metadata.google.internal', ['169.254.169.254']);
    dns.answers.set('rebind.example.com', ['93.184.215.14', '127.0.0.1']);
    dns.answers.set('v6.example.com', ['::1']);
    for (const host of dns.answers.keys()) {
      await expect(checkHost(host)).rejects.toThrow(X402RequestError);
      for (const all of [true, false]) expect((await connectTo(host, all)).error).toBeInstanceOf(X402RequestError);
    }
    await expect(checkHost('rebind.example.com')).rejects.toThrow(/rebind\.example\.com is 127\.0\.0\.1/);
  });

  it('a name that changes after it was checked still gets no connection to a local address', async () => {
    dns.answers.set('api.example.com', ['93.184.215.14']);
    await expect(checkHost('api.example.com')).resolves.toBeUndefined();
    dns.answers.set('api.example.com', ['127.0.0.1']);
    expect((await connectTo('api.example.com', true)).error).toBeInstanceOf(X402RequestError);
  });

  it('connects to the addresses it checked', async () => {
    dns.answers.set('api.example.com', ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c']);
    expect(await connectTo('api.example.com', false)).toEqual({ error: null, address: '93.184.215.14' });
    expect((await connectTo('api.example.com', true)).address).toHaveLength(2);
  });

  it('reports a failed lookup as a plain error, not as a refused address', async () => {
    const err = await checkHost('nowhere.example.com').catch((e: unknown) => e as Error) as Error;
    expect(err).not.toBeInstanceOf(X402RequestError);
    expect(err.message).toMatch(/Could not find nowhere\.example\.com/);
  });
});

describe('requireHttps and checkPaidRequest', () => {
  beforeEach(() => { dns.answers.set('api.example.com', ['93.184.215.14']); });

  it('refuses to pay over plain HTTP', async () => {
    expect(() => requireHttps('http://api.example.com/data')).toThrow(/HTTPS/);
    await expect(checkPaidRequest('http://api.example.com/data', 'GET', {})).rejects.toThrow(X402RequestError);
    await expect(checkPaidRequest('https://api.example.com/data', 'GET', {})).resolves.toBeUndefined();
  });

  it('refuses a method or header that cannot be sent, before anything is signed', async () => {
    const url = 'https://api.example.com/data';
    await expect(checkPaidRequest(url, 'GET /', {})).rejects.toThrow(X402RequestError);
    await expect(checkPaidRequest(url, 'GET', { 'Bad Header': 'x' })).rejects.toThrow(X402RequestError);
    await expect(checkPaidRequest(url, 'GET', { Host: 'other.example' })).rejects.toThrow(/Host header/);
  });

  it('waits for a paid answer as long as the offer says, within bounds', () => {
    expect(paidTimeoutMs(5)).toBe(30_000);
    expect(paidTimeoutMs(60)).toBe(70_000);
    expect(paidTimeoutMs(86_400)).toBe(180_000);
    expect(paidTimeoutMs(undefined)).toBe(180_000);
    expect(paidTimeoutMs(0)).toBe(180_000);
  });
});

describe('checkAnsweringHost', () => {
  const PROBED = 'https://api.example.com/data';

  for (const answered of [
    PROBED,
    'https://api.example.com/v2/data?q=1',
    'https://api.example.com:8443/data',
    'https://API.Example.COM/data',
    'https://api.example.com./data',
  ]) {
    it(`accepts an answer from ${answered}`, () => {
      expect(() => checkAnsweringHost(PROBED, answered)).not.toThrow();
    });
  }

  it('accepts a redirect from HTTP to HTTPS on the same host', () => {
    expect(() => checkAnsweringHost('http://api.example.com/data', PROBED)).not.toThrow();
  });

  for (const [answered, host] of [
    ['https://pay.other.example/data', 'pay.other.example'],
    ['https://eu.api.example.com/data', 'eu.api.example.com'],
    ['https://example.com/data', 'example.com'],
    ['https://api.example.com.evil.example/data', 'api.example.com.evil.example'],
    ['https://93.184.215.14/data', '93.184.215.14'],
  ]) {
    it(`refuses an answer from ${answered}, naming both hosts`, () => {
      expect(() => checkAnsweringHost(PROBED, answered)).toThrow(X402RequestError);
      expect(() => checkAnsweringHost(PROBED, answered))
        .toThrow(`api.example.com redirected to another host, ${host}. Nothing was prepared or paid`);
    });
  }
});

describe('checkAnsweringHost and look-alike letters', () => {
  // "İ" (U+0130) lower-cases to "i" in some libraries, but it is another DNS name.
  // The CLI's CheckAnsweringHost must refuse this pair too.
  it('refuses a host that differs by a look-alike letter', () => {
    const answered = 'https://api.ex\u0130mple.com/data';
    expect(new URL(answered).hostname).not.toBe('api.example.com');
    expect(() => checkAnsweringHost('https://api.example.com/data', answered)).toThrow(X402RequestError);
  });
});

describe('probeUrl', () => {
  it('follows redirects, checking every address again', async () => {
    dns.answers.set('api.example.com', ['93.184.215.14']);
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === 'https://api.example.com/start') {
        return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
      }
      return new Response('secret');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(probeUrl('https://api.example.com/start')).rejects.toThrow(/private or local/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns where the answer came from, as GET after a 303, without credentials for another site', async () => {
    dns.answers.set('api.example.com', ['93.184.215.14']);
    dns.answers.set('pay.example.net', ['93.184.215.15']);
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === 'https://api.example.com/q') {
        return new Response(null, { status: 303, headers: { location: 'https://pay.example.net/q2' } });
      }
      return new Response('', { status: 402 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const probe = await probeUrl('https://api.example.com/q', 'POST',
      { Authorization: 'Bearer abc', 'X-Api-Key': 'abc', 'Accept-Language': 'de', 'Content-Type': 'application/json' }, '{"q":1}');
    expect(probe).toMatchObject({ url: 'https://pay.example.net/q2', method: 'GET' });
    const second = fetchMock.mock.calls[1][1]!;
    expect(second.method).toBe('GET');
    expect(second.body).toBeUndefined();
    expect(new Headers(second.headers).get('authorization')).toBeNull();
    expect(new Headers(second.headers).get('x-api-key')).toBeNull();
    expect(new Headers(second.headers).get('accept-language')).toBe('de');
    expect(new Headers(second.headers).get('content-type')).toBeNull();
  });

  it('sends a body with GET too, until a redirect drops it', async () => {
    dns.answers.set('api.example.com', ['93.184.215.14']);
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      const [, status] = /\/(\d+)$/.exec(url) ?? [];
      return status
        ? new Response(null, { status: Number(status), headers: { location: '/data' } })
        : new Response('', { status: 402 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const direct = await probeUrl('https://api.example.com/data', 'GET', {}, '{"q":1}');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'GET', body: '{"q":1}' });
    expect(direct).toMatchObject({ method: 'GET', body: '{"q":1}' });
    for (const [status, want] of [[301, undefined], [302, undefined], [303, undefined], [307, '{"q":1}'], [308, '{"q":1}']] as const) {
      const probe = await probeUrl(`https://api.example.com/${status}`, 'GET', {}, '{"q":1}');
      expect(probe.body, String(status)).toBe(want);
      expect(fetchMock.mock.lastCall![1]!.body, String(status)).toBe(want);
    }
    expect((await probeUrl('https://api.example.com/data', 'GET', {}, '')).body).toBeUndefined();
  });

  it('stops after 5 redirects', async () => {
    dns.answers.set('api.example.com', ['93.184.215.14']);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 307, headers: { location: '/again' } })));
    await expect(probeUrl('https://api.example.com/loop')).rejects.toThrow(/redirected more than 5 times/);
  });
});

describe('fetchWithPayment', () => {
  it('sends X-Payment last, so a caller header cannot replace it, and does not follow redirects', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithPayment('https://api.example.com/data', 'post', { 'x-payment': 'forged', Accept: 'application/json' },
      '{"q":1}', 'signed');
    const init = fetchMock.mock.calls[0][1]!;
    const headers = new Headers(init.headers);
    expect(headers.get('x-payment')).toBe('signed');
    expect(headers.get('accept')).toBe('application/json');
    expect(init).toMatchObject({ method: 'POST', body: '{"q":1}' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends a body with GET too', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    await fetchWithPayment('https://api.example.com/data', 'GET', {}, '{"q":1}', 'signed');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'GET', body: '{"q":1}' });
  });

  it('never sends a payment over plain HTTP', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchWithPayment('http://api.example.com/data', 'GET', {}, undefined, 'signed'))
      .rejects.toThrow(X402RequestError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('readResponseBytes', () => {
  const read = async (body: ConstructorParameters<typeof Response>[0], max: number) => {
    const { bytes, ...rest } = await readResponseBytes(new Response(body), max);
    return { text: new TextDecoder().decode(bytes), ...rest };
  };

  it('keeps at most the size limit', async () => {
    expect(await read('a'.repeat(100), 10)).toEqual({ text: 'a'.repeat(10), truncated: true });
    expect(await read('short', 10)).toEqual({ text: 'short', truncated: false });
  });

  it('keeps what arrived when the connection breaks', async () => {
    let sent = false;
    const broken = new ReadableStream({
      pull(controller) {
        if (sent) controller.error(new Error('socket hang up'));
        else controller.enqueue(new TextEncoder().encode('half'));
        sent = true;
      },
    });
    expect(await read(broken, 10)).toMatchObject({ text: 'half', error: { message: 'socket hang up' } });
  });
});
