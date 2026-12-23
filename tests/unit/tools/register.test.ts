// Offline tests for botwallet_register: Key 1 is on disk before the server
// creates the wallet, the CLI can find it, and the default wallet stays.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { base58 } from '@scure/base';

const testHome = path.join(os.tmpdir(), `bw-register-test-${Date.now()}`);
vi.mock('node:os', async () => (await import('../../helpers/temp-home.js')).osWithHome(() => testHome));

import { dkgCompleteRefused, walletTools } from '../../../src/tools/wallet.js';
import { BotWalletError, NetworkError, type BotWallet, type DkgCompleteParams } from '../../../src/sdk/index.js';
import { addWallet, configDir, getWallet, loadConfig } from '../../../src/config/config.js';
import { loadSeed, saveSeed } from '../../../src/config/seeds.js';
import { computeGroupKey, keyShareFromMnemonic } from '../../../src/frost/index.js';
import { keyProofChallenge } from '../../../src/frost/key-proof.js';
import { verifyPartialSig } from '../../../src/frost/core.js';
import { generateKeyShare } from '../../helpers/key-share.js';
import { OTHER_MNEMONIC, parseResult, toolContext } from '../../helpers/harness.js';

const register = walletTools.find(t => t.name === 'botwallet_register')!;

const API_KEY = 'bw_bot_register-test-key';
const serverShare = generateKeyShare();

const seedsDir = () => path.join(configDir(), 'seeds');
const seedFiles = () => (fs.existsSync(seedsDir()) ? fs.readdirSync(seedsDir()).sort() : []);

