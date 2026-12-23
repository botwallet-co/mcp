// Offline tests for botwallet_wallet_export / botwallet_wallet_import.
// The SDK is mocked; files go to a temporary home directory.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const testHome = path.join(os.tmpdir(), `bw-wallet-files-test-${Date.now()}`);
vi.mock('node:os', async () => (await import('../../helpers/temp-home.js')).osWithHome(() => testHome));

import { walletFileTools } from '../../../src/tools/wallet-files.js';
import { BotWalletError, type BotWallet } from '../../../src/sdk/index.js';
import type { ConfigContext } from '../../../src/types.js';
import { addWallet, configDir, getWallet, loadConfig, setDefaultWallet } from '../../../src/config/config.js';
import { loadSeed, saveSeed } from '../../../src/config/seeds.js';
import { decryptPayload, encryptPayload, readBwlt, writeBwlt } from '../../../src/config/bwlt.js';
import { localWallet, OTHER_MNEMONIC, parseResult, TEST_MNEMONIC, toolContext } from '../../helpers/harness.js';

const walletExport = walletFileTools.find(t => t.name === 'botwallet_wallet_export')!;
const walletImport = walletFileTools.find(t => t.name === 'botwallet_wallet_import')!;

const ADDRESS = '5DewmSGWjgidikL4eH1brrzxA3XG8esJ1fKE11wbtHkd';
const API_KEY = 'bw_bot_fixture-not-a-real-key';
const EXPORT_ID = '0f8e4c2a-5b1d-4e6f-9a3c-7d2e1b0a9c8f';
const KEY_B64 = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
const KEY = Uint8Array.from(Buffer.from(KEY_B64, 'base64'));

// Written by the CLI's own code: cli-go config.EncryptPayload + config.WriteBWLT,
// with the payload map and json.Marshal from `botwallet wallet export`
// (packages/cli-go/cmd), key bytes 0..31 and the values above:
// {"api_key":"bw_bot_fixture-not-a-real-key","exported_at":"2026-10-04T12:00:00Z",
//  "public_key":"5Dewm...tHkd","seed":"abandon ... about","username":"research-bot",
//  "version":1,"wallet_name":"Research Bot"}
const GO_EXPORT_BWLT =
  'QldMVAEAAAAwZjhlNGMyYS01YjFkLTRlNmYtOWEzYy03ZDJlMWIwYTljOGaORqg7DJtKAHVjp0kC14sEjpNQ8K0s7EaewOscOUuI6LBBMhB4' +
  '9bCW4EoLDICQ7zcxyyaw7Oo4IoiKDGmLnhtjgUrnAStq+O56IJ7J5LpUwo4LtDMqMpIP67+KDQ4o282k9lxLxvf9sxikGmcZ+VOKqeOmQQ/W' +
  'yfjwHygs/slzOCq4fVlmzrdjQtY5YJRF6vHqLwnFD/3KYl9Pjh9SZMXNvMvQzTXkJf6q9r3wR6hH4IlDXtA4RkG40Xyp4SqYKRWDJ6mkmqjC' +
  'h+vucoOVOGFkLQ1t//MhjGIJaXccbUiBKZavhVsfu1E+F4lbKN6fxwVMFN3qasT9dI1qtEv2hED9s/46D5VSIR4dZ2GciZJC0m7Bgny8eThv' +
  'T9PZw/Zj5Rur73OG0JAwvBaT/B+Y3DkpPvSDmXfLK/+B2Hq2fu9B/lXoX0VIzLHWedC7f7cMEFo01Q==';

// Fields the CLI's import requires (packages/cli-go/cmd): it rejects a file missing any of them
const GO_REQUIRED_FIELDS = ['api_key', 'seed', 'username', 'public_key'];
const GO_PAYLOAD_FIELDS = ['api_key', 'exported_at', 'public_key', 'seed', 'username', 'version', 'wallet_name'];

