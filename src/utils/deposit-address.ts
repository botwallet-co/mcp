// The address money is sent to. It was computed here when the wallet was
// created and is in config.json; an address the server names is only shown
// when it is the same one, as the CLI does.

import { localWalletAddress } from '../transfers/wallet-address.js';
import type { ConfigContext } from '../types.js';

/** Why the server's deposit address must not be used, or undefined when it is this wallet's own (or none is on file). */
export function depositAddressWarning(named: unknown, own: string | undefined): string | undefined {
  if (!own || typeof named !== 'string' || !named || named === own) return undefined;
  return `The API says the deposit address is ${named}, but this wallet's own address, stored here when it was created, ` +
    `is ${own}. Do not send money to the first one. Tell your human, and check that BOTWALLET_API_URL and base_url in ` +
    'config.json are not set to another server.';
}

/** This wallet's own address from config.json, if it is recorded. Throws when config.json can't be read. */
export function ownAddress(config: ConfigContext): string | undefined {
  return config.walletName ? localWalletAddress(config.walletName) : undefined;
}

/**
 * A server answer with its `deposit_address` checked. When it isn't this
 * wallet's, the own address is shown with a warning, and everything that leads
 * to the other one is left out.
 */
export function withOwnDepositAddress<T extends object>(answer: T, config: ConfigContext): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...(answer as Record<string, unknown>) };
  let own: string | undefined;
  try {
    own = ownAddress(config);
  } catch (e) {
    fields.deposit_address_note = `The deposit address could not be compared with config.json (${(e as Error).message}).`;
    return fields;
  }
  const warning = depositAddressWarning(fields.deposit_address, own);
  if (!warning) return fields;
  delete fields.funding_url;
  delete fields.token_account;
  return { deposit_address_warning: warning, ...fields, deposit_address: own };
}
