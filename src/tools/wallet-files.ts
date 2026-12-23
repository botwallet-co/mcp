// Moving a wallet to another machine (.bwlt export and import) and revealing
// Key 1 for the owner's backup. The file formats are in config/.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod/v3';
import type { ToolDefinition, ToolResult } from '../types.js';
import { KEY_MATERIAL } from '../utils/annotations.js';
import { BotWalletError, type BotWallet } from '../sdk/index.js';
import { formatResult, toolError } from '../utils/tool-result.js';
import { errorMessage, noSeedError, noConfigError } from '../utils/errors.js';
import { base64ToBytes } from '../utils/bytes.js';
import {
  configDir,
  configExists,
  loadSeed,
  saveSeed,
  seedExists,
  seedFilePath,
  removeNewSeed,
  addWallet,
  findSameWallet,
  setWalletApiKey,
  getWallet,
  generateLocalName,
  seedFileValue,
  afterRestartNote,
  checkConfigWritable,
  NewerConfigError,
  WalletNotConfirmedError,
  writeBwlt,
  readBwlt,
  encryptPayload,
  decryptPayload,
  encodeBwltPayload,
  parseBwltPayload,
  BwltPayloadError,
  normalizeMnemonic,
  generateBackupCode,
  writeBackupNonce,
  checkBackupCode,
  type AddWalletResult,
  type BackupCodeCheck,
  type BwltPayload,
  type WalletEntry,
} from '../config/index.js';
import { defineTool } from './define.js';

const walletExport = defineTool({
  name: 'botwallet_wallet_export',
  annotations: KEY_MATERIAL,
  description:
    'Export the current wallet to an encrypted .bwlt file, to move it to another machine ' +
    '(same format as the Botwallet CLI). The file holds this wallet\'s Key 1 and API key, ' +
    'encrypted with a key that the Botwallet server releases on import. ' +
    'Anyone with the file can import the wallet within 24 hours (5 imports at most); after that it can no longer ' +
    'be imported, so it is not a long-term backup. Treat the file like the 12 words. An existing file is never overwritten.',
  inputSchema: z.object({
    output_path: z.string()
      .describe('Where to save the .bwlt file, best as a full path (e.g. "/home/me/my-wallet.bwlt"). ' +
        'A relative path is taken from the folder this MCP server runs in; the result gives the full path. ' +
        '".bwlt" is added if missing. It can\'t be inside ~/.botwallet or on a network share.'),
  }),
  async run(args, ctx) {
    if (!configExists() || !ctx.config.walletName) {
      return noConfigError('export wallet');
    }
    if (!ctx.config.hasSeed) {
      return noSeedError('export wallet', ctx.config.walletName);
    }

    const { output_path } = args;
    const walletName = ctx.config.walletName;

    if (isNetworkPath(output_path)) return networkPathError();
    // Same file rules as the CLI: .bwlt extension, never overwrite a file
    let outPath = path.resolve(output_path);
    if (!outPath.toLowerCase().endsWith('.bwlt')) {
      outPath += '.bwlt';
    }
    // ~/.botwallet holds the wallets' own files (config.json, key shares).
    // An export never belongs there, so a mistaken or injected path can't
    // put files next to them.
    if (isInside(configDir(), outPath)) {
      return toolError('INVALID_PATH', `Can't save the export inside ${configDir()}: that folder holds the wallets' own files.`,
        'Choose a path in another folder, e.g. your home or documents folder.');
    }
    if (fs.existsSync(outPath)) {
      return toolError('FILE_EXISTS', `File already exists: ${outPath}`,
        'Use a different path or delete the existing file first.');
    }

    const mnemonic = loadSeed(walletName);
    const apiKey = ctx.sdk.getApiKey();
    if (!apiKey) {
      return toolError('NO_API_KEY', `Cannot export wallet "${walletName}": its API key is not available.`,
        'A .bwlt file without the API key cannot restore the wallet. Set up the wallet\'s API key first.');
    }

    // The file must restore a working wallet, so take the username and address
    // from the server for the wallet this API key opens, and make sure the
    // local key share is recorded for that same wallet.
    const info = await ctx.sdk.info();
    const entry = getWallet(walletName);
    if (entry?.public_key && entry.public_key !== info.deposit_address) {
      return toolError('WALLET_MISMATCH',
        `The local wallet "${walletName}" (address ${entry.public_key}) is not the wallet ` +
        `this API key opens (address ${info.deposit_address}). Nothing was exported.`,
        'Switch to the right wallet with botwallet_wallet_use, or fix BOTWALLET_API_KEY, then export again.');
    }

    // Get encryption key from server (returned as base64)
    const exportResult = await ctx.sdk.walletExport();
    const key = base64ToBytes(exportResult.encryption_key);

    // Same payload as the CLI, which refuses files without these fields
    const plaintext = encodeBwltPayload({
      wallet_name: entry?.display_name || info.name || info.username,
      username: info.username,
      api_key: apiKey,
      public_key: info.deposit_address,
      seed: mnemonic,
    });

    const { nonce, ciphertext } = encryptPayload(key, plaintext);
    try {
      writeBwlt(outPath, exportResult.export_id, nonce, ciphertext);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        return toolError('FILE_EXISTS', `File already exists: ${outPath}`,
          'Use a different path or delete the existing file first.');
      }
      throw e;
    }

    // Read the file back, as the CLI does, so a bad write shows up now and not at import time
    let verified = false;
    try {
      const check = readBwlt(outPath);
      verified = check.exportId === exportResult.export_id &&
        Buffer.from(check.nonce).equals(Buffer.from(nonce)) &&
        Buffer.from(check.ciphertext).equals(Buffer.from(ciphertext));
    } catch {
      verified = false;
    }
    if (!verified) {
      fs.rmSync(outPath, { force: true });
      return toolError('EXPORT_FAILED', 'The exported file did not read back correctly and has been deleted.',
        'Try again. If it keeps failing, check the disk.');
    }

    return formatResult({
      exported: true,
      path: outPath,
      wallet_name: walletName,
      export_id: exportResult.export_id,
      message: 'Wallet exported. Import it on the other machine with botwallet_wallet_import ' +
        '(or "botwallet wallet import") within 24 hours; it can be imported 5 times at most. ' +
        'The file holds Key 1 and the API key, so keep it private.',
    });
  },
});

