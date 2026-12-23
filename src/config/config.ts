// Local wallet configuration management.
//
// Reads/writes ~/.botwallet/config.json — shared format with the CLI.
//
// Config layout:
//   ~/.botwallet/
//     config.json          # Wallet registry (version, wallets, default)
//     seeds/
//       <name>.seed        # 12-word mnemonic (FROST S1 key share)
//     agreed/
//       <id>.json          # What the agent agreed to send (agreed.ts)
//
// The CLI (packages/cli-go/config) is the reference for this format. Every
// change loads the file, changes it and replaces it whole while holding the
// lock both programs use (lock.ts), and keeps the fields it doesn't know. A
// file with a higher format version is read but never written (checkWritable).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { configDir, configPath, seedsDir } from './paths.js';
import { ensurePrivateDir, pause, writeFileAtomic } from './files.js';
import { withConfigLock } from './lock.js';
import { loadSeed } from './seeds.js';

export { configDir, configPath, seedsDir } from './paths.js';

export interface WalletEntry {
  username: string;
  display_name?: string;
  api_key: string;
  public_key: string;
  seed_file: string;
  created_at: string;
}

export interface BotWalletLocalConfig {
  version: number;
  default_wallet?: string;
  wallets: Record<string, WalletEntry>;
  base_url?: string;
}

const CONFIG_VERSION = 2;

/**
 * The seed_file value stored in a wallet entry. The CLI reads it relative to
 * ~/.botwallet when signing, so it must include the seeds/ folder and use
 * forward slashes, exactly as the CLI writes it.
 */
export function seedFileValue(name: string): string {
  return `seeds/${name}.seed`;
}

export function configExists(): boolean {
  return fs.existsSync(configPath());
}

export function loadConfig(): BotWalletLocalConfig {
  const file = configPath();
  const raw = fs.readFileSync(file, 'utf-8');
  let config: BotWalletLocalConfig;
  try {
    config = JSON.parse(raw) as BotWalletLocalConfig;
  } catch {
    // The parser's message can quote the text around the error, which may be
    // part of an API key, so it stays out of what the agent sees
    throw new Error(
      `${file} is not valid JSON. ` +
      'Fix the file or restore it from a backup. Do not delete it: it lists your wallets and where their Key 1 files are.',
    );
  }
  if (!config.wallets) config.wallets = {};
  if (!config.version) config.version = CONFIG_VERSION;
  return config;
}

/**
 * config.json has a format version this MCP server does not know. Saving it
 * could lose what the newer format holds.
 */
export class NewerConfigError extends Error {
  constructor(version: number) {
    super(`config.json was written by a newer version of Botwallet (format ${version}, this MCP server knows up to ` +
      `${CONFIG_VERSION}), so it was not changed. Update the MCP server (@botwallet/mcp) and restart it.`);
    this.name = 'NewerConfigError';
  }
}

/** Throws if this MCP server must not save `config`. */
function checkWritable(config: BotWalletLocalConfig): void {
  if (config.version > CONFIG_VERSION) throw new NewerConfigError(config.version);
}

/**
 * Throws if a new wallet could not be stored in config.json, because the file
 * can't be read or has a newer format. As PrepareNewWallet in the CLI: call it
 * before anything is created or used up on the server.
 */
export function checkConfigWritable(): void {
  if (configExists()) checkWritable(loadConfigWithRetry());
}

/** Replace config.json. Call it only inside withConfigLock, with a config loaded there. */
export function saveConfig(config: BotWalletLocalConfig): void {
  checkWritable(config);
  ensurePrivateDir(configDir());
  writeFileAtomic(configPath(), JSON.stringify(config, null, 2) + '\n');
}

export function getWallet(name: string): WalletEntry | undefined {
  const { wallets } = loadConfig();
  return Object.hasOwn(wallets, name) ? wallets[name] : undefined;
}

export function listWallets(): { name: string; wallet: WalletEntry; isDefault: boolean }[] {
  const config = loadConfig();
  return Object.entries(config.wallets).map(([name, wallet]) => ({
    name,
    wallet,
    isDefault: name === config.default_wallet,
  }));
}

export interface AddWalletResult {
  /** The wallet's name in config.json: another than asked for when the wallet was already there. */
  name: string;
  /** The default wallet now: the new one only if there was none. */
  defaultWallet: string;
  totalWallets: number;
}

/** The wallet was written to config.json, but it isn't certain that it is there now. Its Key 1 file must stay. */
export class WalletNotConfirmedError extends Error {
  constructor(reason: string) {
    super(`the new wallet may be missing in config.json: ${reason}`);
    this.name = 'WalletNotConfirmedError';
  }
}

