// What happens when the file system refuses for a moment, or for good: the
// config lock, and reading config.json back after a wallet was added.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const testHome = path.join(os.tmpdir(), `bw-file-errors-test-${Date.now()}`);
vi.mock('node:os', async () => (await import('../../helpers/temp-home.js')).osWithHome(() => testHome));

/** Set by a test: throws for the calls that should fail. */
const failures = vi.hoisted(() => ({ open: undefined as undefined | ((file: string) => void), read: undefined as undefined | ((file: string) => void) }));
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => { failures.open?.(String(args[0])); return actual.openSync(...args); },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => { failures.read?.(String(args[0])); return actual.readFileSync(...args); },
  };
});

import { addWallet, configDir, loadConfig } from '../../../src/config/config.js';
import { withConfigLock } from '../../../src/config/lock.js';
import { encryptPayload, writeBwlt } from '../../../src/config/bwlt.js';
import { loadSeed } from '../../../src/config/seeds.js';
import { walletFileTools } from '../../../src/tools/wallet-files.js';
import { parseResult, TEST_MNEMONIC, toolContext } from '../../helpers/harness.js';

const entry = { username: 'a', api_key: 'key-a', public_key: 'address-a', seed_file: 'seeds/bot-a.seed', created_at: 'x' };
const failure = (code: string) => Object.assign(new Error(`${code}: refused`), { code });
const platform = process.platform;
const onPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });

beforeEach(() => {
  fs.mkdirSync(path.join(testHome, '.botwallet'), { recursive: true });
});

afterEach(() => {
  failures.open = failures.read = undefined;
  onPlatform(platform);
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe('the config lock in a folder that cannot be written', () => {
  const denied = (file: string) => { if (file.endsWith('config.lock')) throw failure('EACCES'); };

  it.each([['linux', 0, 500], ['win32', 1900, 4000]])('gives up in time on %s', async (name, atLeast, atMost) => {
    onPlatform(name);
    failures.open = denied;
    const start = Date.now();
    await expect(withConfigLock(() => undefined)).rejects.toThrow('could not lock config.json');
    const took = Date.now() - start;
    expect(took).toBeGreaterThanOrEqual(atLeast);
    expect(took).toBeLessThan(atMost);
  });

  it('on Windows, waits while another process deletes its lock', async () => {
    onPlatform('win32');
    let refusals = 3;
    failures.open = (file) => { if (refusals-- > 0) denied(file); };
    expect(await withConfigLock(() => 'done')).toBe('done');
  });
});

describe('reading config.json back after a wallet was added', () => {
  /** Reads of config.json fail `times` times once the wallet is in it. */
  function failReads(times: number) {
    let left = times;
    failures.read = (file) => {
      if (!file.endsWith('config.json') || left <= 0) return;
      failures.read = undefined;
      const saved = fs.existsSync(file) && fs.readFileSync(file, 'utf-8').includes(entry.api_key);
      failures.read = check;
      if (saved) { left--; throw failure('EBUSY'); }
    };
    const check = failures.read;
  }

  it.each([2, 7])('is tried again after %i errors, and the wallet has one entry', async (times) => {
    failReads(times);
    expect(await addWallet('bot-a', entry)).toMatchObject({ name: 'bot-a', totalWallets: 1 });
    failures.read = undefined;
    expect(Object.keys(loadConfig().wallets)).toEqual(['bot-a']);
  });

  it('an import that stays unconfirmed keeps Key 1 of the wallet that was saved', async () => {
    const key = new Uint8Array(32);
    const { nonce, ciphertext } = encryptPayload(key, new TextEncoder().encode(JSON.stringify({
      version: 1, wallet_name: 'bot-a', username: 'a', api_key: entry.api_key,
      public_key: '5DewmSGWjgidikL4eH1brrzxA3XG8esJ1fKE11wbtHkd', seed: TEST_MNEMONIC, exported_at: '2026-10-04T12:00:00Z',
    })));
    const file = path.join(testHome, 'a.bwlt');
    writeBwlt(file, '0f8e4c2a-5b1d-4e6f-9a3c-7d2e1b0a9c8f', nonce, ciphertext);
    const walletImport = walletFileTools.find(t => t.name === 'botwallet_wallet_import')!;
    const sdk = { setApiKey: vi.fn(), walletImportKey: async () => ({ encryption_key: Buffer.from(key).toString('base64') }) };

    failReads(Infinity);
    const out = parseResult(await walletImport.handler({ file_path: file }, toolContext(sdk)));
    failures.read = undefined;

    expect(out.code).toBe('CONFIG_ERROR');
    expect(out.message).toContain(path.join(configDir(), 'seeds', 'bot-a.seed'));
    expect(Object.keys(loadConfig().wallets)).toEqual(['bot-a']);
    expect(loadSeed('bot-a')).toBe(TEST_MNEMONIC);
  });
});
