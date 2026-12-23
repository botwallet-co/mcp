import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

// Mock os.homedir() to use temp directory
const testHome = path.join(os.tmpdir(), `bw-test-${Date.now()}`);
vi.mock('node:os', async () => (await import('../../helpers/temp-home.js')).osWithHome(() => testHome));

import {
  configDir,
  configExists,
  loadConfig,
  saveConfig,
  addWallet,
  getWallet,
  listWallets,
  setDefaultWallet,
  setWalletApiKey,
  checkConfigWritable,
  NewerConfigError,
  seedFileValue,
  sanitizeWalletName,
  generateLocalName,
  resolveWallet,
  resolveBaseUrl,
  afterRestartNote,
  type BotWalletLocalConfig,
  type WalletEntry,
} from '../../../src/config/config.js';
import {
  saveSeed,
  loadSeed,
  seedExists,
  seedFilePath,
  savePendingSeed,
} from '../../../src/config/seeds.js';
import { OTHER_MNEMONIC, TEST_MNEMONIC } from '../../helpers/harness.js';

const seedsPath = () => path.join(testHome, '.botwallet', 'seeds');

function entry(fields: Partial<WalletEntry> = {}): WalletEntry {
  return { username: 'x', api_key: 'x', public_key: 'x', seed_file: 'x', created_at: 'x', ...fields };
}

beforeEach(async () => {
  fs.mkdirSync(seedsPath(), { recursive: true });
});

afterEach(() => {
  fs.rmSync(path.join(testHome, '.botwallet'), { recursive: true, force: true });
});

describe('config', () => {
  it('configDir points to test home', () => {
    expect(configDir()).toBe(path.join(testHome, '.botwallet'));
  });

  it('configExists returns false when no config', () => {
    expect(configExists()).toBe(false);
  });

  it('saveConfig and loadConfig round-trip', () => {
    const config: BotWalletLocalConfig = {
      version: 2,
      wallets: {},
    };
    saveConfig(config);
    expect(configExists()).toBe(true);

    const loaded = loadConfig();
    expect(loaded.version).toBe(2);
    expect(loaded.wallets).toEqual({});
  });

  it('loadConfig names the file and the fix when config.json is not valid JSON', () => {
    fs.mkdirSync(configDir(), { recursive: true });
    const file = path.join(configDir(), 'config.json');
    fs.writeFileSync(file, '{"version": 2, "wallets": {');

    expect(() => loadConfig()).toThrow(`${file} is not valid JSON`);
    expect(() => loadConfig()).toThrow('Do not delete it');
    // The broken file is left as it was
    expect(fs.readFileSync(file, 'utf-8')).toBe('{"version": 2, "wallets": {');
  });

  it('loadConfig does not quote the broken text, which may be part of an API key', () => {
    fs.mkdirSync(configDir(), { recursive: true });
    fs.writeFileSync(path.join(configDir(), 'config.json'), '{"wallets": {"a": {"api_key": bw_bot_fixture-not-a-real-key}}}');

    expect(() => loadConfig()).toThrow('is not valid JSON');
    try {
      loadConfig();
    } catch (e) {
      expect((e as Error).message).not.toContain('bw_bot');
    }
  });

  it('addWallet creates config and sets default', async () => {
    await addWallet('test-bot', {
      username: 'clever-byte-1234',
      api_key: 'bw_bot_test',
      public_key: 'deadbeef',
      seed_file: 'seeds/test-bot.seed',
      created_at: '2025-01-01T00:00:00Z',
    });

    const config = loadConfig();
    expect(config.default_wallet).toBe('test-bot');
    expect(config.wallets['test-bot'].username).toBe('clever-byte-1234');
  });

  it('getWallet returns wallet entry', async () => {
    await addWallet('test-bot', {
      username: 'clever-byte-1234',
      api_key: 'bw_bot_test',
      public_key: 'deadbeef',
      seed_file: 'seeds/test-bot.seed',
      created_at: '2025-01-01T00:00:00Z',
    });

    const wallet = getWallet('test-bot');
    expect(wallet).toBeDefined();
    expect(wallet!.api_key).toBe('bw_bot_test');
  });

  it('getWallet returns undefined for missing', async () => {
    await addWallet('test-bot', entry());
    expect(getWallet('nonexistent')).toBeUndefined();
  });

  it('the first wallet added becomes the default', async () => {
    await addWallet('bot-a', entry({ username: 'a', api_key: 'key-a' }));
    await addWallet('bot-b', entry({ username: 'b', api_key: 'key-b' }));

    expect(loadConfig().default_wallet).toBe('bot-a');
  });

  it('setDefaultWallet switches default', async () => {
    await addWallet('bot-a', entry({ username: 'a', api_key: 'key-a' }));
    await addWallet('bot-b', entry({ username: 'b', api_key: 'key-b' }));

    await setDefaultWallet('bot-b');
    expect(loadConfig().default_wallet).toBe('bot-b');
  });

  it('setDefaultWallet rejects missing wallet', async () => {
    await addWallet('bot-a', entry({ username: 'a', api_key: 'key-a' }));

    await expect(setDefaultWallet('nonexistent')).rejects.toThrow('not found');
  });

  it('listWallets returns all wallets', async () => {
    await addWallet('bot-a', entry({ username: 'a', api_key: 'key-a' }));
    await addWallet('bot-b', entry({ username: 'b', api_key: 'key-b' }));

    const wallets = listWallets();
    expect(wallets).toHaveLength(2);
    expect(wallets.find(w => w.isDefault)).toBeDefined();
  });

  it('seedFileValue matches the CLI format (relative to ~/.botwallet)', () => {
    expect(seedFileValue('research-bot')).toBe('seeds/research-bot.seed');
    // Resolving it the CLI's way lands on the file saveSeed writes
    expect(path.join(configDir(), seedFileValue('research-bot'))).toBe(seedFilePath('research-bot'));
  });
});

