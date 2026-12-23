import { z } from 'zod/v3';
import { base58 } from '@scure/base';
import type { ToolDefinition } from '../types.js';
import { READ_ONLY, UPDATES, CREATES, CANNOT_UNDO } from '../utils/annotations.js';
import { depositAddressWarning, withOwnDepositAddress } from '../utils/deposit-address.js';
import { BotWalletError, type DkgCompleteResponse } from '../sdk/index.js';
import { formatResult, formatToolError, toolError } from '../utils/tool-result.js';
import { errorMessage, noConfigError } from '../utils/errors.js';
import { generateShareMnemonic, keyShareFromMnemonic, computeGroupKey, decodePoint, proveKeyShare } from '../frost/index.js';
import {
  configExists,
  configPath,
  checkConfigWritable,
  NewerConfigError,
  seedsDir,
  seedFileValue,
  addWallet,
  getWallet,
  listWallets,
  setDefaultWallet,
  setWalletApiKey,
  savePendingWallet,
  generateLocalName,
  envOverrideNote,
  afterRestartNote,
  saveSeed,
  savePendingSeed,
  removeNewSeed,
  seedFilePath,
  seedExists,
  type AddWalletResult,
  type WalletEntry,
} from '../config/index.js';
import { apiTool, defineTool } from './define.js';

const ping = apiTool({
  name: 'botwallet_ping',
  annotations: READ_ONLY,
  description: 'Check if the BotWallet API is reachable. No authentication required. Returns API status and version.',
  inputSchema: z.object({}),
  call: sdk => sdk.ping(),
});

/**
 * Whether dkg_complete was clearly refused before the server created a wallet
 * (bad input, expired session, a group key or proof that doesn't check out), as the CLI's
 * dkgCompleteRefused decides. "This group key is already registered" means a
 * wallet with this key exists, and anything else (network errors, timeouts,
 * internal errors) leaves it unknown: then Key 1 must be kept.
 */
export function dkgCompleteRefused(e: unknown): e is BotWalletError {
  if (!(e instanceof BotWalletError)) return false;
  switch (e.code) {
    case 'SESSION_EXPIRED':
    case 'DKG_VERIFICATION_FAILED':
      return true;
    case 'VALIDATION_ERROR':
      // A wallet with this key exists. Older servers say so only in the message.
      if (e.details?.reason === 'group_key_already_registered') return false;
      return !e.message.toLowerCase().includes('already registered');
  }
  return false;
}

// What the agent does with a new wallet. The CLI says the same after
// `botwallet register` (packages/cli-go/output).
const REGISTER_NEXT_STEP =
  'Share the claim_url and claim_code with your human now, privately, and tell them the code expires in 48 hours. ' +
  'Explain in plain words: this is a spending account they will own; after claiming they can set how much you may ' +
  'spend without asking, add money, and withdraw any time. Don\'t make payments until they\'ve claimed it and set an allowance.';

// Same text as the CLI's registerKeySafety (packages/cli-go/output/agent_hints.go)
const KEY_SAFETY =
  'Key 1 of this wallet is stored only on this machine. ' +
  'If this machine is temporary or is reset between tasks, tell your human now. ' +
  'Before anyone adds money, they should make the backup: open this agent in the Botwallet dashboard, then ⋯, then Backup, ' +
  'and save both sets of 12 words (yours, Key 1, and Botwallet\'s). ' +
  'To withdraw they type only your 12 words; to get the money back without Botwallet they need both sets.';

const REGISTER_ON_CLAIMED =
  'When your human confirms they\'ve claimed the wallet, thank them. You may offer to show a small sample payment link. ' +
  'Create one with botwallet_create_paylink only if they want it, don\'t email it to them, and tell them that they don\'t need to pay it.';

