// Reading a 402 answer and choosing what to pay.
//
// Ported from the CLI (packages/cli-go/x402: parser.go, types.go and the
// network names of discover.go), which is the reference: the 402 is read from
// the JSON body or the base64 Payment-Required header (v2), and the payment
// header is x402 version 1's.

import { usdcMintFor } from '../solana/index.js';
import { readResponseBytes } from './client.js';
import type { ApiResponse } from './request.js';
import { cutText } from '../utils/untrusted.js';

/** Largest 402 body read for payment requirements (as the CLI). */
const MAX_402_BODY = 1024 * 1024;

/** One way the API accepts payment. v1 names the price maxAmountRequired, v2 amount. */
export interface X402PaymentOption {
  scheme?: string;
  network: string;
  maxAmountRequired?: string;
  amount?: string;
  resource?: string;
  description?: string;
  mimeType?: string;
  payTo: string;
  asset?: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}

export interface X402Requirements {
  accepts: X402PaymentOption[];
  error?: string;
  x402Version?: number;
}

// ---------------------------------------------------------------------------
// 402 payment requirements
// ---------------------------------------------------------------------------

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function toOption(raw: unknown): X402PaymentOption | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const extra = o.extra && typeof o.extra === 'object' && !Array.isArray(o.extra)
    ? o.extra as Record<string, unknown>
    : undefined;
  return {
    scheme: str(o.scheme),
    network: str(o.network) ?? '',
    maxAmountRequired: str(o.maxAmountRequired),
    amount: str(o.amount),
    resource: str(o.resource),
    description: str(o.description),
    mimeType: str(o.mimeType),
    payTo: str(o.payTo) ?? '',
    asset: str(o.asset),
    maxTimeoutSeconds: typeof o.maxTimeoutSeconds === 'number' ? o.maxTimeoutSeconds : undefined,
    extra,
  };
}

/** Requirements from parsed JSON, or null when it lists no payment options. */
function toRequirements(value: unknown): X402Requirements | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.accepts)) return null;
  const accepts = v.accepts.map(toOption).filter((o): o is X402PaymentOption => o !== null);
  if (accepts.length === 0) return null;
  return {
    accepts,
    error: str(v.error),
    x402Version: typeof v.x402Version === 'number' ? v.x402Version : undefined,
  };
}

/** Standard base64, padded or not (as the CLI accepts), or null. */
function decodeBase64(value: string): string | null {
  const s = value.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  const unpadded = s.replace(/=+$/, '');
  if (unpadded.length % 4 === 1 || (s.length !== unpadded.length && s.length % 4 !== 0)) return null;
  return Buffer.from(s, 'base64').toString('utf8');
}

/**
 * Parse x402 payment requirements from a 402 response: the JSON body (v1)
 * first, then the base64 "Payment-Required" header (v2). Reads the body.
 * Throws an Error saying what is missing.
 */
export async function parse402Response(response: Pick<ApiResponse, 'body' | 'headers'>): Promise<X402Requirements> {
  const { bytes, truncated } = await readResponseBytes(response, MAX_402_BODY);
  const text = new TextDecoder().decode(bytes);
  if (truncated) {
    throw new Error('402 response body exceeds 1 MB, so it is not a valid x402 response');
  }

  if (text.length > 2) { // skip empty "{}" or ""
    let fromBody: X402Requirements | null = null;
    try {
      fromBody = toRequirements(JSON.parse(text));
    } catch {
      // Not JSON: try the header
    }
    if (fromBody) return fromBody;
  }

  const header = response.headers.get('payment-required');
  if (!header) {
    throw new Error(text.length > 2
      ? '402 body contains no payment options, and there is no payment-required header'
      : '402 response contains no payment options (empty body, no payment-required header)');
  }

  const decoded = decodeBase64(header);
  if (decoded === null) throw new Error('payment-required header is not valid base64');
  let json: unknown;
  try {
    json = JSON.parse(decoded);
  } catch {
    throw new Error('payment-required header is not valid JSON');
  }
  const fromHeader = toRequirements(json);
  if (!fromHeader) throw new Error('payment-required header contains no payment options');
  // Only version 2 uses this header
  return { ...fromHeader, x402Version: Math.max(fromHeader.x402Version ?? 2, 2) };
}

/** The price in the option's own base units: v2 `amount`, else v1 `maxAmountRequired`. */
export function getAmount(option: X402PaymentOption): string {
  return option.amount || option.maxAmountRequired || '';
}

// ---------------------------------------------------------------------------
// Networks
// ---------------------------------------------------------------------------

// CAIP-2 ids (genesis hash prefixes) of the Solana clusters Botwallet pays on, lowercased
const CAIP2_SOLANA_MAINNET = 'solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp';
const CAIP2_SOLANA_DEVNET = 'solana:etwtrabzayq6imfeykouru166vu2xqa1';

/** 'mainnet' or 'devnet' for a network name as x402 writes it; null for any other (testnet included). */
function solanaCluster(network: string): 'mainnet' | 'devnet' | null {
  const net = network.toLowerCase();
  if (net === CAIP2_SOLANA_DEVNET || (net.startsWith('solana') && net.includes('devnet'))) return 'devnet';
  if (net === 'solana' || net === 'solana-mainnet' || net === CAIP2_SOLANA_MAINNET) return 'mainnet';
  return null;
}

