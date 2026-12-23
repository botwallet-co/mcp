// Signing rounds of one Key 1, one at a time.
//
// Tool calls run concurrently, so several payments of one wallet can be signed
// at once. Each round waits for the one before it: a new nonce commitment is
// sent only after the partial signature of the previous round is computed (or
// that round was given up). Rounds of different wallets don't wait for each
// other. Sending a partial signature and waiting for Solana happen outside.
//
// tools/x402.ts uses the same queue for the identical probes of one wallet.

const lastRound = new Map<string, Promise<unknown>>();

/** Run `round` once every earlier round of the same key has ended. */
export async function inTurn<T>(key: string, round: () => Promise<T>): Promise<T> {
  const previous = lastRound.get(key) ?? Promise.resolve();
  const mine = previous.then(round);
  // The next round follows this one whether it signs or fails
  const settled = mine.then(() => undefined, () => undefined);
  lastRound.set(key, settled);
  try {
    return await mine;
  } finally {
    if (lastRound.get(key) === settled) lastRound.delete(key);
  }
}