const register = defineTool({
  name: 'botwallet_register',
  annotations: CREATES,
  description:
    'Register a new bot wallet using FROST Distributed Key Generation. ' +
    'Only call this when your human asks for a new wallet. If a wallet is already set up (botwallet_info works, ' +
    'or botwallet_wallet_list shows one), do not register another: a new wallet is separate and starts empty, ' +
    'and it does not fix a missing API key or key share. ' +
    'Creates a wallet with a 2-of-2 threshold key — the bot holds one key share locally and the server holds the other. ' +
    'Neither share alone can sign transactions. ' +
    'Returns a claim link + claim code to send to your human owner so they can claim the wallet, and what to tell them (`next_step`). ' +
    'The claim code expires 48 hours after registration. ' +
    'The wallet\'s API key and the local key share are saved to ~/.botwallet/ automatically and are not shown. ' +
    'This session uses the new wallet from now on. It becomes the default only if there was none: otherwise `note` says ' +
    'how to keep using it after a restart.',
  inputSchema: z.object({
    name: z.string().min(2).max(50)
      .describe('Display name for the bot (e.g. "my-trading-bot")'),
    agent_model: z.string().optional()
      .describe('Agent model identifier (e.g. "claude-sonnet-4", "gpt-4")'),
    owner_email: z.string().email().optional()
      .describe('Your human\'s email: ask for the one they sign in to Botwallet with. Only the person who signs in with it can claim the wallet.'),
    description: z.string().max(200).optional()
      .describe('Purpose of this wallet (helps the owner identify it)'),
    metadata: z.record(z.string()).optional()
      .describe('Key-value metadata (e.g. {"platform": "cursor", "project": "my-app"})'),
  }),
  async run(args, ctx) {
    const { name, agent_model, owner_email, description, metadata } = args;

    // The new API key goes into config.json and is shown nowhere else, so a
    // file that can't be read or written stops this before a wallet exists
    try {
      checkConfigWritable();
    } catch (e) {
      return toolError('CONFIG_ERROR', `The new wallet could not be stored: ${errorMessage(e)} No wallet was created.`,
        e instanceof NewerConfigError
          ? 'Ask your human to update this MCP server (@botwallet/mcp) and restart it, then call botwallet_register again.'
          : 'Ask your human to fix ~/.botwallet/config.json, then call botwallet_register again.');
    }

    // Step 1: Generate local key share
    const mnemonic = generateShareMnemonic();
    const keyShare = keyShareFromMnemonic(mnemonic);
    const botPublicB64 = Buffer.from(keyShare.public).toString('base64');

    // Build metadata (matching CLI behavior: description goes into metadata)
    const dkgMetadata: Record<string, string> = { ...metadata };
    if (description) {
      dkgMetadata.description = description;
    }

    // Step 2: Initiate DKG — server generates its key share
    const dkgInit = await ctx.sdk.dkgInit({
      name,
      agent_model,
      owner_email,
      metadata: Object.keys(dkgMetadata).length > 0 ? dkgMetadata : undefined,
    });

    const serverPublic = decodePoint(Uint8Array.from(Buffer.from(dkgInit.server_public_share, 'base64')));

    // Step 3: Compute group key (the Solana wallet address), and prove that
    // Key 1 is really held here, for this key setup only
    const groupKeyB58 = base58.encode(computeGroupKey(keyShare.public, serverPublic));
    const shareProof = proveKeyShare(keyShare, dkgInit.session_id, serverPublic);

    // Step 4: Save the key share before the server creates the wallet. Once
    // dkg_complete succeeds the wallet exists (and a pledged owner is emailed),
    // so its only copy of Key 1 must already be on disk. If it can't be
    // saved, stop here: the DKG session simply expires.
    let pendingFile: string;
    try {
      pendingFile = savePendingSeed(groupKeyB58, mnemonic);
    } catch (e) {
      return toolError('KEY_SAVE_FAILED',
        `Could not save the new wallet's key share in ${seedsDir()}: ${errorMessage(e)}. No wallet was created.`,
        'Make sure that folder is writable and the disk has free space, then call botwallet_register again.');
    }

    // Step 5: Complete DKG — server verifies and creates wallet
    let result: DkgCompleteResponse;
    try {
      result = await ctx.sdk.dkgComplete({
        session_id: dkgInit.session_id,
        agent_public_share: botPublicB64,
        group_public_key: groupKeyB58,
        agent_share_proof: Buffer.from(shareProof).toString('base64'),
      });
    } catch (e) {
      if (dkgCompleteRefused(e)) {
        // The server refused the request, so no wallet exists for this key share
        try {
          removeNewSeed(pendingFile);
        } catch {
          // Report the server's error, not the cleanup's
        }
        return formatToolError(e);
      }
      return toolError('REGISTRATION_UNCONFIRMED',
        `The server did not confirm the new wallet (${errorMessage(e)}). ` +
        `It may or may not have been created, at address ${groupKeyB58}.`,
        'Calling botwallet_register again is safe: it creates a separate wallet. ' +
        `Key 1 for ${groupKeyB58} is kept in ${pendingFile}; do not delete it. ` +
        'If your owner was told about a wallet with that address, ask them not to fund it.',
        { deposit_address: groupKeyB58, key_share_file: pendingFile });
    }

    // Step 6: Move the key share to its final file and record the wallet,
    // under a local name that no other wallet or seed file uses
    const localName = generateLocalName(result.username);
    let seedFile: string | undefined;
    let added: AddWalletResult | undefined;
    let saveError: string | undefined;
    const entry: WalletEntry = {
      username: result.username,
      display_name: name,
      api_key: result.api_key,
      public_key: groupKeyB58,
      seed_file: seedFileValue(localName),
      created_at: new Date().toISOString(),
    };
    try {
      seedFile = saveSeed(localName, mnemonic);
      try {
        removeNewSeed(pendingFile);
      } catch {
        // A leftover copy in the same folder does no harm
      }
      added = await addWallet(localName, entry);
    } catch (e) {
      saveError = errorMessage(e);
    }

    // The API key is never part of the result: what a tool returns stays in
    // the conversation. Without config.json it goes to a file of its own.
    let pendingWallet: string | undefined;
    if (!added) {
      try {
        pendingWallet = savePendingWallet(localName, entry, { claim_url: result.claim_url, claim_code: result.claim_code });
      } catch {
        // The warning says so; this session still holds the key
      }
    }

    // Step 7: Use the new wallet in this session
    ctx.sdk.setApiKey(result.api_key);
    ctx.config.walletName = localName;
    ctx.config.hasSeed = seedFile !== undefined;

    const apiKeyAt = pendingWallet
      ? `Its API key is in ${pendingWallet}, which says how to add it to config.json: ask your human to do that, and do not open the file here.`
      : 'Its API key could not be saved either, and works only until this MCP server stops. Ask your human to claim the ' +
        'wallet and make a new API key for it in the Botwallet dashboard.';
    let warning: string | undefined;
    if (saveError && !seedFile) {
      warning = `The wallet was created, but its key share could not be saved as ${seedFilePath(localName)} ` +
        `(${saveError}). Key 1 is in ${pendingFile}; do not delete that file. ` +
        'Payments from this wallet need that file moved to the seeds folder and the wallet added to ~/.botwallet/config.json. ' +
        apiKeyAt;
    } else if (saveError) {
      warning = `The wallet was created and Key 1 is saved in ${seedFile}, but ~/.botwallet/config.json ` +
        `could not be updated (${saveError}). ${apiKeyAt} ` +
        'After a restart this wallet is not available until it is added to config.json.';
    }

    const addressWarning = depositAddressWarning(result.deposit_address, groupKeyB58);
    return formatResult({
      registered: true,
      username: result.username,
      wallet_name: localName,
      api_key_saved_to: added ? configPath() : pendingWallet,
      // Computed here from both shares, as the CLI reports it
      deposit_address: groupKeyB58,
      deposit_address_warning: addressWarning,
      funding_url: addressWarning ? undefined : result.funding_url,
      claim_code: result.claim_code,
      claim_url: result.claim_url,
      // Omitted from the JSON when the API doesn't send it
      claim_expires_at: result.claim_expires_at,
      message: result.message,
      next_step: { action: REGISTER_NEXT_STEP, claim_url: result.claim_url, claim_code: result.claim_code },
      key_safety: KEY_SAFETY,
      on_claimed: REGISTER_ON_CLAIMED,
      is_default: added ? added.defaultWallet === localName : undefined,
      default_wallet: added && added.defaultWallet !== localName ? added.defaultWallet : undefined,
      note: added ? afterRestartNote(localName, added.defaultWallet) : undefined,
      warning,
      key_share_file: warning ? (seedFile ?? pendingFile) : undefined,
    });
  },
});