/** The x402 version whose payments this package writes. */
const SUPPORTED_VERSION = 1;

/** The Solana cluster of an option ('mainnet-beta' or 'devnet'), or '' for a network Botwallet does not pay on. */
export function optionCluster(option: X402PaymentOption): string {
  switch (solanaCluster(option.network)) {
    case 'mainnet': return 'mainnet-beta';
    case 'devnet': return 'devnet';
    default: return '';
  }
}

/**
 * The network name sent to the Botwallet server for an offer it can pay: which
 * Solana network it is for, so the server refuses one it is not on. An API may
 * write either as a CAIP-2 id, which the server does not take. The CLI's
 * x402NetworkSent.
 */
export function serverNetworkName(option: X402PaymentOption): string {
  return optionCluster(option) === 'devnet' ? 'solana-devnet' : 'solana-mainnet';
}

/** The network name in X-PAYMENT for a cluster, when the API's own name for it isn't known. */
export function networkName(cluster: string): string {
  return cluster === 'devnet' ? 'solana-devnet' : 'solana';
}

/** The account the offer names to pay the network fee, or ''. */
function feePayer(option: X402PaymentOption): string {
  return str(option.extra?.feePayer) ?? '';
}

/**
 * The "exact" scheme, on Solana mainnet or devnet, priced in the USDC that
 * Botwallet pays with there. A price in any other token is in that token's own
 * units, so paying it as USDC would charge the wrong amount.
 */
function isUsdcOnSolana(option: X402PaymentOption): boolean {
  if ((option.scheme ?? '').toLowerCase() !== 'exact') return false;
  const cluster = solanaCluster(option.network);
  return cluster !== null && option.asset === usdcMintFor(cluster);
}

/**
 * The first option Botwallet can pay from a wallet on `cluster`
 * ('mainnet-beta' or 'devnet'; '' when it is not known): USDC on Solana, in x402
 * version 1, without a fee payer of the API's own.
 */
export function findSolanaOption(requirements: X402Requirements, cluster = ''): X402PaymentOption | undefined {
  if ((requirements.x402Version ?? 1) > SUPPORTED_VERSION) return undefined;
  return requirements.accepts.find(option => isUsdcOnSolana(option) && !feePayer(option) &&
    (!cluster || optionCluster(option) === cluster));
}

const clusterName = (cluster: string) => (cluster === 'mainnet-beta' ? 'mainnet' : cluster);

/** For a 402 answer findSolanaOption finds nothing in: what stops Botwallet from paying it. */
export function whyNotPayable(requirements: X402Requirements, cluster = ''): string {
  const nothingPaid = ' Nothing was prepared or paid.';
  for (const option of requirements.accepts) {
    if (!isUsdcOnSolana(option)) continue;
    const offered = optionCluster(option);
    if (cluster && offered !== cluster) {
      return `The API asks for USDC on Solana ${clusterName(offered)}, and this wallet is on Solana ` +
        `${clusterName(cluster)}.${nothingPaid}`;
    }
    if ((requirements.x402Version ?? 1) > SUPPORTED_VERSION) {
      return `The API uses x402 version ${requirements.x402Version}. Botwallet pays x402 version ${SUPPORTED_VERSION}.${nothingPaid}`;
    }
    if (feePayer(option)) {
      return 'The API wants its own account to pay the Solana network fee (extra.feePayer). ' +
        `Botwallet's payments always have Botwallet as the fee payer, so the API would refuse them.${nothingPaid}`;
    }
  }
  return `No option to pay in USDC on Solana. Botwallet pays in USDC on Solana only.${nothingPaid}`;
}

/** The networks the API accepts, without repeats: the first 20, as an offer can list any number. */
export function availableNetworks(requirements: X402Requirements): string[] {
  const seen = new Set<string>();
  const networks: string[] = [];
  for (const option of requirements.accepts) {
    if (networks.length >= 20) break;
    const key = option.network.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    networks.push(cutText(option.network, 100));
  }
  return networks;
}

/**
 * The value of the X-PAYMENT request header for a signed Solana transaction
 * (base64): the x402 version 1 payment payload as JSON, in base64. `network`
 * is the name the API's offer used, which the API compares with the one it
 * asked for. The CLI's BuildXPaymentHeader writes the same.
 */
export function buildXPaymentHeader(signedTx: string, network: string): string {
  return Buffer.from(JSON.stringify({
    x402Version: SUPPORTED_VERSION,
    scheme: 'exact',
    network: network || 'solana',
    payload: { transaction: signedTx },
  }), 'utf8').toString('base64');
}

/** What an API reports about the payment. It is the API's own word, not checked on chain. */
export interface X402PaymentResponse {
  success: boolean;
  /** Solana signature. */
  transaction?: string;
  network?: string;
  payer?: string;
  errorReason?: string;
}

/** The X-PAYMENT-RESPONSE header of an answer (base64 of JSON), or undefined when there is none that can be read. */
export function parsePaymentResponse(headers: Headers): X402PaymentResponse | undefined {
  const decoded = decodeBase64(headers.get('x-payment-response') ?? '');
  if (decoded === null) return undefined;
  try {
    const value = JSON.parse(decoded) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const report = value as Record<string, unknown>;
    return {
      success: report.success === true,
      transaction: str(report.transaction),
      network: str(report.network),
      payer: str(report.payer),
      errorReason: str(report.errorReason),
    };
  } catch {
    return undefined;
  }
}