/**
 * The API key to use for an imported wallet that was already on this computer.
 * Its owner can have replaced the key since the wallet came here, or since the
 * file was made, so a different key in the file is taken into use only if
 * Botwallet accepts it for this wallet: only the newest works. As the CLI's
 * existingWalletNote.
 */
async function keyOfExistingWallet(
  sdk: BotWallet,
  here: { name: string; wallet: WalletEntry },
  apiKey: string,
): Promise<{ apiKey: string; note?: string; opensAnother?: boolean }> {
  if (here.wallet.api_key === apiKey) return { apiKey };
  let opensAnother = false;
  try {
    const opened = await sdk.withApiKey(apiKey).info();
    if (opened.deposit_address === here.wallet.public_key) {
      await setWalletApiKey(here.name, apiKey);
      return { apiKey, note: 'Its API key was replaced by the newer one in the file.' };
    }
    opensAnother = true;
  } catch {
    // Refused, not checked or not saved: the stored key stays
  }
  if (!here.wallet.api_key) {
    // Botwallet says the file's key opens another wallet: never act on that one under this one's name
    if (opensAnother) return { apiKey: '', opensAnother: true };
    return {
      apiKey,
      note: 'No API key is stored for this wallet, and the one in the file could not be confirmed for it, so it was ' +
        'not saved and is used for this session only. If calls are refused, use botwallet_wallet_set_api_key.',
    };
  }
  return {
    apiKey: here.wallet.api_key,
    note: 'The API key in the file is another one and could not be taken into use, so the stored key was kept. ' +
      'If calls answer API_KEY_REPLACED, use botwallet_wallet_set_api_key.',
  };
}