describe('addWallet never replaces a wallet', () => {
  it('refuses an existing name and keeps its API key', async () => {
    await addWallet('trader', entry({ api_key: 'key-original' }));

    await expect(addWallet('trader', entry({ api_key: 'key-new' }))).rejects.toThrow('already exists');
    expect(getWallet('trader')!.api_key).toBe('key-original');
  });

  it('does not mistake built-in object keys for existing wallets', async () => {
    const result = await addWallet('constructor', entry({ api_key: 'key-c' }));
    expect(result.totalWallets).toBe(1);
    expect(getWallet('constructor')!.api_key).toBe('key-c');
  });

  it('does not start a new config over an unreadable one', async () => {
    fs.writeFileSync(path.join(configDir(), 'config.json'), '{ not json');

    await expect(addWallet('bot-a', entry())).rejects.toThrow();
    expect(fs.readFileSync(path.join(configDir(), 'config.json'), 'utf-8')).toBe('{ not json');
  });

  it('keeps the default other agents use, unless there is none or it names no wallet', async () => {
    expect(await addWallet('bot-a', entry({ api_key: 'a' }))).toEqual({ name: 'bot-a', defaultWallet: 'bot-a', totalWallets: 1 });
    expect(await addWallet('bot-b', entry({ api_key: 'b' }))).toEqual({ name: 'bot-b', defaultWallet: 'bot-a', totalWallets: 2 });
    expect(loadConfig().default_wallet).toBe('bot-a');

    saveConfig({ ...loadConfig(), default_wallet: 'gone' });
    expect((await addWallet('bot-c', entry({ api_key: 'c' }))).defaultWallet).toBe('bot-c');
  });

  it('gives the entry it has for a wallet that is already there', async () => {
    await addWallet('bot-a', entry({ api_key: 'a' }));
    expect(await addWallet('bot-b', entry({ api_key: 'a' }))).toEqual({ name: 'bot-a', defaultWallet: 'bot-a', totalWallets: 1 });
    expect(Object.keys(loadConfig().wallets)).toEqual(['bot-a']);
    // The same key with another address, or the other way round, is another wallet
    await addWallet('bot-c', entry({ api_key: 'a', public_key: 'y' }));
    expect(Object.keys(loadConfig().wallets)).toEqual(['bot-a', 'bot-c']);
  });

  it('says how to keep a wallet that is not the default after a restart', () => {
    expect(afterRestartNote('a', 'a', {})).toBeUndefined();
    expect(afterRestartNote('b', 'a', {})).toMatch(/default wallet is still "a".*BOTWALLET_WALLET is set to "b".*every agent/s);
    expect(afterRestartNote('b', 'a', { BOTWALLET_WALLET: 'a' })).toMatch(/^BOTWALLET_WALLET is set/);
  });
});