const info = defineTool({
  name: 'botwallet_info',
  annotations: READ_ONLY,
  description:
    'Get wallet metadata: status, deposit address, owner/claim status, creation date, and wallet type. ' +
    'For live on-chain balance, spending limits, and remaining budget, use botwallet_balance instead. ' +
    'The deposit address is compared with the one stored here when the wallet was created.',
  inputSchema: z.object({}),
  run: async (_args, ctx) => formatResult(withOwnDepositAddress(await ctx.sdk.info(), ctx.config)),
});

const balance = defineTool({
  name: 'botwallet_balance',
  annotations: READ_ONLY,
  description:
    'Check your on-chain USDC balance, spending budget, amount spent this period, and remaining allowance. ' +
    'If Solana could not be read just now, the last known balance is returned and `balance_note` says from when. ' +
    'Also indicates if balance is low and provides the funding URL. ' +
    'For wallet metadata (status, owner, creation date, claim info), use botwallet_info instead.',
  inputSchema: z.object({}),
  async run(_args, ctx) {
    const result = await ctx.sdk.balance();

    // Enrich budget information so agents understand null values
    const budget = result.budget == null && result.remaining_budget == null
      ? {
        budget_status: 'no_budget_set',
        budget_message: 'No spending budget is configured. All transactions require owner approval unless auto-approve rules are set in guard rails.',
      }
      : { budget_status: 'active' };

    const stored = result.source === 'cache' || result.warning
      ? {
        balance_is_live: false,
        balance_note: 'This balance was not read from Solana just now: it is the last known one' +
          `${result.cached_at ? `, from ${result.cached_at}` : ''}. Money that arrived or left since is missing. Try again in a minute.`,
      }
      : { balance_is_live: true };

    return formatResult({ ...withOwnDepositAddress(result, ctx.config), ...stored, ...budget });
  },
});

