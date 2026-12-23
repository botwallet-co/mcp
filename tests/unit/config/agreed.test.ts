// The agreed-transfer files, the config lock and the atomic writes, which
// other Botwallet programs on the same computer share.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const testHome = path.join(os.tmpdir(), `bw-agreed-test-${Date.now()}`);
vi.mock('node:os', async () => (await import('../../helpers/temp-home.js')).osWithHome(() => testHome));

import {
  agreedTransfers,
  deleteAgreedTransfer,
  loadAgreedTransfer,
  saveAgreedTransfer,
  type AgreedTransfer,
} from '../../../src/config/agreed.js';
import { addWallet, configPath, loadConfig, setDefaultWallet, setWalletApiKey } from '../../../src/config/config.js';
import { writeFileAtomic } from '../../../src/config/files.js';
import { lockPath, withConfigLock } from '../../../src/config/lock.js';
import { configDir } from '../../../src/config/paths.js';
import { testAddress } from '../../helpers/solana-messages.js';

const HOUR = 3_600_000;

function record(id: string, change: Partial<AgreedTransfer> = {}): AgreedTransfer {
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  return {
    id, kind: 'payment', wallet: testAddress('wallet'), network: 'mainnet-beta', recipientInput: '@bob',
    recipient: testAddress('bob'), amount: 5_000_000n, fee: 50_000n, setupFee: 0n,
    createdAt: now, expiresAt: new Date(now.getTime() + HOUR), ...change,
  };
}

const agreedDir = () => path.join(configDir(), 'agreed');
const entry = (name: string) => ({
  username: name, display_name: name, api_key: `bw_bot_${name}`, public_key: testAddress(name),
  seed_file: `seeds/${name}.seed`, created_at: '2026-12-01T00:00:00Z',
});

beforeEach(() => fs.mkdirSync(configDir(), { recursive: true }));
afterEach(() => fs.rmSync(testHome, { recursive: true, force: true }));

describe('agreed transfers', () => {
  it('come back as they were saved, and go when deleted', async () => {
    await saveAgreedTransfer(record('tx-1'));
    expect(loadAgreedTransfer('tx-1')).toEqual(record('tx-1', loadAgreedTransfer('tx-1')));
    expect(fs.readdirSync(agreedDir())).toEqual(['tx-1.json']);
    await deleteAgreedTransfer('tx-1');
    expect(loadAgreedTransfer('tx-1')).toBeUndefined();
  });

  it('of a paid API keep the idempotency key it was prepared with', async () => {
    const x402 = { url: 'https://api.example.com/data', method: 'GET', network: 'solana', idempotencyKey: 'x402-ab' };
    await saveAgreedTransfer(record('fx-1', { kind: 'x402', x402 }));
    const file = path.join(agreedDir(), 'fx-1.json');
    const written = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(written.x402.idempotency_key).toBe('x402-ab');
    expect(loadAgreedTransfer('fx-1')?.x402).toEqual(x402);
    // Optional, and text when it is there
    fs.writeFileSync(file, JSON.stringify({ ...written, x402: { ...written.x402, idempotency_key: 7 } }));
    expect(loadAgreedTransfer('fx-1')).toBeUndefined();
  });

  it('of a paid API keep what the CLI records of the offer and the probe', async () => {
    const x402 = {
      url: 'https://api.example.com/data', method: 'POST', network: 'solana', idempotencyKey: 'x402-ab',
      maxTimeoutSeconds: 120, hadHeaders: true, hadBody: true,
    };
    await saveAgreedTransfer(record('fx-1', { kind: 'x402', x402 }));
    const file = path.join(agreedDir(), 'fx-1.json');
    const written = JSON.parse(fs.readFileSync(file, 'utf-8'));
    // In the CLI's order
    expect(JSON.stringify(written.x402)).toBe('{"url":"https://api.example.com/data","method":"POST","network":"solana",' +
      '"idempotency_key":"x402-ab","max_timeout_seconds":120,"had_headers":true,"had_body":true}');
    expect(loadAgreedTransfer('fx-1')?.x402).toEqual(x402);

    const read = (change: object) => {
      fs.writeFileSync(file, JSON.stringify({ ...written, x402: { ...written.x402, ...change } }));
      return loadAgreedTransfer('fx-1');
    };
    const plain = { url: x402.url, method: 'POST', network: 'solana', idempotencyKey: 'x402-ab' };
    expect(read({ max_timeout_seconds: 0, had_headers: false, had_body: null })?.x402).toEqual(plain);
    for (const bad of [{ max_timeout_seconds: 1.5 }, { max_timeout_seconds: '60' }, { max_timeout_seconds: 1e20 },
      { had_headers: 1 }, { had_body: 'true' }]) {
      expect(read(bad), JSON.stringify(bad)).toBeUndefined();
    }

    // Left out of the file when unset
    await saveAgreedTransfer(record('fx-2', { kind: 'x402', x402: { ...plain, hadHeaders: false, hadBody: false } }));
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(agreedDir(), 'fx-2.json'), 'utf-8')).x402))
      .toEqual(['url', 'method', 'network', 'idempotency_key']);
  });

  it('are listed newest first, without expired ones and files that are no record', async () => {
    expect(agreedTransfers()).toEqual([]);
    const at = (ms: number) => ({ createdAt: new Date(Date.now() - ms) });
    await saveAgreedTransfer(record('a-older', at(5000)));
    await saveAgreedTransfer(record('b-newest', at(0)));
    await saveAgreedTransfer(record('c-oldest', at(9000)));
    fs.writeFileSync(path.join(agreedDir(), 'broken.json'), '{');
    expect(agreedTransfers().map(r => r.id)).toEqual(['b-newest', 'a-older', 'c-oldest']);
    expect(agreedTransfers(new Date(Date.now() + 2 * HOUR))).toEqual([]);
  });

  it('are not used once expired, for another id, or in a format of a newer version', async () => {
    await saveAgreedTransfer(record('tx-1'));
    expect(loadAgreedTransfer('tx-1', new Date(Date.now() + 2 * HOUR))).toBeUndefined();
    fs.copyFileSync(path.join(agreedDir(), 'tx-1.json'), path.join(agreedDir(), 'tx-2.json'));
    expect(loadAgreedTransfer('tx-2')).toBeUndefined();
    const file = path.join(agreedDir(), 'tx-1.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('"version": 1', '"version": 2'));
    expect(loadAgreedTransfer('tx-1')).toBeUndefined();
  });

  it('never leave the folder, whatever the id', async () => {
    fs.writeFileSync(path.join(configDir(), 'outside.json'), '{}');
    for (const id of ['../outside', '..\\outside', 'a/b', '']) {
      expect(loadAgreedTransfer(id)).toBeUndefined();
      await expect(saveAgreedTransfer(record(id))).rejects.toThrow();
      await deleteAgreedTransfer(id);
    }
    expect(fs.existsSync(path.join(configDir(), 'outside.json'))).toBe(true);
  });

  it('are tidied up when another is saved', async () => {
    await saveAgreedTransfer(record('old', { expiresAt: new Date(Date.now() - HOUR) }));
    await saveAgreedTransfer(record('new'));
    expect(fs.readdirSync(agreedDir())).toEqual(['new.json']);
  });
});