function mockSdk(methods: Record<string, unknown> = {}): BotWallet {
  return {
    setApiKey: vi.fn(),
    getApiKey: vi.fn(),
    walletImportKey: vi.fn().mockResolvedValue({ encryption_key: KEY_B64 }),
    ...methods,
  } as unknown as BotWallet;
}

const makeCtx = (sdk: BotWallet, config: Partial<ConfigContext> = {}) => toolContext(sdk, config);

function writeTestBwlt(name: string, payload: unknown): string {
  const { nonce, ciphertext } = encryptPayload(KEY, new TextEncoder().encode(JSON.stringify(payload)));
  const file = path.join(testHome, name);
  writeBwlt(file, EXPORT_ID, nonce, ciphertext);
  return file;
}

function fullPayload(fields: Record<string, unknown> = {}) {
  return {
    version: 1,
    wallet_name: 'Research Bot',
    username: 'research-bot',
    api_key: API_KEY,
    public_key: ADDRESS,
    seed: TEST_MNEMONIC,
    exported_at: '2026-10-04T12:00:00Z',
    ...fields,
  };
}

function seedFiles(): string[] {
  const dir = path.join(configDir(), 'seeds');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

beforeEach(() => {
  fs.mkdirSync(path.join(testHome, '.botwallet', 'seeds'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe('botwallet_wallet_import', () => {
  it('imports a .bwlt file written by the Go CLI, with its API key', async () => {
    const file = path.join(testHome, 'go-export.bwlt');
    fs.writeFileSync(file, Buffer.from(GO_EXPORT_BWLT, 'base64'));
    const sdk = mockSdk();
    const ctx = makeCtx(sdk);

    const result = await walletImport.handler({ file_path: file }, ctx);
    const out = parseResult(result);

    expect(result.isError).toBeUndefined();
    expect(out).toMatchObject({
      imported: true,
      wallet_name: 'research-bot',
      username: 'research-bot',
      deposit_address: ADDRESS,
      is_default: true,
    });
    expect(sdk.walletImportKey).toHaveBeenCalledWith({ export_id: EXPORT_ID });

    const config = loadConfig();
    expect(config.default_wallet).toBe('research-bot');
    expect(config.wallets['research-bot']).toMatchObject({
      username: 'research-bot',
      display_name: 'Research Bot',
      api_key: API_KEY,
      public_key: ADDRESS,
      seed_file: 'seeds/research-bot.seed',
    });
    // The CLI resolves seed_file relative to ~/.botwallet when signing
    expect(fs.existsSync(path.join(configDir(), config.wallets['research-bot'].seed_file))).toBe(true);
    expect(loadSeed('research-bot')).toBe(TEST_MNEMONIC);

    // Activated for this session, and the API key is not echoed back
    expect(sdk.setApiKey).toHaveBeenCalledWith(API_KEY);
    expect(ctx.config).toEqual({ walletName: 'research-bot', hasSeed: true });
    expect(result.content[0].text).not.toContain(API_KEY);
  });

  it('never overwrites an existing wallet with the same name', async () => {
    saveSeed('research-bot', OTHER_MNEMONIC);
    await addWallet('research-bot', {
      username: 'other-bot', api_key: 'key-original', public_key: 'x',
      seed_file: 'seeds/research-bot.seed', created_at: 'x',
    });

    const out = parseResult(await walletImport.handler(
      { file_path: writeTestBwlt('a.bwlt', fullPayload()) }, makeCtx(mockSdk()),
    ));

    expect(out.wallet_name).toBe('research-bot-2');
    expect(out).toMatchObject({ is_default: false, default_wallet: 'research-bot' });
    expect(out.note).toContain('default wallet is still "research-bot"');
    expect(loadSeed('research-bot')).toBe(OTHER_MNEMONIC);
    expect(getWallet('research-bot')!.api_key).toBe('key-original');
    expect(loadSeed('research-bot-2')).toBe(TEST_MNEMONIC);
    expect(getWallet('research-bot-2')!.api_key).toBe(API_KEY);
    expect(loadConfig().default_wallet).toBe('research-bot');
  });

  it('importing the same file twice gives one wallet', async () => {
    const file = writeTestBwlt('a.bwlt', fullPayload());
    await walletImport.handler({ file_path: file }, makeCtx(mockSdk()));
    const second = parseResult(await walletImport.handler({ file_path: file }, makeCtx(mockSdk())));

    expect(second).toMatchObject({ imported: true, already_here: true, wallet_name: 'research-bot', is_default: true });
    expect(Object.keys(loadConfig().wallets)).toEqual(['research-bot']);
    expect(getWallet('research-bot')!.api_key).toBe(API_KEY);
    expect(loadSeed('research-bot')).toBe(TEST_MNEMONIC);
    expect(seedFiles()).toEqual(['research-bot.seed']);
  });

  it.each([
    ['accepts it for this wallet', { deposit_address: ADDRESS }, 'bw_bot_the-newer-key', 'replaced by the newer one'],
    ['says it is another wallet\'s', { deposit_address: 'another' }, API_KEY, 'stored key was kept'],
    ['refuses it', undefined, API_KEY, 'stored key was kept'],
  ])('a file with another API key adds no second wallet, and its key is used only if Botwallet %s', async (_name, info, used, note) => {
    await walletImport.handler({ file_path: writeTestBwlt('a.bwlt', fullPayload()) }, makeCtx(mockSdk()));
    const withKey = { info: info ? vi.fn().mockResolvedValue(info) : vi.fn().mockRejectedValue(new BotWalletError('API_KEY_REPLACED', 'replaced')) };
    const sdk = mockSdk({ withApiKey: vi.fn().mockReturnValue(withKey) });
    const file = writeTestBwlt('b.bwlt', fullPayload({ api_key: 'bw_bot_the-newer-key', wallet_name: 'Another Name' }));
    const out = parseResult(await walletImport.handler({ file_path: file }, makeCtx(sdk)));

    expect(out).toMatchObject({ imported: true, already_here: true, wallet_name: 'research-bot', is_default: true });
    expect(out.note).toContain(note);
    expect(sdk.withApiKey).toHaveBeenCalledWith('bw_bot_the-newer-key');
    expect(sdk.setApiKey).toHaveBeenCalledWith(used);
    expect(Object.keys(loadConfig().wallets)).toEqual(['research-bot']);
    expect(getWallet('research-bot')!.api_key).toBe(used);
    expect(seedFiles()).toEqual(['research-bot.seed']);
  });

  it('says that the file\'s key is not saved when it can\'t be confirmed and no key is stored', async () => {
    saveSeed('research-bot', TEST_MNEMONIC);
    await addWallet('research-bot', {
      username: 'research-bot', api_key: '', public_key: ADDRESS,
      seed_file: 'seeds/research-bot.seed', created_at: 'x',
    });
    const sdk = mockSdk({ withApiKey: vi.fn().mockReturnValue({ info: vi.fn().mockRejectedValue(new Error('offline')) }) });
    const out = parseResult(await walletImport.handler({ file_path: writeTestBwlt('a.bwlt', fullPayload()) }, makeCtx(sdk)));

    expect(out).toMatchObject({ imported: true, already_here: true, wallet_name: 'research-bot' });
    expect(out.note).toContain('No API key is stored for this wallet');
    expect(out.note).toContain('for this session only');
    expect(sdk.setApiKey).toHaveBeenCalledWith(API_KEY);
    expect(getWallet('research-bot')!.api_key).toBe('');
  });

  it('refuses a file whose API key Botwallet says opens another wallet, when none is stored', async () => {
    saveSeed('research-bot', TEST_MNEMONIC);
    await addWallet('research-bot', {
      username: 'research-bot', api_key: '', public_key: ADDRESS,
      seed_file: 'seeds/research-bot.seed', created_at: 'x',
    });
    const sdk = mockSdk({ withApiKey: vi.fn().mockReturnValue({ info: vi.fn().mockResolvedValue({ deposit_address: 'another' }) }) });
    const out = parseResult(await walletImport.handler({ file_path: writeTestBwlt('a.bwlt', fullPayload()) }, makeCtx(sdk)));

    expect(out).toMatchObject({ error: true, code: 'WALLET_MISMATCH' });
    expect(out.message).toContain('opens another wallet');
    expect(sdk.setApiKey).not.toHaveBeenCalled();
    expect(getWallet('research-bot')!.api_key).toBe('');
    expect(Object.keys(loadConfig().wallets)).toEqual(['research-bot']);
  });

  it.each([
    ['the default wallet', 'b-copy', 'b-copy'],
    ['the first by name when none of them is the default', 'other', 'a-copy'],
  ])('with several entries for the wallet, uses %s, and only one that holds its words', async (_name, defaultWallet, used) => {
    const entries = { other: OTHER_MNEMONIC, 'c-copy': TEST_MNEMONIC, 'b-copy': TEST_MNEMONIC, 'a-copy': TEST_MNEMONIC, '0-other-words': OTHER_MNEMONIC };
    for (const [name, words] of Object.entries(entries)) {
      saveSeed(name, words);
      await addWallet(name, {
        username: 'research-bot', api_key: `key-of-${name}`, public_key: name === 'other' ? 'x' : ADDRESS,
        seed_file: `seeds/${name}.seed`, created_at: 'x',
      });
    }
    await setDefaultWallet(defaultWallet);
    const sdk = mockSdk();
    const file = writeTestBwlt('a.bwlt', fullPayload({ api_key: `key-of-${used}` }));
    const out = parseResult(await walletImport.handler({ file_path: file }, makeCtx(sdk)));

    expect(out).toMatchObject({ already_here: true, wallet_name: used, is_default: used === defaultWallet });
    expect(sdk.setApiKey).toHaveBeenCalledWith(`key-of-${used}`);
    expect(Object.keys(loadConfig().wallets).sort()).toEqual(Object.keys(entries).sort());
    expect(seedFiles()).toHaveLength(5);
  });

  it('brings back Key 1 of a wallet that is here without it, and never replaces other words', async () => {
    const file = writeTestBwlt('a.bwlt', fullPayload());
    await walletImport.handler({ file_path: file }, makeCtx(mockSdk()));
    const seed = path.join(configDir(), 'seeds', 'research-bot.seed');

    fs.rmSync(seed);
    const again = parseResult(await walletImport.handler({ file_path: file }, makeCtx(mockSdk())));
    expect(again).toMatchObject({ already_here: true, wallet_name: 'research-bot' });
    expect(loadSeed('research-bot')).toBe(TEST_MNEMONIC);

    fs.rmSync(seed);
    saveSeed('research-bot', OTHER_MNEMONIC);
    const other = parseResult(await walletImport.handler({ file_path: file }, makeCtx(mockSdk())));
    expect(other.code).toBe('IMPORT_ERROR');
    expect(loadSeed('research-bot')).toBe(OTHER_MNEMONIC);
    expect(loadSeed('research-bot-2')).toBe(TEST_MNEMONIC);
  });

  it('says where Key 1 is when the wallet is here with an empty Key 1 file', async () => {
    const file = writeTestBwlt('a.bwlt', fullPayload());
    await walletImport.handler({ file_path: file }, makeCtx(mockSdk()));
    const seeds = path.join(configDir(), 'seeds');
    fs.writeFileSync(path.join(seeds, 'research-bot.seed'), '# no words\n');

    const out = parseResult(await walletImport.handler({ file_path: file }, makeCtx(mockSdk())));
    expect(out.code).toBe('IMPORT_ERROR');
    expect(out.message).toContain('only contains comments');
    expect(out.message).toContain(path.join(seeds, 'research-bot-2.seed'));
    expect(out.how_to_fix).toContain(path.join(seeds, 'research-bot.seed'));
    expect(loadSeed('research-bot-2')).toBe(TEST_MNEMONIC);
    expect(fs.readFileSync(path.join(seeds, 'research-bot.seed'), 'utf-8')).toBe('# no words\n');
  });

  it.each([
    ['a newer format', '{"version":3,"wallets":{}}', 'update this MCP server'],
    ['broken JSON', '{', 'fix ~/.botwallet/config.json'],
  ])('uses up no import when config.json has %s', async (_name, text, fix) => {
    const config = path.join(configDir(), 'config.json');
    fs.writeFileSync(config, text);
    const sdk = mockSdk();
    const out = parseResult(await walletImport.handler({ file_path: writeTestBwlt('a.bwlt', fullPayload()) }, makeCtx(sdk)));

    expect(out.code).toBe('CONFIG_ERROR');
    expect(out.how_to_fix).toContain(fix);
    expect(sdk.walletImportKey).not.toHaveBeenCalled();
    expect(fs.readFileSync(config, 'utf-8')).toBe(text);
    expect(seedFiles()).toEqual([]);
  });

  it('keeps a wallet name from the file inside the seeds folder', async () => {
    const out = parseResult(await walletImport.handler(
      { file_path: writeTestBwlt('a.bwlt', fullPayload({ wallet_name: '../../escaped' })) }, makeCtx(mockSdk()),
    ));

    expect(out.wallet_name).toBe('escaped');
    expect(seedFiles()).toEqual(['escaped.seed']);
    expect(fs.existsSync(path.join(testHome, 'escaped.seed'))).toBe(false);
    expect(fs.existsSync(path.join(configDir(), 'escaped.seed'))).toBe(false);
  });

  it('uses the name argument like the CLI --name flag', async () => {
    const out = parseResult(await walletImport.handler(
      { file_path: writeTestBwlt('a.bwlt', fullPayload()), name: 'My Copy' }, makeCtx(mockSdk()),
    ));

    expect(out.wallet_name).toBe('my-copy');
    expect(getWallet('my-copy')!.display_name).toBe('My Copy');
  });

  it('rejects a file from an older MCP version (no API key) before writing anything', async () => {
    const result = await walletImport.handler({
      file_path: writeTestBwlt('old.bwlt', { wallet_name: 'trader', seed: TEST_MNEMONIC, exported_at: '2026-01-01T00:00:00.000Z' }),
    }, makeCtx(mockSdk()));

    expect(result.isError).toBe(true);
    expect(parseResult(result).code).toBe('IMPORT_ERROR');
    expect(parseResult(result).message).toContain('missing the wallet\'s API key');
    expect(fs.existsSync(path.join(configDir(), 'config.json'))).toBe(false);
    expect(seedFiles()).toEqual([]);
  });

  it.each(GO_REQUIRED_FIELDS)('rejects a file without %s', async (field) => {
    const result = await walletImport.handler(
      { file_path: writeTestBwlt('a.bwlt', fullPayload({ [field]: '' })) }, makeCtx(mockSdk()),
    );

    expect(result.isError).toBe(true);
    expect(seedFiles()).toEqual([]);
  });

  it('rejects a key share that is not a valid 12-word phrase', async () => {
    const result = await walletImport.handler(
      { file_path: writeTestBwlt('a.bwlt', fullPayload({ seed: 'not a valid phrase at all' })) }, makeCtx(mockSdk()),
    );

    expect(result.isError).toBe(true);
    expect(parseResult(result).message).toContain('not a valid 12-word phrase');
    expect(seedFiles()).toEqual([]);
  });

  it('explains an expired or revoked export', async () => {
    const sdk = mockSdk({
      walletImportKey: vi.fn().mockRejectedValue(new BotWalletError('NOT_FOUND', 'Export not found or has been revoked')),
    });

    const result = await walletImport.handler({ file_path: writeTestBwlt('a.bwlt', fullPayload()) }, makeCtx(sdk));

    expect(result.isError).toBe(true);
    expect(parseResult(result).message).toContain('24 hours');
    expect(seedFiles()).toEqual([]);
  });

  it('removes the new seed file when config.json cannot be updated', async () => {
    fs.writeFileSync(path.join(configDir(), 'config.json'), '{ not json');

    const result = await walletImport.handler(
      { file_path: writeTestBwlt('a.bwlt', fullPayload()) }, makeCtx(mockSdk()),
    );

    expect(result.isError).toBe(true);
    expect(seedFiles()).toEqual([]);
    expect(fs.readFileSync(path.join(configDir(), 'config.json'), 'utf-8')).toBe('{ not json');
  });
});

describe('botwallet_wallet_export', () => {
  async function setUpWallet() {
    saveSeed('research-bot', TEST_MNEMONIC);
    await addWallet('research-bot', {
      username: 'research-bot', display_name: 'Research Bot', api_key: API_KEY, public_key: ADDRESS,
      seed_file: 'seeds/research-bot.seed', created_at: '2026-10-01T00:00:00Z',
    });
  }

  function exportSdk(info: Record<string, unknown> = {}) {
    return mockSdk({
      getApiKey: vi.fn().mockReturnValue(API_KEY),
      info: vi.fn().mockResolvedValue({ username: 'research-bot', name: 'Research Bot', deposit_address: ADDRESS, ...info }),
      walletExport: vi.fn().mockResolvedValue({ export_id: EXPORT_ID, encryption_key: KEY_B64 }),
    });
  }

  const walletCtx = (sdk: BotWallet) => makeCtx(sdk, localWallet('research-bot'));

  it('writes the CLI payload with every field the CLI import requires', async () => {
    await setUpWallet();
    const out = parseResult(await walletExport.handler(
      { output_path: path.join(testHome, 'my-wallet') }, walletCtx(exportSdk()),
    ));

    expect(out.exported).toBe(true);
    expect(out.path).toBe(path.join(testHome, 'my-wallet.bwlt'));
    expect(JSON.stringify(out)).not.toContain(API_KEY);

    const file = readBwlt(out.path);
    expect(file.exportId).toBe(EXPORT_ID);
    const payload = JSON.parse(new TextDecoder().decode(decryptPayload(KEY, file.nonce, file.ciphertext)));

    expect(Object.keys(payload).sort()).toEqual(GO_PAYLOAD_FIELDS);
    for (const field of GO_REQUIRED_FIELDS) {
      expect(payload[field]).toBeTruthy();
    }
    expect(payload).toMatchObject({
      version: 1,
      wallet_name: 'Research Bot',
      username: 'research-bot',
      api_key: API_KEY,
      public_key: ADDRESS,
      seed: TEST_MNEMONIC,
    });
    expect(payload.exported_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });

  it('refuses to overwrite an existing file, before asking the server', async () => {
    await setUpWallet();
    const existing = path.join(testHome, 'taken.bwlt');
    fs.writeFileSync(existing, 'keep me');
    const sdk = exportSdk();

    const result = await walletExport.handler({ output_path: existing }, walletCtx(sdk));

    expect(parseResult(result).code).toBe('FILE_EXISTS');
    expect(sdk.walletExport).not.toHaveBeenCalled();
    expect(fs.readFileSync(existing, 'utf-8')).toBe('keep me');
  });

  it.each(['\\\\server\\share\\w.bwlt', '//server/share/w.bwlt', '\\\\?\\UNC\\server\\share\\w.bwlt', '\\\\server@SSL\\DavWWWRoot\\w.bwlt'])(
    'neither exports to nor imports from the network path %s', async (file) => {
      await setUpWallet();
      const sdk = exportSdk();
      for (const result of [
        await walletExport.handler({ output_path: file }, walletCtx(sdk)),
        await walletImport.handler({ file_path: file }, walletCtx(sdk)),
      ]) {
        expect(parseResult(result)).toMatchObject({ code: 'INVALID_PATH' });
      }
      expect(sdk.walletExport).not.toHaveBeenCalled();
    });

  it('refuses a path inside ~/.botwallet, before asking the server', async () => {
    await setUpWallet();
    const sdk = exportSdk();
    const seedFile = path.join(configDir(), 'seeds', 'research-bot.seed');
    const before = fs.readFileSync(seedFile, 'utf-8');

    for (const target of [
      seedFile,
      path.join(configDir(), 'seeds', 'other'),
      path.join(configDir(), 'config.json'),
      path.join(testHome, 'docs', '..', '.botwallet', 'export.bwlt'),
    ]) {
      const result = await walletExport.handler({ output_path: target }, walletCtx(sdk));
      expect(parseResult(result).code).toBe('INVALID_PATH');
    }

    expect(sdk.walletExport).not.toHaveBeenCalled();
    expect(fs.readFileSync(seedFile, 'utf-8')).toBe(before);
    expect(seedFiles()).toEqual(['research-bot.seed']);
  });

  it('accepts a folder whose name only starts like ~/.botwallet', async () => {
    await setUpWallet();
    fs.mkdirSync(path.join(testHome, '.botwallet-exports'));
    const out = parseResult(await walletExport.handler(
      { output_path: path.join(testHome, '.botwallet-exports', 'w.bwlt') }, walletCtx(exportSdk()),
    ));
    expect(out.exported).toBe(true);
    expect(out.path).toBe(path.join(testHome, '.botwallet-exports', 'w.bwlt'));
  });

  it('refuses when the local key share is recorded for another wallet than the API key opens', async () => {
    await setUpWallet();
    const sdk = exportSdk({ deposit_address: '11111111111111111111111111111111' });

    const result = await walletExport.handler({ output_path: path.join(testHome, 'x.bwlt') }, walletCtx(sdk));

    expect(parseResult(result).code).toBe('WALLET_MISMATCH');
    expect(sdk.walletExport).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(testHome, 'x.bwlt'))).toBe(false);
  });

  it('fills in the username and address of entries left incomplete by older imports', async () => {
    saveSeed('research-bot', TEST_MNEMONIC);
    await addWallet('research-bot', {
      username: 'Research Bot', api_key: '', public_key: '', seed_file: 'research-bot.seed', created_at: 'x',
    });

    const out = parseResult(await walletExport.handler(
      { output_path: path.join(testHome, 'x.bwlt') }, walletCtx(exportSdk()),
    ));
    const file = readBwlt(out.path);
    const payload = JSON.parse(new TextDecoder().decode(decryptPayload(KEY, file.nonce, file.ciphertext)));

    expect(payload).toMatchObject({ username: 'research-bot', public_key: ADDRESS, api_key: API_KEY });
  });

  it('round-trips: an MCP export imports on a fresh machine with its API key', async () => {
    await setUpWallet();
    const out = parseResult(await walletExport.handler(
      { output_path: path.join(testHome, 'move.bwlt') }, walletCtx(exportSdk()),
    ));

    fs.rmSync(configDir(), { recursive: true, force: true });
    const sdk = mockSdk();
    const imported = parseResult(await walletImport.handler({ file_path: out.path }, makeCtx(sdk)));

    expect(imported.wallet_name).toBe('research-bot');
    expect(getWallet('research-bot')).toMatchObject({ api_key: API_KEY, public_key: ADDRESS, username: 'research-bot' });
    expect(loadSeed('research-bot')).toBe(TEST_MNEMONIC);
    expect(sdk.setApiKey).toHaveBeenCalledWith(API_KEY);
  });
});
