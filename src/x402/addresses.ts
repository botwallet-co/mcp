// Which addresses a request to a paid API may go to: only ones on the public
// internet. An agent can be asked to probe any URL, so neither a local name or
// address nor a public name that points to one is reached. The same rules as
// the CLI's (packages/cli-go/x402/client.go).

import { lookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/** Botwallet will not send this request (its URL, method or headers). Nothing was sent. */
export class X402RequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'X402RequestError';
  }
}

// This machine, private networks, link-local (cloud metadata at
// 169.254.169.254), carrier-grade NAT, multicast and reserved ranges.
// BlockList checks IPv4-mapped IPv6 (::ffff:a.b.c.d) against the IPv4 rules
// itself.
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  // ::, ::1 and the old IPv4-compatible form ::a.b.c.d
  ['::', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
  // NAT64 prefix for a network's own use (RFC 8215)
  ['64:ff9b:1::', 48],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

// Ranges whose addresses stand for an IPv4 address
const nat64 = new BlockList(); // RFC 6052: the last 4 bytes
nat64.addSubnet('64:ff9b::', 96, 'ipv6');
const sixToFour = new BlockList(); // RFC 3056: bytes 2 to 5
sixToFour.addSubnet('2002::', 16, 'ipv6');

/** The 16-bit groups of an IPv6 address in the form URL parsers write it: hex groups and at most one "::". */
function groups(address: string): number[] {
  const [head, tail] = new URL(`http://[${address}]/`).hostname.slice(1, -1).split('::');
  const parse = (part: string | undefined) => (part ? part.split(':').map(group => parseInt(group, 16)) : []);
  const start = parse(head);
  const end = parse(tail);
  return [...start, ...Array<number>(8 - start.length - end.length).fill(0), ...end];
}

/** The IPv4 address a NAT64 or 6to4 address stands for, or undefined. */
function embeddedIPv4(address: string): string | undefined {
  const first = nat64.check(address, 'ipv6') ? 6 : sixToFour.check(address, 'ipv6') ? 1 : undefined;
  if (first === undefined) return undefined;
  return groups(address).slice(first, first + 2).flatMap(group => [group >> 8, group & 0xff]).join('.');
}

/** True for an IP address that isn't on the public internet. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family !== 6) return false;
  if (address.includes('%')) return true; // with a zone: on a local link
  if (blocked.check(address, 'ipv6')) return true;
  const v4 = embeddedIPv4(address);
  return v4 !== undefined && blocked.check(v4, 'ipv4');
}

/** The host as an address or DNS name: no IPv6 brackets, no trailing dot, lower case. */
export function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

const refusal = (what: string) =>
  new X402RequestError(`Cannot make x402 requests to private or local network addresses (${what})`);

/**
 * Check a URL without any network access: http(s) only, and no local or
 * private host given by name or as an IP address. Throws X402RequestError.
 */
export function validateUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new X402RequestError(`Invalid URL: ${url}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new X402RequestError(`Only HTTP(S) URLs are supported, got ${parsed.protocol}`);
  }

  const host = bareHost(parsed);
  if (!host || host === 'localhost' || host.endsWith('.localhost') || isBlockedAddress(host)) {
    throw refusal(host || 'no host');
  }
  return parsed;
}

/**
 * Every address `host` points to, or an error when any of them is not on the
 * public internet (X402RequestError) or the lookup failed.
 */
function publicAddresses(host: string, done: (error: Error | null, addresses: LookupAddress[]) => void): void {
  lookup(host, { all: true, verbatim: true }, (error, addresses) => {
    if (error) return done(new Error(`Could not find ${host} (${error.message})`), []);
    const local = addresses.find(a => isBlockedAddress(a.address));
    if (local) return done(refusal(`${host} is ${local.address}`), []);
    if (addresses.length === 0) return done(new Error(`Could not find ${host}`), []);
    done(null, addresses);
  });
}

/**
 * The name lookup of every connection to an API. The connection is made to
 * the addresses checked here: looking the name up once to check it and again
 * to connect could give two different answers.
 */
export const publicLookup: LookupFunction = (host, options, callback) => {
  publicAddresses(host, (error, addresses) => {
    if (error) return callback(error, '', 0);
    // Node asks for all addresses when it tries IPv4 and IPv6 in turn
    if (options.all) return callback(null, addresses);
    const wanted = addresses.find(a => a.family === options.family) ?? addresses[0];
    callback(null, wanted.address, wanted.family);
  });
};

/** Resolves when `host` is found and only points to public addresses. Throws like publicLookup. */
export async function checkHost(host: string): Promise<void> {
  if (isIP(host)) return;
  await new Promise<void>((resolve, reject) => publicAddresses(host, error => (error ? reject(error) : resolve())));
}