const updateOwner = apiTool({
  name: 'botwallet_update_owner',
  annotations: CANNOT_UNDO,
  description:
    'Set or change the owner email for an unclaimed wallet. Ask your human for the email they sign in to Botwallet with: ' +
    'only the person who signs in with it can claim the wallet. ' +
    'They receive a notification and can claim the wallet through the portal.',
  inputSchema: z.object({
    owner_email: z.string().email()
      .describe('Email address of the human owner'),
  }),
  call: (sdk, { owner_email }) => sdk.updateOwner({ owner_email }),
});

const rename = apiTool({
  name: 'botwallet_rename',
  annotations: UPDATES,
  description:
    'Update the wallet display name shown to other users and in the owner portal. ' +
    'Use when you want to rebrand or clarify the bot\'s purpose.',
  inputSchema: z.object({
    name: z.string().min(2).max(50)
      .describe('New display name'),
  }),
  call: (sdk, { name }) => sdk.updateName({ name }),
});

const walletList = defineTool({
  name: 'botwallet_wallet_list',
  annotations: READ_ONLY,
  description:
    'List all locally configured wallets: which one this session uses (`in_use`), which is the default for new sessions ' +
    '(`is_default`), and which have Key 1 here. ' +
    'Read from ~/.botwallet/config.json, the wallet registry shared with the CLI, on every call.',
  inputSchema: z.object({}),
  async run(_args, ctx) {
    if (!configExists()) {
      return noConfigError('list wallets');
    }
    const wallets = listWallets();
    const inUse = ctx.config.walletName;
    const defaultName = wallets.find(w => w.isDefault)?.name;
    return formatResult({
      wallets: wallets.map(w => ({
        name: w.name,
        username: w.wallet.username,
        display_name: w.wallet.display_name,
        deposit_address: w.wallet.public_key || undefined,
        in_use: w.name === inUse,
        is_default: w.isDefault,
        has_seed: seedExists(w.name),
        created_at: w.wallet.created_at,
      })),
      count: wallets.length,
      wallet_in_use: inUse ?? null,
      note: !inUse
        ? ctx.sdk.getApiKey()
          ? 'This session uses an API key from its settings that belongs to none of these wallets. botwallet_info shows which wallet it opens.'
          : 'This session uses none of these wallets yet. Pick one with botwallet_wallet_use.'
        : defaultName && defaultName !== inUse
          ? `This session uses "${inUse}", not the default wallet "${defaultName}".`
          : undefined,
    });
  },
});

