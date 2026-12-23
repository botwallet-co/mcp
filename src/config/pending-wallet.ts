// A wallet the server created but config.json could not take. Its API key is
// shown only once, so it goes to a file of its own, in the CLI's format
// (PendingWallet in packages/cli-go/config/newwallet.go).

import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { sanitizeWalletName, type WalletEntry } from './config.js';
import { ensurePrivateDir, writeNewFile } from './files.js';
import { configDir } from './paths.js';

/** Writes <config dir>/pending-<username>-<random>.json, readable only by this user, and returns its path. */
export function savePendingWallet(
  localName: string,
  entry: WalletEntry,
  claim: { claim_url?: string; claim_code?: string } = {},
): string {
  ensurePrivateDir(configDir());
  const file = path.join(configDir(),
    `pending-${sanitizeWalletName(entry.username)}-${randomBytes(6).toString('hex')}.json`);
  writeNewFile(file, JSON.stringify({
    note: 'This wallet was created but could not be added to config.json. ' +
      'Copy config_entry into the "wallets" object of config.json under the key local_name, then delete this file.',
    local_name: localName,
    claim_url: claim.claim_url,
    claim_code: claim.claim_code,
    config_entry: entry,
  }, null, 2) + '\n');
  return file;
}
