// x402 paid APIs: probing a URL, reading its 402 answer, the request that
// carries the signed payment, what the API answered, and the catalog. Used by
// tools/x402.ts.

export { X402RequestError } from './addresses.js';

export {
  encodeUrl,
  probeUrl,
  checkAnsweringHost,
  requireHttps,
  checkPaidRequest,
  fetchWithPayment,
  paidTimeoutMs,
} from './client.js';

export {
  parse402Response,
  findSolanaOption,
  whyNotPayable,
  optionCluster,
  availableNetworks,
  getAmount,
  networkName,
  serverNetworkName,
  buildXPaymentHeader,
  parsePaymentResponse,
  type X402PaymentOption,
  type X402Requirements,
} from './parser.js';

export { prepareX402, x402ProbeKey } from './prepare.js';

export { readAnswer } from './answer.js';

export { rememberProbe, probeOf, forgetProbe, type Probe } from './probes.js';

export { searchCatalog } from './catalog.js';