describe('a config.json of a newer format', () => {
  it('is read but never written', async () => {
    const file = path.join(configDir(), 'config.json');
    const text = JSON.stringify({ version: 3, default_wallet: 'a', wallets: { a: entry({ api_key: 'key-a' }) }, extra: { b: 1 } });
    fs.writeFileSync(file, text);

    expect(getWallet('a')!.api_key).toBe('key-a');
    await expect(addWallet('b', entry({ api_key: 'key-b' }))).rejects.toThrow(NewerConfigError);
    await expect(setDefaultWallet('a')).rejects.toThrow('format 3, this MCP server knows up to 2');
    await expect(setWalletApiKey('a', 'key-new')).rejects.toThrow('Update the MCP server');
    expect(() => checkConfigWritable()).toThrow(NewerConfigError);
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
  });
});

describe('legacy seed_file repair', () => {
  it('points old "<name>.seed" entries at seeds/ when the file is there', async () => {
    saveSeed('old-bot', TEST_MNEMONIC);
    saveConfig({
      version: 2,
      default_wallet: 'old-bot',
      wallets: { 'old-bot': entry({ seed_file: 'old-bot.seed' }) },
    });

    await addWallet('new-bot', entry({ api_key: 'new', seed_file: 'seeds/new-bot.seed' }));

    expect(getWallet('old-bot')!.seed_file).toBe('seeds/old-bot.seed');
  });

  it('leaves entries alone when the file is not in seeds/', async () => {
    saveConfig({
      version: 2,
      default_wallet: 'gone',
      wallets: { gone: entry({ seed_file: 'gone.seed' }) },
    });

    await setDefaultWallet('gone');

    expect(getWallet('gone')!.seed_file).toBe('gone.seed');
  });
});

describe('local names (port of the CLI rules)', () => {
  it('sanitizeWalletName matches sanitizeFilename in cli-go', () => {
    expect(sanitizeWalletName('My Research Wallet')).toBe('my-research-wallet');
    expect(sanitizeWalletName('  --Weird__Name!! ')).toBe('weirdname');
    expect(sanitizeWalletName('a  -  b')).toBe('a-b');
    expect(sanitizeWalletName('../escaped')).toBe('escaped');
    expect(sanitizeWalletName('..\\..\\evil')).toBe('evil');
    expect(sanitizeWalletName('')).toBe('wallet');
    expect(sanitizeWalletName('!!!')).toBe('wallet');
    expect(sanitizeWalletName('research-bot')).toBe('research-bot');
  });

  it('generateLocalName adds a number when the name is taken', async () => {
    expect(generateLocalName('Research Bot')).toBe('research-bot');

    await addWallet('research-bot', entry());
    expect(generateLocalName('Research Bot')).toBe('research-bot-2');

    await addWallet('research-bot-2', entry({ api_key: 'other' }));
    expect(generateLocalName('research-bot')).toBe('research-bot-3');
  });

  it('generateLocalName skips names whose seed file exists without a config entry', () => {
    saveSeed('stray', TEST_MNEMONIC);
    expect(generateLocalName('stray')).toBe('stray-2');
  });
});

