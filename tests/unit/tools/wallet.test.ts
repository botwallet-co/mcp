// Offline tests for the tools about the wallet in use: its balance and
// address, listing and switching wallets, and storing a new API key. The SDK is mocked;
// files go to a temporary home directory.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const testHome = path.join(os.tmpdir(), `bw-wallet-test-${Date.now()}`);
vi.mock('node:os', async () => (await import('../../helpers/temp-home.js')).osWithHome(() => testHome));

import { BotWalletError } from '../../../src/sdk/index.js';
import { fundingTools } from '../../../src/tools/funding.js';
import { walletTools } from '../../../src/tools/wallet.js';
import { addWallet, loadConfig, setDefaultWallet, setWalletApiKey } from '../../../src/config/config.js';
import { saveSeed } from '../../../src/config/seeds.js';
import { localWallet, parseResult, TEST_MNEMONIC, toolContext } from '../../helpers/harness.js';

const tool = (name: string) => walletTools.find(t => t.name === name)!;
const balance = tool('botwallet_balance');
const walletUse = tool('botwallet_wallet_use');
const walletList = tool('botwallet_wallet_list');
const setApiKey = tool('botwallet_wallet_set_api_key');
const info = tool('botwallet_info');

const entry = (apiKey: string) => ({
  username: 'bot', api_key: apiKey, public_key: 'x', seed_file: 'x', created_at: '2026-10-04T12:00:00Z',
});

