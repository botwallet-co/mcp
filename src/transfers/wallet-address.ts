import { configExists, getWallet } from '../config/index.js';

/**
 * The wallet address Key 1 belongs to, from config.json, when it is recorded
 * there. Without config.json (env-only setups) or for an entry stored without
 * one (older imports) the message is checked against the group key instead.
 * Throws when config.json is there but can't be read, as the CLI refuses to
 * use Key 1 then: signing must not lose the check that config.json allows.
 */
export function localWalletAddress(walletName: string): string | undefined {
  if (!configExists()) return undefined;
  return getWallet(walletName)?.public_key || undefined;
}
