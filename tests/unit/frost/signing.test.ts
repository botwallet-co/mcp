// frostSignAndSubmit / frostSignForX402 against a fake server holding Key 2:
// Key 1 signs only after the group key and the transaction check out, and a
// lost answer after the partial signature was sent is reported as unknown.

import { describe, it, expect } from 'vitest';
import {
  frostSignAndSubmit,
  frostSignForX402,
  SigningCancelledError,
  SubmitOutcomeUnknownError,
  type SigningCheck,
} from '../../../src/frost/index.js';
import { TransactionCheckError } from '../../../src/solana/index.js';
import { BotWalletError, NetworkError, TimeoutError, type BotWallet } from '../../../src/sdk/index.js';
import { FakeSigner } from '../../helpers/fake-signer.js';
import { OTHER_MNEMONIC, TEST_MNEMONIC } from '../../helpers/harness.js';
import { buildServerTransfer, testAddress } from '../../helpers/solana-messages.js';

const RECIPIENT = testAddress('recipient');
const TX = 'tx-1';

function setup(messageOverrides: { amount?: bigint; toWallet?: string; wallet?: string } = {}, mnemonic = TEST_MNEMONIC) {
  const signer = new FakeSigner(mnemonic);
  const message = buildServerTransfer({
    feePayer: testAddress('fee-payer'),
    wallet: messageOverrides.wallet ?? signer.walletAddress,
    toWallet: messageOverrides.toWallet ?? RECIPIENT,
    feeCollection: testAddress('fee-collection'),
    amount: messageOverrides.amount ?? 5_000_000n,
    fee: 50_000n,
  });
  const messageB64 = signer.storeMessage(TX, message);
  const sdk = signer.sdkMethods();
  const check: SigningCheck = {
    walletAddress: signer.walletAddress,
    transfer: { network: 'mainnet-beta', amount: 5_000_000n, recipient: RECIPIENT, maxFee: 50_000n },
  };
  return { signer, sdk, messageB64, check, wallet: sdk as unknown as BotWallet };
}