const walletImport = defineTool({
  name: 'botwallet_wallet_import',
  annotations: KEY_MATERIAL,
  description:
    'Import a wallet from a .bwlt file made by botwallet_wallet_export or the Botwallet CLI. ' +
    'Gets the decryption key from the server, saves the key share and API key locally under a new name ' +
    '(an existing wallet is never replaced, and one already on this computer is not added again), and switches this session to the imported wallet: from then on payments ' +
    'come from it and its deposit address is the one to fund. It becomes the default only if there was none: otherwise `note` says how ' +
    'to keep using it after a restart. Only import a file your human gave you.',
  inputSchema: z.object({
    file_path: z.string()
      .describe('Path to the .bwlt file to import, on this machine (not on a network share)'),
    name: z.string().min(1).max(50).optional()
      .describe('Local name for the wallet (default: the name stored in the file). A number is added if the name is taken.'),
  }),
  async run(args, ctx) {
    const { file_path, name } = args;

    if (isNetworkPath(file_path)) return networkPathError();
    // Read and parse .bwlt file
    const bwlt = readBwlt(file_path);

    // The server counts each import of a file, so stop first if the wallet can't be stored here
    try {
      checkConfigWritable();
    } catch (e) {
      return toolError('CONFIG_ERROR', `The wallet could not be stored: ${errorMessage(e)} Nothing was imported.`,
        e instanceof NewerConfigError
          ? 'Ask your human to update this MCP server (@botwallet/mcp) and restart it, then import the file again.'
          : 'Ask your human to fix ~/.botwallet/config.json, then import the file again.');
    }

    // Get decryption key from server (no auth required — uses export_id, returned as base64)
    let encryptionKey: string;
    try {
      encryptionKey = (await ctx.sdk.walletImportKey({ export_id: bwlt.exportId })).encryption_key;
    } catch (e) {
      if (e instanceof BotWalletError && (e.code === 'NOT_FOUND' || e.code === 'EXPORT_EXPIRED')) {
        return toolError(e.code,
          'This export can no longer be imported: it was revoked, is more than 24 hours old, or was already imported 5 times.',
          'Export the wallet again on the machine that has it.');
      }
      throw e;
    }

    let plaintext: Uint8Array;
    try {
      plaintext = decryptPayload(base64ToBytes(encryptionKey), bwlt.nonce, bwlt.ciphertext);
    } catch {
      return toolError('IMPORT_ERROR', 'The .bwlt file could not be decrypted. It may be corrupted or modified.',
        'Export the wallet again.');
    }

    // Check every field before anything is written to disk
    let payload: BwltPayload;
    try {
      payload = parseBwltPayload(plaintext);
    } catch (e) {
      if (e instanceof BwltPayloadError) {
        return toolError('IMPORT_ERROR', e.message);
      }
      throw e;
    }

    /** Switch this session to the wallet and say so. */
    const finish = (walletName: string, defaultWallet: string, apiKey: string, alreadyHere: boolean, keyNote?: string) => {
      const previous = ctx.config.walletName;
      ctx.sdk.setApiKey(apiKey);
      ctx.config.walletName = walletName;
      ctx.config.hasSeed = true;

      const isDefault = defaultWallet === walletName;
      const notes = [keyNote, afterRestartNote(walletName, defaultWallet)].filter(Boolean);
      return formatResult({
        imported: true,
        already_here: alreadyHere ? true : undefined,
        wallet_name: walletName,
        username: payload.username,
        deposit_address: payload.public_key,
        is_default: isDefault,
        default_wallet: isDefault ? undefined : defaultWallet,
        previous_wallet: previous,
        note: notes.length > 0 ? notes.join(' ') : undefined,
        message: `${alreadyHere ? 'This wallet was already on this computer' : 'Wallet imported'}. ` +
          `This session now uses "${walletName}" (deposit address ${payload.public_key})` +
          `${previous ? ` instead of "${previous}"` : ''}. ` +
          (previous ? 'Tell your human; to go back, call botwallet_wallet_use.' : ''),
      });
    };

    // A wallet that is here with these words keeps its one entry
    const here = findSameWallet(payload.public_key, payload.seed);
    if (here) {
      const key = await keyOfExistingWallet(ctx.sdk, here, payload.api_key);
      if (key.opensAnother) {
        return toolError('WALLET_MISMATCH',
          `The API key in this file opens another wallet than "${here.name}" (address ${payload.public_key}). ` +
          'This session was not switched and nothing was saved.',
          "Ask your human for this wallet's file, or set its API key with botwallet_wallet_set_api_key.");
      }
      return finish(here.name, here.defaultWallet, key.apiKey, true, key.note);
    }

    // Never touch an existing wallet: pick a free local name, as the CLI does
    const displayName = name?.trim() || payload.wallet_name || payload.username;
    const localName = generateLocalName(displayName);

    const seedFile = saveSeed(localName, payload.seed);
    let added: AddWalletResult;
    try {
      added = await addWallet(localName, {
        username: payload.username,
        display_name: displayName,
        api_key: payload.api_key,
        public_key: payload.public_key,
        seed_file: seedFileValue(localName),
        created_at: new Date().toISOString(),
      });
    } catch (e) {
      if (e instanceof WalletNotConfirmedError) {
        return toolError('CONFIG_ERROR', `The import is not certain: ${e.message}. Key 1 of the wallet is kept in ${seedFile}.`,
          'Call botwallet_wallet_list. If the wallet is in the list, use it with botwallet_wallet_use; if not, import the file again.');
      }
      // No entry was saved, and the .bwlt file still has Key 1, so removing the new seed file loses nothing
      removeNewSeed(seedFile);
      throw e;
    }

    // This wallet was on this computer already: its entry stays, with the Key 1 file it has
    const walletName = added.name;
    if (walletName !== localName) {
      let sameWords = true;
      try {
        if (!seedExists(walletName)) saveSeed(walletName, payload.seed);
        else sameWords = normalizeMnemonic(loadSeed(walletName)) === payload.seed;
      } catch (e) {
        return toolError('IMPORT_ERROR',
          `This wallet is already on this computer as "${walletName}", but its Key 1 file there could not be used ` +
          `(${errorMessage(e)}). Nothing was replaced. Key 1 from the import is in ${seedFile}.`,
          `Do not delete that file. Ask your human to look at ${seedFilePath(walletName)}: if it holds no words, the ` +
          'file from the import can take its place.');
      }
      if (!sameWords) {
        return toolError('IMPORT_ERROR',
          `This wallet is already on this computer as "${walletName}", but its Key 1 file there holds other words. ` +
          `Nothing was replaced. Key 1 from the import is in ${seedFile}.`,
          'Do not delete either file. Ask your human which one opens the wallet.');
      }
      removeNewSeed(seedFile);
    }

    return finish(walletName, added.defaultWallet, payload.api_key, walletName !== localName);
  },
});