beforeEach(() => {
  fs.mkdirSync(path.join(testHome, '.botwallet', 'seeds'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe('botwallet_balance', () => {
  async function balanceWith(answer: Record<string, unknown>) {
    const sdk = { balance: vi.fn(async () => answer) };
    return parseResult(await balance.handler({}, toolContext(sdk)));
  }

  it('says when the owner has set no budget', async () => {
    const out = await balanceWith({ balance: 12.5, budget: null, remaining_budget: null });
    expect(out).toMatchObject({ balance: 12.5, budget: null, budget_status: 'no_budget_set' });
    expect(out.budget_message).toMatch(/No spending budget is configured/);
  });

  it('says when the balance is a stored one, and from when', async () => {
    const at = '2026-12-23T10:00:00Z';
    const out = await balanceWith({ balance: 12.5, source: 'cache', cached_at: at, budget: 50, remaining_budget: 40 });
    expect(out.balance_is_live).toBe(false);
    expect(out.balance_note).toContain(at);
    expect(await balanceWith({ balance: 12.5, source: 'onchain', budget: 50, remaining_budget: 40 })).toMatchObject({ balance_is_live: true });
  });

  it('marks a budget the owner set as active', async () => {
    const out = await balanceWith({ balance: 12.5, budget: 50, remaining_budget: 40 });
    expect(out).toMatchObject({ budget: 50, remaining_budget: 40, budget_status: 'active' });
    expect(out.budget_message).toBeUndefined();
  });
});

describe('botwallet_wallet_use', () => {
  beforeEach(async () => {
    await addWallet('bot-a', entry('key-a'));
    await addWallet('bot-b', entry('key-b'));
    saveSeed('bot-b', TEST_MNEMONIC);
  });

  it('makes the wallet the default and uses its API key and key share from now on', async () => {
    const sdk = { setApiKey: vi.fn() };
    const ctx = toolContext(sdk, { ...localWallet('bot-a'), hasSeed: false });

    const out = parseResult(await walletUse.handler({ name: 'bot-b' }, ctx));

    expect(out).toEqual({
      switched: true, active_wallet: 'bot-b', username: 'bot', deposit_address: 'x', previous_wallet: 'bot-a', has_seed: true,
    });
    expect(loadConfig().default_wallet).toBe('bot-b');
    expect(sdk.setApiKey).toHaveBeenCalledWith('key-b');
    expect(ctx.config).toEqual({ walletName: 'bot-b', hasSeed: true });
  });

  it('says when the wallet has no key share on this machine', async () => {
    const sdk = { setApiKey: vi.fn() };
    const ctx = toolContext(sdk, localWallet('bot-b'));

    const out = parseResult(await walletUse.handler({ name: 'bot-a' }, ctx));

    expect(out).toMatchObject({ switched: true, active_wallet: 'bot-a', has_seed: false });
    expect(ctx.config.hasSeed).toBe(false);
  });

  it('refuses a wallet that is not in config.json and changes nothing', async () => {
    const sdk = { setApiKey: vi.fn() };
    const ctx = toolContext(sdk, localWallet('bot-a'));

    const result = await walletUse.handler({ name: 'bot-z' }, ctx);

    expect(result.isError).toBe(true);
    expect(parseResult(result).message).toContain('"bot-z" not found');
    expect(loadConfig().default_wallet).toBe('bot-a');
    expect(sdk.setApiKey).not.toHaveBeenCalled();
    expect(ctx.config.walletName).toBe('bot-a');
  });

  it('without config.json, says there is none', async () => {
    fs.rmSync(path.join(testHome, '.botwallet', 'config.json'));
    const result = await walletUse.handler({ name: 'bot-a' }, toolContext({ setApiKey: vi.fn() }));
    expect(parseResult(result).code).toBe('NO_LOCAL_CONFIG');
  });
});

describe('botwallet_wallet_list', () => {
  it('reads config.json on every call and shows which wallet this session uses', async () => {
    await addWallet('bot-a', entry('key-a'));
    const ctx = toolContext({ getApiKey: () => 'key-a' }, localWallet('bot-a'));
    expect(parseResult(await walletList.handler({}, ctx))).toMatchObject({ count: 1, wallet_in_use: 'bot-a' });

    // Another program adds a wallet and makes it the default
    await addWallet('bot-b', entry('key-b'));
    await setDefaultWallet('bot-b');
    const result = await walletList.handler({}, ctx);
    const out = parseResult(result);
    expect(out.wallets.map((w: { name: string; in_use: boolean; is_default: boolean }) => [w.name, w.in_use, w.is_default]))
      .toEqual([['bot-a', true, false], ['bot-b', false, true]]);
    expect(out.note).toBe('This session uses "bot-a", not the default wallet "bot-b".');
    expect(result.content[0].text).not.toMatch(/key-[ab]/);
  });
});

describe('the deposit address', () => {
  it('is never shown as the server names it when it is not the one stored here', async () => {
    await addWallet('bot-a', { ...entry('key-a'), public_key: 'own-address' });
    const sdk = {
      info: async () => ({ deposit_address: 'another-address', funding_url: 'https://example.test/fund' }),
      getDepositAddress: async () => ({ deposit_address: 'another-address', funding_url: 'https://example.test/fund' }),
    };
    const ctx = toolContext(sdk, localWallet('bot-a'));

    const out = parseResult(await info.handler({}, ctx));
    expect(out.deposit_address).toBe('own-address');
    expect(out.deposit_address_warning).toContain('another-address');
    expect(out.funding_url).toBeUndefined();

    const getAddress = fundingTools.find(t => t.name === 'botwallet_get_deposit_address')!;
    expect(parseResult(await getAddress.handler({}, ctx)).code).toBe('DEPOSIT_ADDRESS_MISMATCH');
  });
});

describe('botwallet_wallet_set_api_key', () => {
  /** A server where each key opens a wallet; any other key was replaced. */
  function sdkWith(wallets: Record<string, string>) {
    let current = 'old-key-1';
    return {
      getApiKey: () => current,
      setApiKey: vi.fn((key: string) => { current = key; }),
      withApiKey: (key: string) => ({
        info: async () => {
          if (!wallets[key]) throw new BotWalletError('API_KEY_REPLACED', 'This API key was replaced');
          return { deposit_address: wallets[key], username: 'bot' };
        },
      }),
    };
  }

  beforeEach(() => addWallet('bot-a', { ...entry('old-key-1'), public_key: 'address-a' }));

  it('stores a key that opens this wallet, and never shows it', async () => {
    const sdk = sdkWith({ 'new-key-1': 'address-a' });
    const result = await setApiKey.handler({ api_key: 'new-key-1' }, toolContext(sdk, localWallet('bot-a')));
    expect(parseResult(result)).toMatchObject({ updated: true, wallet: 'bot-a', in_use: true });
    expect(result.content[0].text).not.toContain('new-key-1');
    expect(loadConfig().wallets['bot-a'].api_key).toBe('new-key-1');
    expect(sdk.setApiKey).toHaveBeenCalledWith('new-key-1');
  });

  it('without a key, reads the one the human put into config.json', async () => {
    await setWalletApiKey('bot-a', 'new-key-1');
    const sdk = sdkWith({ 'new-key-1': 'address-a' });
    expect(parseResult(await setApiKey.handler({}, toolContext(sdk, localWallet('bot-a')))).updated).toBe(true);
    expect(sdk.getApiKey()).toBe('new-key-1');
  });

  it('for another wallet, says why its own key does not work', async () => {
    await addWallet('bot-b', { ...entry('replaced-key'), public_key: 'address-b' });
    const sdk = sdkWith({ 'old-key-1': 'address-a' });
    const ask = (config: object) => setApiKey.handler({ name: 'bot-b' }, toolContext(sdk, config));
    expect(parseResult(await ask(localWallet('bot-a'))).code).toBe('API_KEY_REPLACED');
    // Also when this session's key is tried, as it may be the new one
    expect(parseResult(await ask({})).code).toBe('API_KEY_REPLACED');
  });

  it('refuses the key of another wallet and a key that does not work', async () => {
    const sdk = sdkWith({ 'other-key': 'address-b' });
    const ctx = toolContext(sdk, localWallet('bot-a'));
    expect(parseResult(await setApiKey.handler({ api_key: 'other-key' }, ctx)).code).toBe('WALLET_MISMATCH');
    expect(parseResult(await setApiKey.handler({ api_key: 'typo-key-1' }, ctx)).code).toBe('API_KEY_REPLACED');
    expect(loadConfig().wallets['bot-a'].api_key).toBe('old-key-1');
    expect(sdk.setApiKey).not.toHaveBeenCalled();
  });
});