describe('frostSignAndSubmit', () => {
  it('signs the agreed transfer; the aggregated signature is valid for the wallet', async () => {
    const { signer, sdk, wallet, messageB64, check } = setup();
    const result = await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check);
    expect(result.paid).toBe(true);
    expect(sdk.frostSignComplete).toHaveBeenCalledTimes(1);
    expect(signer.completed).toHaveLength(1);
  });

  it('signs when config.json has no address, checking the message against the group key', async () => {
    const { signer, wallet, messageB64, check } = setup();
    await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, { ...check, walletAddress: undefined });
    expect(signer.completed).toHaveLength(1);
  });

  it('a call cancelled before Key 1 signs signs nothing', async () => {
    const { sdk, wallet, messageB64, check } = setup();
    const call = new AbortController();
    const init = sdk.frostSignInit.getMockImplementation()!;
    sdk.frostSignInit.mockImplementationOnce(async (p) => {
      const answer = await init(p);
      call.abort(); // while the server answers round 1
      return answer;
    });
    await expect(frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, { ...check, signal: call.signal }))
      .rejects.toBeInstanceOf(SigningCancelledError);
    expect(sdk.frostSignComplete).not.toHaveBeenCalled();
    // Cancelled while it waits for its turn: the server isn't even asked
    await expect(frostSignForX402(wallet, TEST_MNEMONIC, TX, messageB64, { ...check, signal: call.signal }))
      .rejects.toBeInstanceOf(SigningCancelledError);
    expect(sdk.frostSignInit).toHaveBeenCalledTimes(1);
  });

  it('runs the rounds of one wallet one at a time, also after one that failed', async () => {
    const { signer, sdk, wallet, messageB64, check } = setup();
    let open = 0;
    let mostOpen = 0;
    sdk.frostSignInit.mockImplementation(async (p) => {
      mostOpen = Math.max(mostOpen, ++open);
      await new Promise(resolve => setTimeout(resolve, 5));
      open--;
      if (sdk.frostSignInit.mock.calls.length === 1) throw new NetworkError('socket hang up');
      return signer.frostSignInit(p);
    });

    const results = await Promise.allSettled(
      [1, 2, 3, 4].map(() => frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check)));

    expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect(mostOpen).toBe(1);
    expect(signer.completed).toHaveLength(3);
  });

  it('does not hold up another wallet, nor the next round while Solana confirms', async () => {
    const first = setup();
    first.sdk.frostSignComplete.mockImplementationOnce(() => new Promise(() => {}));
    void frostSignAndSubmit(first.wallet, TEST_MNEMONIC, TX, first.messageB64, first.check);
    // The same wallet again: the first round has its partial signature, so this one goes ahead
    await frostSignAndSubmit(first.wallet, TEST_MNEMONIC, TX, first.messageB64, first.check);
    expect(first.signer.completed).toHaveLength(1);

    let giveUp = (_: Error) => {};
    first.sdk.frostSignInit.mockImplementationOnce(() => new Promise((_, reject) => { giveUp = reject; }));
    const waiting = frostSignAndSubmit(first.wallet, TEST_MNEMONIC, TX, first.messageB64, first.check);
    const other = setup({}, OTHER_MNEMONIC);
    await frostSignAndSubmit(other.wallet, OTHER_MNEMONIC, TX, other.messageB64, other.check);
    expect(other.signer.completed).toHaveLength(1);
    giveUp(new NetworkError('timed out'));
    await expect(waiting).rejects.toThrow();
  });

  it('refuses a server nonce commitment of small order', async () => {
    const { signer, sdk, wallet, messageB64, check } = setup();
    const identity = new Uint8Array(32);
    identity[0] = 1;
    sdk.frostSignInit.mockImplementationOnce(async (p) => ({
      ...signer.frostSignInit(p), server_nonce_commitment: Buffer.from(identity).toString('base64'),
    }));
    await expect(frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check)).rejects.toThrow(/small order/);
    expect(sdk.frostSignComplete).not.toHaveBeenCalled();
  });

  it('refuses a group key that is not this wallet', async () => {
    const { sdk, wallet, messageB64, check } = setup();
    const err = await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, {
      ...check,
      walletAddress: testAddress('another-wallet'),
    }).catch(e => e);
    expect(err).toBeInstanceOf(TransactionCheckError);
    expect(err.code).toBe('WALLET_MISMATCH');
    expect(sdk.frostSignComplete).not.toHaveBeenCalled();
  });

  it('refuses a transaction for more than agreed, before any partial signature is sent', async () => {
    const { sdk, wallet, messageB64, check } = setup({ amount: 500_000_000n });
    const err = await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check).catch(e => e);
    expect(err).toBeInstanceOf(TransactionCheckError);
    expect(err.code).toBe('TRANSACTION_MISMATCH');
    expect(sdk.frostSignComplete).not.toHaveBeenCalled();
  });

  it('refuses a transaction to someone else', async () => {
    const { sdk, wallet, messageB64, check } = setup({ toWallet: testAddress('attacker') });
    await expect(frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check)).rejects.toBeInstanceOf(TransactionCheckError);
    expect(sdk.frostSignComplete).not.toHaveBeenCalled();
  });

  it('refuses a message that is not valid base64, before the signing round starts', async () => {
    const { sdk, wallet, check } = setup();
    await expect(frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, 'not base64!', check)).rejects.toThrow();
    expect(sdk.frostSignInit).not.toHaveBeenCalled();
  });

  it('refuses when the stored message differs from the one checked', async () => {
    const { signer, sdk, wallet, messageB64, check } = setup();
    signer.storeMessage(TX, buildServerTransfer({
      feePayer: testAddress('fee-payer'),
      wallet: signer.walletAddress,
      toWallet: testAddress('attacker'),
      feeCollection: testAddress('fee-collection'),
      amount: 5_000_000n,
      fee: 50_000n,
    }));
    const err = await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check).catch(e => e);
    expect(err).toBeInstanceOf(TransactionCheckError);
    expect(err.message).toMatch(/changed/);
    expect(sdk.frostSignComplete).not.toHaveBeenCalled();
  });

  it('reports a timeout or lost connection after the partial signature as an unknown outcome', async () => {
    for (const failure of [new TimeoutError(30000), new NetworkError('socket hang up'), new Error('boom'),
      new BotWalletError('INTERNAL_ERROR', 'Failed to update')]) {
      const { sdk, wallet, messageB64, check } = setup();
      sdk.frostSignComplete.mockRejectedValueOnce(failure);
      const err = await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check).catch(e => e);
      expect(err).toBeInstanceOf(SubmitOutcomeUnknownError);
    }
  });

  it('passes on answers that mean nothing was sent', async () => {
    for (const code of ['SESSION_EXPIRED', 'INVALID_PARTIAL_SIG', 'WALLET_SUSPENDED']) {
      const { sdk, wallet, messageB64, check } = setup();
      sdk.frostSignComplete.mockRejectedValueOnce(new BotWalletError(code, 'no'));
      const err = await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check).catch(e => e);
      expect(err).toBeInstanceOf(BotWalletError);
      expect(err).not.toBeInstanceOf(SubmitOutcomeUnknownError);
      expect(err.code).toBe(code);
    }
  });

  it('passes on answers that say the transaction was sent, confirmed or not yet', async () => {
    for (const code of ['SUBMISSION_UNCONFIRMED', 'ALREADY_COMPLETED']) {
      const { sdk, wallet, messageB64, check } = setup();
      sdk.frostSignComplete.mockRejectedValueOnce(new BotWalletError(code, 'sent', undefined,
        { transaction_id: TX, solana_signature: 'sig' }));
      const err = await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check).catch(e => e);
      expect(err).toBeInstanceOf(BotWalletError);
      expect(err).not.toBeInstanceOf(SubmitOutcomeUnknownError);
      expect(err.code).toBe(code);
      expect(err.details).toMatchObject({ solana_signature: 'sig' });
    }
  });

  it('passes on TRANSACTION_FAILED when Solana turned the transaction down before taking it', async () => {
    const answers: Array<[string, string | undefined]> = [
      ['Transaction simulation failed: Blockhash not found', 'The FROST signature may be invalid or the transaction expired. Create a new payment.'],
      ['Transaction signature verification failure', undefined],
      ['The transaction expired before it reached the chain', 'Nothing was sent, so no money moved. Create a new payment if you still need it.'],
    ];
    for (const [message, howToFix] of answers) {
      const { sdk, wallet, messageB64, check } = setup();
      sdk.frostSignComplete.mockRejectedValueOnce(new BotWalletError('TRANSACTION_FAILED', message, howToFix));
      const err = await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check).catch(e => e);
      expect(err).toBeInstanceOf(BotWalletError);
      expect(err).not.toBeInstanceOf(SubmitOutcomeUnknownError);
      expect(err.code).toBe('TRANSACTION_FAILED');
    }
  });

  it('reports other TRANSACTION_FAILED answers as unknown, since the transaction may have been sent', async () => {
    // Older servers also mark the payment failed when the request to Solana breaks off
    for (const message of [
      'error sending request for url: connection closed before message completed',
      'Unexpected end of JSON input',
      'Transaction simulation failed: This transaction has already been processed',
    ]) {
      const { sdk, wallet, messageB64, check } = setup();
      sdk.frostSignComplete.mockRejectedValueOnce(new BotWalletError('TRANSACTION_FAILED', message,
        'The FROST signature may be invalid or the transaction expired. Create a new payment.'));
      const err = await frostSignAndSubmit(wallet, TEST_MNEMONIC, TX, messageB64, check).catch(e => e);
      expect(err).toBeInstanceOf(SubmitOutcomeUnknownError);
      expect(err.markedFailed).toBe(true);
    }
  });
});

describe('frostSignForX402', () => {
  it('runs the same checks before signing', async () => {
    const { sdk, wallet, messageB64, check } = setup({ amount: 6_000_000n });
    await expect(frostSignForX402(wallet, TEST_MNEMONIC, TX, messageB64, check))
      .rejects.toBeInstanceOf(TransactionCheckError);
    expect(sdk.x402SignComplete).not.toHaveBeenCalled();
  });

  it('signs the agreed API payment', async () => {
    const { signer, wallet, messageB64, check } = setup();
    const result = await frostSignForX402(wallet, TEST_MNEMONIC, TX, messageB64, check);
    expect(result.signed_transaction).toBeTruthy();
    expect(signer.completed).toHaveLength(1);
  });
});