// Why a backup code was not accepted, and what to do (CLI: ValidateBackupNonce)
const BACKUP_CODE_ERRORS: Record<Exclude<BackupCodeCheck, { ok: true }>['reason'], [string, string]> = {
  none: ['No backup was started, or its code was already used.',
    'Call botwallet_wallet_backup without a code to get a new one.'],
  invalid: ['The pending backup request could not be read.',
    'Call botwallet_wallet_backup without a code to get a new one.'],
  expired: ['The code expired: it is valid for 5 minutes.',
    'Call botwallet_wallet_backup without a code to get a new one, then call it again with that code within 5 minutes.'],
  wrong_code: ['That code does not match the pending backup.',
    'Use the code from your last botwallet_wallet_backup call, or call it without a code to get a new one.'],
};

const walletBackup = defineTool({
  name: 'botwallet_wallet_backup',
  annotations: KEY_MATERIAL,
  description:
    '⚠️ SENSITIVE: Reveals Key 1, the 12 secret words of this wallet\'s local key share, for your human owner\'s backup. ' +
    'Together with the Botwallet server\'s Key 2 it can sign transactions; the owner needs it to withdraw from the ' +
    'Botwallet dashboard and to recover the wallet. ' +
    'Only use when your human owner explicitly asks for their backup key, and send the words only to them, privately. ' +
    'Two steps, as in the CLI: call without `code` to get a one-time code (valid for 5 minutes), ' +
    'then call again with that code to reveal the words.',
  inputSchema: z.object({
    code: z.string().optional()
      .describe('The one-time code from your first botwallet_wallet_backup call. Leave it out to start a backup.'),
  }),
  async run(args, ctx) {
    const code = args.code?.trim();

    // Step 1: a one-time code, so the words are never revealed by a single call
    if (!code) {
      if (!ctx.config.hasSeed || !ctx.config.walletName) {
        return noSeedError('reveal backup phrase', ctx.config.walletName);
      }
      const newCode = generateBackupCode();
      try {
        writeBackupNonce(newCode, ctx.config.walletName);
      } catch (e) {
        return toolError('CONFIG_ERROR', `Could not start the backup: ${errorMessage(e)}`,
          'Check that the ~/.botwallet folder is writable.');
      }
      return formatResult({
        action: 'backup_initiated',
        wallet: ctx.config.walletName,
        warning: 'The next call reveals Key 1, the 12 secret words that are this wallet\'s half of the backup key. ' +
          'Only continue if your human owner asked for their backup key.',
        code: newCode,
        expires_in: '5 minutes',
        next_step: `Call botwallet_wallet_backup again with code "${newCode}" within 5 minutes to reveal the words, if your human owner asked for them.`,
      });
    }

    // Step 2: the code names the wallet whose words are revealed
    const check = checkBackupCode(code);
    if (!check.ok) {
      const [message, howToFix] = BACKUP_CODE_ERRORS[check.reason];
      return toolError('BACKUP_ERROR', message, howToFix);
    }
    const wallet = check.wallet;
    if (!seedExists(wallet)) {
      return noSeedError('reveal backup phrase', wallet);
    }

    const mnemonic = loadSeed(wallet);

    // The owner's Backup page then shows that the words were given out. Only
    // that they were: the words go nowhere but into this result. A server
    // that doesn't know the call, or can't be reached, changes nothing here.
    const apiKey = wallet === ctx.config.walletName ? ctx.sdk.getApiKey() : getWalletOrNone(wallet)?.api_key;
    if (apiKey) ctx.sdk.withApiKey(apiKey).key1Shown().catch(() => undefined);

    return formatResult({
      wallet,
      mnemonic,
      warning: 'This is Key 1 (12 words), this wallet\'s half of the key. ' +
        'Only share it with your human owner, privately, when they ask for it for their backup.',
      note: 'Both this mnemonic AND the server key share (Key 2) are required to sign transactions. ' +
        'The owner needs Key 1 to withdraw from the Botwallet dashboard and to recover the wallet. ' +
        'Key 2 can be retrieved from the Botwallet dashboard.',
    });
  },
});

export const walletFileTools: ToolDefinition[] = [
  walletExport,
  walletImport,
  walletBackup,
];

/** The wallet's entry, or undefined when there is none or config.json can't be read. */
function getWalletOrNone(name: string): ReturnType<typeof getWallet> {
  try {
    return getWallet(name);
  } catch {
    return undefined;
  }
}

/**
 * A path to another computer: \\server\share, also written with slashes or as
 * \\?\UNC\. Windows opens it over the network and signs in to that server
 * with this user's account, so a wallet file is never read from or written to
 * one. Any path that starts with two slashes is one of these forms.
 */
function isNetworkPath(file: string): boolean {
  return /^[\\/]{2}/.test(file.trim()) || /^[\\/]{2}/.test(path.resolve(file));
}

function networkPathError(): ToolResult {
  return toolError('INVALID_PATH', 'Wallet files can\'t be on a network share. Nothing was read or written.',
    'Use a path on this machine, such as a file in your home folder.');
}

/** True when `file` is `dir` itself or anywhere below it (case-insensitive on Windows). */
function isInside(dir: string, file: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  if (rel === '') return true;
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}