describe('resolveWallet (API key and key share always belong together)', () => {
  beforeEach(async () => {
    await addWallet('bot-a', entry({ api_key: 'key-a' }));
    await addWallet('bot-b', entry({ api_key: 'key-b' }));
  });

  it('uses the default wallet without env vars', () => {
    expect(resolveWallet({})).toEqual({ name: 'bot-a', apiKey: 'key-a', warnings: [] });
  });

  it('uses BOTWALLET_WALLET when set', () => {
    expect(resolveWallet({ BOTWALLET_WALLET: 'bot-b' })).toEqual({ name: 'bot-b', apiKey: 'key-b', warnings: [] });
  });

  it('fails when BOTWALLET_WALLET names a missing wallet, listing the available ones', () => {
    expect(() => resolveWallet({ BOTWALLET_WALLET: 'bot-z' })).toThrow(/bot-z.*Available wallets: bot-a, bot-b/);
  });

  it('picks the key share of the wallet that holds BOTWALLET_API_KEY, not the default', () => {
    expect(resolveWallet({ BOTWALLET_API_KEY: 'key-b' })).toEqual({ name: 'bot-b', apiKey: 'key-b', warnings: [] });
  });

  it('accepts BW_API_KEY like the CLI does', () => {
    expect(resolveWallet({ BW_API_KEY: 'key-b' }).name).toBe('bot-b');
  });

  it('warns when BOTWALLET_WALLET and BOTWALLET_API_KEY disagree, and follows the key', () => {
    const resolved = resolveWallet({ BOTWALLET_API_KEY: 'key-b', BOTWALLET_WALLET: 'bot-a' });
    expect(resolved.name).toBe('bot-b');
    expect(resolved.warnings[0]).toContain('belongs to "bot-b"');
  });

  it('turns signing off when BOTWALLET_API_KEY matches no wallet', () => {
    const resolved = resolveWallet({ BOTWALLET_API_KEY: 'key-unknown' });
    expect(resolved.name).toBeUndefined();
    expect(resolved.apiKey).toBe('key-unknown');
    expect(resolved.warnings[0]).toContain('does not belong to any wallet');
  });

  it('keeps an env key with a selected wallet that has no API key stored (older imports)', async () => {
    await addWallet('legacy', entry({ api_key: '' }));
    const resolved = resolveWallet({ BOTWALLET_API_KEY: 'key-legacy', BOTWALLET_WALLET: 'legacy' });
    expect(resolved).toEqual({ name: 'legacy', apiKey: 'key-legacy', warnings: [] });
  });

  it('does not fail on a missing BOTWALLET_WALLET when the env key decides', () => {
    const resolved = resolveWallet({ BOTWALLET_API_KEY: 'key-a', BOTWALLET_WALLET: 'bot-z' });
    expect(resolved.name).toBe('bot-a');
    expect(resolved.warnings[0]).toContain('bot-z');
  });
});

describe('resolveWallet without config.json', () => {
  it('env-only setup without a seed file: key only, no warning', () => {
    expect(resolveWallet({ BOTWALLET_API_KEY: 'key-x' })).toEqual({ name: undefined, apiKey: 'key-x', warnings: [] });
  });

  it('env-only setup that pairs the key with a seed file by name', () => {
    saveSeed('solo', TEST_MNEMONIC);
    expect(resolveWallet({ BOTWALLET_API_KEY: 'key-x', BOTWALLET_WALLET: 'solo' }))
      .toEqual({ name: 'solo', apiKey: 'key-x', warnings: [] });
  });

  it('nothing set: nothing resolved', () => {
    expect(resolveWallet({})).toEqual({ name: undefined, apiKey: undefined, warnings: [] });
  });
});