/**
 * Add a new wallet entry to config.json.
 *
 * Refuses a name that is already in the config, so an existing wallet's API
 * key can never be replaced (same rule as AddWalletWithInfo in the CLI). An
 * unreadable config.json is an error, not a reason to start a new one.
 *
 * A default wallet that exists stays the default: other agents on this
 * computer may use it without naming it, and would otherwise pay from the new
 * wallet from now on. A wallet that already has an entry with this API key and
 * address is not added again.
 */
export async function addWallet(
  name: string,
  entry: WalletEntry,
): Promise<AddWalletResult> {
  // An older MCP version writes config.json without the lock, so it can undo
  // this change. Look again, as the CLI does (RegisterWallet in config/newwallet.go).
  for (let attempt = 0; attempt < 3; attempt++) {
    let added: AddWalletResult;
    try {
      added = await withConfigLock(() => addWalletLocked(name, entry));
    } catch (e) {
      if (attempt === 0) throw e; // nothing was saved
      throw new WalletNotConfirmedError((e as Error).message);
    }
    // A read that fails confirms nothing; the next round finds the entry if it is there
    if (readBackApiKey(added.name) === entry.api_key) return added;
  }
  throw new WalletNotConfirmedError('it could not be read back from config.json, or another program keeps replacing the file');
}

/**
 * loadConfig, tried again for a moment: on Windows, reading config.json can
 * fail while another process replaces it.
 */
function loadConfigWithRetry(): BotWalletLocalConfig {
  for (let attempt = 0; ; attempt++) {
    try {
      return loadConfig();
    } catch (e) {
      if (attempt >= 5) throw e;
    }
    pause(20);
  }
}

function readBackApiKey(name: string): string | undefined {
  try {
    const { wallets } = loadConfigWithRetry();
    return Object.hasOwn(wallets, name) ? wallets[name].api_key : undefined;
  } catch {
    return undefined;
  }
}

function addWalletLocked(name: string, entry: WalletEntry): AddWalletResult {
  const config: BotWalletLocalConfig = configExists()
    ? loadConfigWithRetry()
    : { version: CONFIG_VERSION, wallets: {} };

  const result = (added: string): AddWalletResult => ({
    name: added,
    defaultWallet: config.default_wallet ?? '',
    totalWallets: Object.keys(config.wallets).length,
  });
  const existing = Object.keys(config.wallets).find(key =>
    config.wallets[key]?.api_key === entry.api_key && config.wallets[key]?.public_key === entry.public_key);
  if (existing !== undefined) return result(existing);

  if (Object.hasOwn(config.wallets, name)) {
    throw new Error(`Wallet '${name}' already exists locally`);
  }
  config.wallets[name] = entry;
  repairSeedFilePaths(config);

  if (!config.default_wallet || !Object.hasOwn(config.wallets, config.default_wallet)) {
    config.default_wallet = name;
  }

  saveConfig(config);
  return result(name);
}

export async function setDefaultWallet(name: string): Promise<void> {
  await withConfigLock(() => {
    const config = loadConfig();
    if (!Object.hasOwn(config.wallets, name)) {
      throw new Error(`Wallet '${name}' not found in config`);
    }
    config.default_wallet = name;
    repairSeedFilePaths(config);
    saveConfig(config);
  });
}

/**
 * The wallet in config.json for `address` whose Key 1 file holds `words`, with
 * its entry. With several, the default wallet, or else the first by name. Port
 * of findSameWallet in packages/cli-go/config: an entry whose Key 1 file is
 * missing or holds other words can't sign for the wallet, so it does not count.
 */
export function findSameWallet(address: string, words: string): { name: string; wallet: WalletEntry; defaultWallet: string } | undefined {
  if (!address || !configExists()) return undefined;
  const { wallets, default_wallet: defaultWallet = '' } = loadConfigWithRetry();
  const wanted = words.trim().split(/\s+/).join(' ');
  const matches = Object.keys(wallets).sort().filter(name => {
    if (wallets[name]?.public_key !== address) return false;
    try {
      return loadSeed(name).split(/\s+/).join(' ') === wanted;
    } catch {
      return false;
    }
  });
  const name = matches.includes(defaultWallet) ? defaultWallet : matches[0];
  return name === undefined ? undefined : { name, wallet: wallets[name], defaultWallet };
}

