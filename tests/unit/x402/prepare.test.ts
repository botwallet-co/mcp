// The key of a probe must be the one the Agent CLI makes for it. The expected
// keys come from x402ProbeKey in packages/cli-go/cmd/x402_prepare.go.

import { describe, expect, it } from 'vitest';
import { x402ProbeKey } from '../../../src/x402/prepare.js';

describe('x402ProbeKey', () => {
  const plain = {
    url: 'https://api.example.com/data', method: 'GET', pay_to: 'merchant-1', amount: '10000',
    asset: 'usdc-1', network: 'solana-mainnet', scheme: 'exact',
  };

  it('is the CLI\'s key for a plain request', () => {
    expect(x402ProbeKey('wallet-1', plain, {}, undefined)).toBe('x402-c6095ade4537b0fcff02d7ad6be9f7ac');
    expect(x402ProbeKey('wallet-1', plain, {}, '')).toBe('x402-c6095ade4537b0fcff02d7ad6be9f7ac');
  });

  it('is the CLI\'s key with headers, a body and characters Go escapes', () => {
    const params = {
      ...plain, url: 'https://api.example.com/find?a=1&b=<2>', method: 'POST', amount: '25000', network: 'solana-devnet',
    };
    const body = '{"q":"caf\u00e9 \u2028 \\ \u{1F600}"}\n\t\b\f\u0001\u007f';
    const want = 'x402-f5309e863bc74fdef3f43d2bdb29d300';
    expect(x402ProbeKey('wallet-1', params, { 'X-Key': 'k&1', Accept: 'text/html', 10: 'ten', 9: 'nine', a: 'lower' }, body)).toBe(want);
    expect(x402ProbeKey('wallet-1', params, { a: 'lower', 9: 'nine', Accept: 'text/html', 'X-Key': ' k&1', 10: 'ten' }, body)).toBe(want);
  });

  it('differs for another wallet, price or address', () => {
    const keys = [
      x402ProbeKey('wallet-1', plain, {}, ''), x402ProbeKey('wallet-2', plain, {}, ''),
      x402ProbeKey('wallet-1', { ...plain, amount: '10001' }, {}, ''), x402ProbeKey('wallet-1', { ...plain, pay_to: 'merchant-2' }, {}, ''),
    ];
    expect(new Set(keys).size).toBe(4);
  });
});