function readMnemonic(file: string): string {
  return fs.readFileSync(file, 'utf-8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).join(' ');
}

function completeResult(params: DkgCompleteParams) {
  return {
    wallet_id: 'wallet-1',
    username: 'research-bot',
    api_key: API_KEY,
    deposit_address: params.group_public_key,
    funding_url: 'https://example.test/fund/research-bot',
    claim_code: 'ABC123',
    claim_url: 'https://example.test/claim/wallet-1',
    claim_expires_at: '2026-10-06T00:00:00Z',
    message: 'Wallet created',
  };
}

function mockSdk(dkgComplete: (params: DkgCompleteParams) => unknown): BotWallet {
  return {
    setApiKey: vi.fn(),
    dkgInit: vi.fn().mockResolvedValue({
      session_id: 'session-1',
      server_public_share: Buffer.from(serverShare.public).toString('base64'),
    }),
    dkgComplete: vi.fn(async (params: DkgCompleteParams) => dkgComplete(params)),
  } as unknown as BotWallet;
}

const makeCtx = (sdk: BotWallet) => toolContext(sdk);

beforeEach(() => {
  fs.mkdirSync(seedsDir(), { recursive: true });
});

afterEach(() => {
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe('botwallet_register', () => {
  it('saves Key 1 before the server creates the wallet', async () => {
    let pendingAtComplete: string[] = [];
    const sdk = mockSdk((params) => {
      pendingAtComplete = seedFiles();
      const file = path.join(seedsDir(), `.pending-${params.group_public_key}.seed`);
      // The file on disk holds the key share whose public part is being registered
      const share = keyShareFromMnemonic(readMnemonic(file));
      expect(Buffer.from(share.public).toString('base64')).toBe(params.agent_public_share);
      return completeResult(params);
    });

    const out = parseResult(await register.handler({ name: 'Research Bot' }, makeCtx(sdk)));

    expect(pendingAtComplete).toHaveLength(1);
    expect(pendingAtComplete[0]).toMatch(/^\.pending-.+\.seed$/);
    expect(out.registered).toBe(true);
    // The pending file was moved to its final name
    expect(seedFiles()).toEqual(['research-bot.seed']);
  });

  it('proves Key 1 for this session and these shares', async () => {
    let sent: DkgCompleteParams | undefined;
    const sdk = mockSdk((params) => {
      sent = params;
      return completeResult(params);
    });
    await register.handler({ name: 'Research Bot' }, makeCtx(sdk));

    const share = Uint8Array.from(Buffer.from(sent!.agent_public_share, 'base64'));
    const proof = Uint8Array.from(Buffer.from(sent!.agent_share_proof, 'base64'));
    expect(proof).toHaveLength(64);
    const [commitment, z] = [proof.slice(0, 32), proof.slice(32)];
    const holds = (session: string) =>
      verifyPartialSig(z, commitment, share, keyProofChallenge(session, share, serverShare.public, commitment));
    expect(holds('session-1')).toBe(true);
    expect(holds('session-2')).toBe(false);
  });

  it('creates no wallet when config.json has a newer format', async () => {
    const file = path.join(configDir(), 'config.json');
    const text = '{"version":3,"wallets":{}}';
    fs.writeFileSync(file, text);
    const sdk = mockSdk(completeResult);
    const out = parseResult(await register.handler({ name: 'Research Bot' }, makeCtx(sdk)));

    expect(out.code).toBe('CONFIG_ERROR');
    expect(out.message).toMatch(/newer version of Botwallet \(format 3.*No wallet was created/s);
    expect(out.how_to_fix).toContain('update this MCP server');
    expect(sdk.dkgInit).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
    expect(seedFiles()).toEqual([]);
  });

  it('stops when the server sends a public share of small order', async () => {
    const sdk = mockSdk(completeResult);
    const identity = new Uint8Array(32);
    identity[0] = 1;
    vi.mocked(sdk.dkgInit).mockResolvedValue({
      session_id: 'session-1', server_public_share: Buffer.from(identity).toString('base64'),
    });

    const result = await register.handler({ name: 'Research Bot' }, makeCtx(sdk));

    expect(result.isError).toBe(true);
    expect(sdk.dkgComplete).not.toHaveBeenCalled();
    expect(seedFiles()).toEqual([]);
  });

  it('reports the address computed here, not the one in the reply', async () => {
    const sdk = mockSdk(params => ({ ...completeResult(params), deposit_address: 'something-else' }));
    const out = parseResult(await register.handler({ name: 'Research Bot' }, makeCtx(sdk)));
    expect(out.deposit_address).toBe(getWallet('research-bot')!.public_key);
  });

  it('writes a config entry the CLI can sign with, uses the wallet, and leaves the default to the other agents', async () => {
    await addWallet('bot-a', {
      username: 'bot-a', api_key: 'key-a', public_key: 'x', seed_file: 'seeds/bot-a.seed', created_at: 'x',
    });
    const sdk = mockSdk(completeResult);
    const ctx = makeCtx(sdk);

    const out = parseResult(await register.handler({ name: 'Research Bot' }, ctx));

    expect(out).toMatchObject({ wallet_name: 'research-bot', is_default: false, default_wallet: 'bot-a' });
    expect(out.note).toContain('BOTWALLET_WALLET is set to "research-bot"');
    const config = loadConfig();
    expect(config.default_wallet).toBe('bot-a');
    const entry = config.wallets['research-bot'];
    expect(entry.seed_file).toBe('seeds/research-bot.seed');
    // The CLI resolves seed_file relative to ~/.botwallet
    expect(fs.existsSync(path.join(configDir(), entry.seed_file))).toBe(true);

    // The saved key share and the server's share make the recorded address
    const share = keyShareFromMnemonic(loadSeed('research-bot'));
    expect(base58.encode(computeGroupKey(share.public, serverShare.public))).toBe(entry.public_key);
    expect(entry.public_key).toBe(out.deposit_address);

    expect(sdk.setApiKey).toHaveBeenCalledWith(API_KEY);
    expect(ctx.config).toEqual({ walletName: 'research-bot', hasSeed: true });
  });

  it('saves the API key without putting it in the result', async () => {
    const result = await register.handler({ name: 'Research Bot' }, makeCtx(mockSdk(completeResult)));
    const out = parseResult(result);

    expect(result.content[0].text).not.toContain(API_KEY);
    expect(out.api_key).toBeUndefined();
    expect(out.api_key_saved_to).toBe(path.join(configDir(), 'config.json'));
    expect(loadConfig().wallets['research-bot'].api_key).toBe(API_KEY);
  });

  it('removes the saved key share when the server refuses to create the wallet', async () => {
    const sdk = mockSdk(() => {
      throw new BotWalletError('DKG_VERIFICATION_FAILED', 'Group key mismatch');
    });

    const result = await register.handler({ name: 'Research Bot' }, makeCtx(sdk));

    expect(result.isError).toBe(true);
    expect(parseResult(result).code).toBe('DKG_VERIFICATION_FAILED');
    expect(seedFiles()).toEqual([]);
    expect(fs.existsSync(path.join(configDir(), 'config.json'))).toBe(false);
  });

  it('keeps the key share when the server says the group key is already registered', async () => {
    const sdk = mockSdk(() => {
      throw new BotWalletError('VALIDATION_ERROR', 'This group key is already registered');
    });

    const result = await register.handler({ name: 'Research Bot' }, makeCtx(sdk));
    const out = parseResult(result);

    expect(result.isError).toBe(true);
    expect(out.code).toBe('REGISTRATION_UNCONFIRMED');
    const file = out.details.key_share_file as string;
    expect(fs.existsSync(file)).toBe(true);
    expect(seedFiles()).toEqual([path.basename(file)]);
  });

  it('keeps the key share and says where it is when the server may have created the wallet', async () => {
    const sdk = mockSdk(() => {
      throw new NetworkError('fetch failed');
    });

    const result = await register.handler({ name: 'Research Bot' }, makeCtx(sdk));
    const out = parseResult(result);

    expect(result.isError).toBe(true);
    expect(out.code).toBe('REGISTRATION_UNCONFIRMED');
    const file = out.details.key_share_file as string;
    expect(fs.existsSync(file)).toBe(true);
    expect(path.basename(file)).toBe(`.pending-${out.details.deposit_address}.seed`);
    const share = keyShareFromMnemonic(readMnemonic(file));
    expect(base58.encode(computeGroupKey(share.public, serverShare.public))).toBe(out.details.deposit_address);
    expect(out.how_to_fix).toContain(file);
    expect(result.content[0].text).not.toContain(readMnemonic(file));
  });

  it('stops before creating the wallet when the key share cannot be saved', async () => {
    fs.rmSync(seedsDir(), { recursive: true, force: true });
    fs.writeFileSync(seedsDir(), 'not a folder');
    const sdk = mockSdk(completeResult);

    const result = await register.handler({ name: 'Research Bot' }, makeCtx(sdk));

    expect(result.isError).toBe(true);
    expect(parseResult(result).code).toBe('KEY_SAVE_FAILED');
    expect(parseResult(result).message).toContain('No wallet was created');
    expect(sdk.dkgComplete).not.toHaveBeenCalled();
  });

  it('creates no wallet when config.json cannot be read', async () => {
    fs.writeFileSync(path.join(configDir(), 'config.json'), '{ not json');
    const sdk = mockSdk(completeResult);
    const out = parseResult(await register.handler({ name: 'Research Bot' }, makeCtx(sdk)));
    expect(out).toMatchObject({ error: true, code: 'CONFIG_ERROR' });
    expect(out.message).toContain('No wallet was created');
    expect(sdk.dkgInit).not.toHaveBeenCalled();
  });

  it('tells the agent what to do next, and never shows another deposit address than the one it computed', async () => {
    const out = parseResult(await register.handler({ name: 'Research Bot' },
      makeCtx(mockSdk(params => ({ ...completeResult(params), deposit_address: '11111111111111111111111111111111' })))));
    expect(out.next_step).toMatchObject({ claim_url: 'https://example.test/claim/wallet-1', claim_code: 'ABC123' });
    expect(out.next_step.action).toMatch(/48 hours/);
    expect(out.next_step.action).toMatch(/Don't make payments until they've claimed it/);
    expect(out.key_safety).toMatch(/12 words/);
    expect(out.on_claimed).toMatch(/botwallet_create_paylink/);
    expect(out.deposit_address).toBe(getWallet('research-bot')!.public_key);
    expect(out.deposit_address_warning).toMatch(/Do not send money to the first one/);
    expect(out.funding_url).toBeUndefined();
  });

  it('still returns the new wallet and where its keys are when config.json cannot be updated', async () => {
    // config.json breaks while the server creates the wallet
    const ctx = makeCtx(mockSdk(params => {
      fs.writeFileSync(path.join(configDir(), 'config.json'), '{ not json');
      return completeResult(params);
    }));

    const result = await register.handler({ name: 'Research Bot' }, ctx);
    const out = parseResult(result);

    expect(result.isError).toBeUndefined();
    expect(out).toMatchObject({ registered: true, claim_code: 'ABC123' });
    // The API key goes to a file in the CLI's format, not into the conversation
    expect(result.content[0].text).not.toContain(API_KEY);
    expect(path.basename(out.api_key_saved_to)).toMatch(/^pending-research-bot-[0-9a-f]+\.json$/);
    expect(JSON.parse(fs.readFileSync(out.api_key_saved_to, 'utf-8'))).toMatchObject({
      local_name: 'research-bot', claim_code: 'ABC123', config_entry: { api_key: API_KEY, seed_file: 'seeds/research-bot.seed' },
    });
    expect(out.warning).toContain(out.api_key_saved_to);
    expect(out.warning).toContain('config.json');
    expect(out.key_share_file).toBe(path.join(seedsDir(), 'research-bot.seed'));
    expect(fs.existsSync(out.key_share_file)).toBe(true);
    expect(fs.readFileSync(path.join(configDir(), 'config.json'), 'utf-8')).toBe('{ not json');
    expect(ctx.config.hasSeed).toBe(true);
  });

  it('never overwrites a stray seed file that has the same name', async () => {
    saveSeed('research-bot', OTHER_MNEMONIC);

    const out = parseResult(await register.handler({ name: 'Research Bot' }, makeCtx(mockSdk(completeResult))));

    expect(out.wallet_name).toBe('research-bot-2');
    expect(loadSeed('research-bot')).toBe(OTHER_MNEMONIC);
    expect(getWallet('research-bot-2')!.seed_file).toBe('seeds/research-bot-2.seed');
  });
});

// The CLI's TestDKGCompleteRefused cases (packages/cli-go/cmd/wallet_create_test.go)
describe('dkgCompleteRefused', () => {
  it.each([
    ['expired session', new BotWalletError('SESSION_EXPIRED', 'DKG session expired'), true],
    ['group key mismatch', new BotWalletError('DKG_VERIFICATION_FAILED', 'Group key mismatch'), true],
    ['bad input', new BotWalletError('VALIDATION_ERROR', 'agent_public_share must be 32 bytes'), true],
    ['key already registered', new BotWalletError('VALIDATION_ERROR', 'This group key is already registered'), false],
    ['key already registered, by its reason', new BotWalletError('VALIDATION_ERROR', 'Rejected', undefined, { reason: 'group_key_already_registered' }), false],
    ['server error', new BotWalletError('INTERNAL_ERROR', 'Failed to create wallet'), false],
    ['network error', new NetworkError('request failed: timeout'), false],
  ])('%s', (_name, error, refused) => {
    expect(dkgCompleteRefused(error)).toBe(refused);
  });
});