describe('config.json shared with other programs', () => {
  it('keeps every wallet when several are added at the same time', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `bot-${i}`);
    await Promise.all(names.map(name => addWallet(name, entry(name))));
    expect(Object.keys(loadConfig().wallets).sort()).toEqual(names);
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it('keeps settings this version does not know', async () => {
    await addWallet('a', entry('a'));
    await addWallet('b', entry('b'));
    const config = JSON.parse(fs.readFileSync(configPath(), 'utf-8'));
    config.new_setting = { on: true };
    config.wallets.a.new_field = 'kept';
    fs.writeFileSync(configPath(), JSON.stringify(config));

    await setDefaultWallet('b');
    await setWalletApiKey('a', 'bw_bot_replaced');
    const after = JSON.parse(fs.readFileSync(configPath(), 'utf-8'));
    expect(after).toMatchObject({ new_setting: { on: true }, default_wallet: 'b' });
    expect(after.wallets.a).toMatchObject({ new_field: 'kept', api_key: 'bw_bot_replaced', username: 'a' });
  });

  it('waits for a lock another program holds, and takes over one left behind', async () => {
    fs.writeFileSync(lockPath(), '1 2026-12-01T00:00:00Z other\n');
    setTimeout(() => fs.rmSync(lockPath()), 150);
    const started = Date.now();
    await withConfigLock(() => undefined);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);

    fs.writeFileSync(lockPath(), '1 2026-12-01T00:00:00Z other\n');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath(), old, old);
    await withConfigLock(() => expect(fs.readFileSync(lockPath(), 'utf-8')).toMatch(new RegExp(`^${process.pid} `)));
    expect(fs.readdirSync(configDir()).filter(f => f.startsWith('config.lock'))).toEqual([]);
  });

  it('a write that fails leaves the old file whole and nothing else behind', () => {
    const file = path.join(configDir(), 'config.json');
    fs.writeFileSync(file, 'old');
    expect(() => writeFileAtomic(file, Symbol('no text') as unknown as string)).toThrow();
    expect(fs.readdirSync(configDir())).toEqual(['config.json']);
    expect(fs.readFileSync(file, 'utf-8')).toBe('old');
  });
});