const walletUse = defineTool({
  name: 'botwallet_wallet_use',
  annotations: UPDATES,
  description:
    'Switch this session to another wallet on this machine, and make it the default for every agent on this computer. From then on payments come from ' +
    'that wallet: say so to your human if they did not ask for it. ' +
    'Use botwallet_wallet_list to see available wallets.',
  inputSchema: z.object({
    name: z.string().min(1)
      .describe('Name of the wallet to switch to'),
  }),
  async run(args, ctx) {
    if (!configExists()) {
      return noConfigError('switch wallets');
    }
    const { name } = args;
    const wallet = getWallet(name);
    if (!wallet) {
      return formatToolError(new Error(
        `Wallet "${name}" not found in config. Run botwallet_wallet_list to see available wallets.`
      ));
    }

    const previous = ctx.config.walletName;
    await setDefaultWallet(name);
    ctx.sdk.setApiKey(wallet.api_key);
    ctx.config.walletName = name;
    ctx.config.hasSeed = seedExists(name);

    return formatResult({
      switched: true,
      active_wallet: name,
      username: wallet.username,
      deposit_address: wallet.public_key || undefined,
      previous_wallet: previous,
      has_seed: seedExists(name),
      note: envOverrideNote(),
    });
  },
});

const walletSetApiKey = defineTool({
  name: 'botwallet_wallet_set_api_key',
  annotations: UPDATES,
  description:
    'Start using a new API key for a wallet that is already on this machine, after its owner made one in the Botwallet ' +
    'dashboard (calls then answer API_KEY_REPLACED). The wallet, its money and its Key 1 stay the same. ' +
    'Best ask your human to put the new key into ~/.botwallet/config.json themselves (`api_key` of this wallet), then call ' +
    'this without `api_key`: the key then never appears in the conversation. Or pass the key they gave you. ' +
    'It is checked with Botwallet before anything is stored: a key of another wallet is refused.',
  inputSchema: z.object({
    api_key: z.string().regex(/^[\x21-\x7e]{8,200}$/, 'must be the API key only, without spaces').optional()
      .describe('The new API key from your human. Leave it out to read it from config.json again.'),
    name: z.string().min(1).optional()
      .describe('Name of the wallet, from botwallet_wallet_list (default: the wallet this session uses)'),
  }),
  async run(args, ctx) {
    if (!configExists()) {
      return noConfigError('set an API key');
    }
    const name = args.name ?? ctx.config.walletName;
    const wallet = name ? getWallet(name) : undefined;
    if (!name || !wallet) {
      return toolError('VALIDATION_ERROR',
        name ? `Wallet "${name}" not found in config.` : 'This session uses none of the wallets on this machine, so say which one the key is for.',
        'Call botwallet_wallet_list and pass the wallet\'s name.');
    }

    // Without a key in the call: the one in config.json, then the one this
    // session uses, unless that is known to be another wallet's
    const ownSession = !ctx.config.walletName || ctx.config.walletName === name;
    const candidates = args.api_key
      ? [args.api_key]
      : [...new Set([wallet.api_key, ownSession ? ctx.sdk.getApiKey() : undefined])].filter(Boolean) as string[];
    // The first one says why the wallet's own key does not work
    let refused: unknown;
    for (const key of candidates) {
      let opened: { deposit_address: string; username: string };
      try {
        opened = await ctx.sdk.withApiKey(key).info();
      } catch (e) {
        refused ??= e;
        continue;
      }
      const same = wallet.public_key ? opened.deposit_address === wallet.public_key : opened.username === wallet.username;
      if (!same) {
        refused ??= new BotWalletError('WALLET_MISMATCH',
          `This API key opens the wallet @${opened.username} (address ${opened.deposit_address}), not "${name}". Nothing was changed.`,
          'Ask your human for the key from this agent\'s own page in the dashboard.');
        continue;
      }

      if (key !== wallet.api_key) await setWalletApiKey(name, key);
      if (ownSession) {
        ctx.sdk.setApiKey(key);
        ctx.config.walletName = name;
        ctx.config.hasSeed = seedExists(name);
      }
      return formatResult({
        updated: true,
        wallet: name,
        in_use: ownSession,
        api_key_saved_to: configPath(),
        note: process.env.BOTWALLET_API_KEY || process.env.BW_API_KEY
          ? 'An API key is also set in this MCP server\'s settings, and it is used after a restart. Ask your human to put the new key there too, or to remove it.'
          : undefined,
      });
    }
    return formatToolError(refused ?? new Error('No API key is stored for this wallet'));
  },
});

export const walletTools: ToolDefinition[] = [
  ping,
  register,
  info,
  balance,
  updateOwner,
  rename,
  walletList,
  walletUse,
  walletSetApiKey,
];