/** Store a new API key for a wallet that is already in config.json. */
export async function setWalletApiKey(name: string, apiKey: string): Promise<void> {
  await withConfigLock(() => {
    const config = loadConfig();
    if (!Object.hasOwn(config.wallets, name)) {
      throw new Error(`Wallet '${name}' not found in config`);
    }
    config.wallets[name].api_key = apiKey;
    repairSeedFilePaths(config);
    saveConfig(config);
  });
}

/**
 * Older MCP versions wrote seed_file as "<name>.seed" while saving the file
 * in seeds/. The CLI resolves seed_file relative to ~/.botwallet, so it could
 * not sign for those wallets. Point such entries at seeds/ when the file is
 * there. Called only where the config is being saved anyway.
 */
function repairSeedFilePaths(config: BotWalletLocalConfig): void {
  for (const entry of Object.values(config.wallets)) {
    const file = entry?.seed_file;
    if (typeof file !== 'string' || !file.endsWith('.seed') || /[\\/]/.test(file)) continue;
    if (fs.existsSync(path.join(configDir(), file))) continue;
    try {
      if (fs.statSync(path.join(seedsDir(), file)).isFile()) {
        entry.seed_file = `seeds/${file}`;
      }
    } catch {
      // Not in seeds/ either: leave the entry as it is
    }
  }
}

/**
 * Make a wallet name safe to use as a file name. Port of sanitizeFilename in
 * packages/cli-go/config: lowercase, spaces become hyphens, only
 * a-z, 0-9 and '-' are kept, repeated hyphens collapse, never empty.
 */
export function sanitizeWalletName(name: string): string {
  let cleaned = name.trim().toLowerCase().replace(/ /g, '-').replace(/[^a-z0-9-]/g, '');
  while (cleaned.includes('--')) cleaned = cleaned.replace(/--/g, '-');
  cleaned = cleaned.replace(/^-+|-+$/g, '');
  return cleaned || 'wallet';
}

/**
 * Choose a local name for a new wallet. Port of freeLocalName in packages/cli-go/config:
 * the sanitized name, or name-2, name-3, ... when it is taken. A name is also
 * taken when its seed file exists without a config entry, so a stray key
 * share is never overwritten.
 */
export function generateLocalName(displayName: string): string {
  const base = sanitizeWalletName(displayName);
  let wallets: Record<string, WalletEntry> = {};
  try {
    if (configExists()) wallets = loadConfig().wallets;
  } catch {
    // Unreadable config: addWallet reports it
  }
  const taken = (name: string) =>
    Object.hasOwn(wallets, name) || fs.existsSync(path.join(seedsDir(), `${name}.seed`));

  if (!taken(base)) return base;
  for (let i = 2; i <= 100; i++) {
    const candidate = `${base}-${i}`;
    if (!taken(candidate)) return candidate;
  }
  return `${base}-${Math.floor(Date.now() / 1000)}`;
}

export interface ResolvedWallet {
  /** Local wallet whose key share signs. Undefined when there is none to use. */
  name?: string;
  /** API key to authenticate with. */
  apiKey?: string;
  /** Configuration problems to report on stderr. */
  warnings: string[];
}

/**
 * Pick the API key and the local key share together, so they always belong
 * to the same wallet. Signing one wallet's payment with another wallet's key
 * share fails only after the payment was confirmed.
 *
 *   1. BOTWALLET_API_KEY (or BW_API_KEY): the key decides. The key share is
 *      the one of the wallet entry that holds this key. If no entry holds it,
 *      signing stays off, except for a selected entry with no API key stored
 *      (left by older MCP imports), which the key is taken to belong to.
 *   2. BOTWALLET_WALLET: that wallet. Throws when it is not in config.json,
 *      as the CLI does for --wallet.
 *   3. The default wallet in config.json.
 */