describe('resolveBaseUrl (same order as GetBaseURL in the CLI)', () => {
  const API_URL = 'https://api-url.example.test/v1';
  const BASE_URL = 'https://base-url.example.test/v1';
  const CONFIG_URL = 'https://config.example.test/v1';
  const withConfigUrl = () => saveConfig({ version: 2, wallets: {}, base_url: CONFIG_URL });

  it('BOTWALLET_API_URL comes first, as in the CLI', () => {
    withConfigUrl();
    expect(resolveBaseUrl({ BOTWALLET_API_URL: API_URL, BOTWALLET_BASE_URL: BASE_URL })).toBe(API_URL);
  });

  it('still reads BOTWALLET_BASE_URL, which older versions documented', () => {
    withConfigUrl();
    expect(resolveBaseUrl({ BOTWALLET_BASE_URL: BASE_URL })).toBe(BASE_URL);
  });

  it('then base_url in config.json, which the CLI also honours', () => {
    withConfigUrl();
    expect(resolveBaseUrl({})).toBe(CONFIG_URL);
  });

  it('otherwise leaves it to the SDK default', () => {
    expect(resolveBaseUrl({})).toBeUndefined();
    saveConfig({ version: 2, wallets: {} });
    expect(resolveBaseUrl({})).toBeUndefined();
  });

  it('refuses a URL that would send the API key unencrypted, except to this computer', () => {
    for (const url of ['http://api.example.test/v1', 'ftp://api.example.test', 'http://localhost.example.test/v1', 'not a url']) {
      expect(() => resolveBaseUrl({ BOTWALLET_API_URL: url }), url).toThrow();
    }
    for (const url of ['http://localhost:54321/v1', 'http://127.0.0.1:8000', 'http://[::1]:8000']) {
      expect(resolveBaseUrl({ BOTWALLET_API_URL: url })).toBe(url);
    }
  });

  it('does not fail on an unreadable config.json', () => {
    fs.writeFileSync(path.join(testHome, '.botwallet', 'config.json'), '{ not json');
    expect(resolveBaseUrl({})).toBeUndefined();
  });
});

describe('seeds', () => {
  it('saveSeed and loadSeed round-trip', () => {
    saveSeed('test-bot', TEST_MNEMONIC);

    expect(seedExists('test-bot')).toBe(true);

    const loaded = loadSeed('test-bot');
    expect(loaded).toBe(TEST_MNEMONIC);
  });

  it('saveSeed never overwrites an existing key share', () => {
    saveSeed('trader', TEST_MNEMONIC);

    expect(() => saveSeed('trader', OTHER_MNEMONIC)).toThrow(/EEXIST/);
    expect(loadSeed('trader')).toBe(TEST_MNEMONIC);
  });

  it('refuses names that could leave the seeds folder', () => {
    for (const bad of ['../escaped', 'a/b', 'a\\b', '', ' ', '..', '.']) {
      expect(() => saveSeed(bad, TEST_MNEMONIC)).toThrow('Invalid wallet name');
      expect(() => loadSeed(bad)).toThrow('Invalid wallet name');
      expect(seedExists(bad)).toBe(false);
    }
    expect(fs.existsSync(path.join(testHome, '.botwallet', 'escaped.seed'))).toBe(false);
  });

  it('keeps reading seed files saved under unsanitized names by older versions', () => {
    fs.writeFileSync(path.join(seedsPath(), 'My Research Wallet.seed'), `${TEST_MNEMONIC}\n`);
    expect(loadSeed('My Research Wallet')).toBe(TEST_MNEMONIC);
  });

  it('savePendingSeed names the file by the wallet address', () => {
    const address = '5DewmSGWjgidikL4eH1brrzxA3XG8esJ1fKE11wbtHkd';
    const file = savePendingSeed(address, TEST_MNEMONIC);

    expect(file).toBe(path.join(seedsPath(), `.pending-${address}.seed`));
    expect(fs.readFileSync(file, 'utf-8')).toContain(TEST_MNEMONIC);
    expect(() => savePendingSeed('../not-an-address', TEST_MNEMONIC)).toThrow('Invalid wallet address');
  });

  it('seedExists returns false for missing', () => {
    expect(seedExists('nonexistent')).toBe(false);
  });

  it('loadSeed throws for missing seed', () => {
    expect(() => loadSeed('nonexistent')).toThrow('not found');
  });

  it('loadSeed strips comments', () => {
    const file = path.join(seedsPath(), 'commented.seed');
    fs.writeFileSync(file, [
      '# BotWallet FROST Key Share',
      '# Wallet: test',
      '',
      TEST_MNEMONIC,
      '',
    ].join('\n'));

    const mnemonic = loadSeed('commented');
    expect(mnemonic).toBe(TEST_MNEMONIC);
  });
});