export function resolveWallet(env: NodeJS.ProcessEnv = process.env): ResolvedWallet {
  const envKey = env.BOTWALLET_API_KEY || env.BW_API_KEY || undefined;
  const requested = env.BOTWALLET_WALLET || undefined;
  const config = configExists() ? loadConfig() : undefined;
  const wallets = config?.wallets ?? {};
  const has = (name: string | undefined): name is string => !!name && Object.hasOwn(wallets, name);

  if (requested && !has(requested) && !envKey) {
    const names = Object.keys(wallets);
    throw new Error(
      `BOTWALLET_WALLET is set to "${requested}", but no wallet with that name is in ${configPath()}. ` +
      (names.length > 0 ? `Available wallets: ${names.join(', ')}. ` : 'No wallets are set up yet. ') +
      'Fix or remove BOTWALLET_WALLET in your MCP client settings.'
    );
  }

  const defaultName = config?.default_wallet;
  const selected = has(requested) ? requested : has(defaultName) ? defaultName : undefined;

  if (!envKey) {
    const apiKey = selected ? wallets[selected]?.api_key || undefined : undefined;
    return { name: selected, apiKey, warnings: [] };
  }

  const warnings: string[] = [];
  if (requested && !has(requested)) {
    // Env-only setup: the user paired the key with a seed file by name
    if (!/[\\/]/.test(requested) && fs.existsSync(path.join(seedsDir(), `${requested}.seed`))) {
      return { name: requested, apiKey: envKey, warnings };
    }
    warnings.push(
      `BOTWALLET_WALLET is set to "${requested}", which is not in ${configPath()}. ` +
      'BOTWALLET_API_KEY decides the wallet.'
    );
  }

  const owner = selected && wallets[selected]?.api_key === envKey
    ? selected
    : Object.keys(wallets).find(name => wallets[name]?.api_key === envKey);
  if (owner) {
    if (has(requested) && owner !== requested) {
      warnings.push(
        `BOTWALLET_WALLET is set to "${requested}", but BOTWALLET_API_KEY belongs to "${owner}". Using "${owner}".`
      );
    }
    return { name: owner, apiKey: envKey, warnings };
  }

  if (selected && !wallets[selected]?.api_key) {
    return { name: selected, apiKey: envKey, warnings };
  }

  if (Object.keys(wallets).length > 0) {
    warnings.push(
      `BOTWALLET_API_KEY does not belong to any wallet in ${configPath()}, so payments, withdrawals and ` +
      'paid API calls are turned off: they need that wallet\'s Key 1. ' +
      'Remove BOTWALLET_API_KEY to use the wallets in config.json.'
    );
  }
  return { name: undefined, apiKey: envKey, warnings };
}

/**
 * The API base URL, looked up in the CLI's order (GetBaseURL in
 * packages/cli-go/config): BOTWALLET_API_URL, then base_url in
 * config.json. BOTWALLET_BASE_URL, which older MCP versions documented, is
 * still read, right after BOTWALLET_API_URL. Undefined means the SDK default
 * (https://api.botwallet.co/v1).
 */
export function resolveBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = configuredBaseUrl(env);
  checkBaseUrl(url);
  return url;
}

/**
 * Throws unless `url` is one the API key may be sent to: https, or http on
 * this machine for development. As CheckBaseURL in packages/cli-go/api.
 */
function checkBaseUrl(url: string | undefined): void {
  if (!url) return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('The Botwallet API URL (BOTWALLET_API_URL, or base_url in config.json) is not a valid URL.');
  }
  if (parsed.protocol === 'https:') return;
  const local = parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127\./.test(parsed.hostname);
  if (parsed.protocol === 'http:' && local) return;
  throw new Error(`The Botwallet API URL must start with https:// (got ${parsed.protocol}//${parsed.host}), so the API key ` +
    'does not travel unencrypted. Fix BOTWALLET_API_URL, or base_url in config.json.');
}

function configuredBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = env.BOTWALLET_API_URL || env.BOTWALLET_BASE_URL;
  if (fromEnv) return fromEnv;
  try {
    if (configExists()) return loadConfig().base_url || undefined;
  } catch {
    // An optional field: resolveWallet reports an unreadable config.json
  }
  return undefined;
}

/**
 * A note for results that change the wallet in use: when these environment
 * variables are set, they pick the wallet after a restart, not the default wallet.
 */
export function envOverrideNote(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const vars: string[] = [];
  if (env.BOTWALLET_API_KEY) vars.push('BOTWALLET_API_KEY');
  else if (env.BW_API_KEY) vars.push('BW_API_KEY');
  if (env.BOTWALLET_WALLET) vars.push('BOTWALLET_WALLET');
  if (vars.length === 0) return undefined;

  return `${vars.join(' and ')} ${vars.length > 1 ? 'are' : 'is'} set for this MCP server, so after a restart ` +
    'that setting decides which wallet is used, not the default wallet. ' +
    'Change it in your MCP client settings to keep using this wallet.';
}

/**
 * For register and import results: which wallet this server uses after a
 * restart, when that is not `name`. Undefined when it is.
 */
export function afterRestartNote(name: string, defaultWallet: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = envOverrideNote(env);
  if (override || name === defaultWallet) return override;
  return `This session uses "${name}" now. The default wallet is still "${defaultWallet}", so after a restart this MCP server ` +
    `uses that one again, unless BOTWALLET_WALLET is set to "${name}" in its settings. botwallet_wallet_use with "${name}" ` +
    'makes it the default for every agent on this computer.';
}
