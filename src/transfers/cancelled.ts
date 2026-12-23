// Tool calls the MCP client cancelled, or stopped waiting for (its timeout
// cancels too), so nobody reads their result.
//
// Before Key 1 signs, stopping costs nothing: nothing is signed, and a request
// this call created is cancelled, so it neither waits for the owner nor counts
// against the limits. Once Key 1 signed, the call finishes, and its result is
// kept for the next identical call: the agent often repeats a call it got no
// answer to, and must get that answer instead of paying again.

import type { ToolContext, ToolResult } from '../types.js';
import { errorResult, formatResult } from '../utils/tool-result.js';
import { forgetAgreement } from './agreement.js';
import type { TransferRef } from './results.js';

/** The result of a call that was cancelled before Key 1 signed. */
export async function cancelledError(
  ctx: ToolContext,
  noun: string,
  id: string | undefined,
  ref: TransferRef,
  createdHere: boolean,
  confirmTool: string,
): Promise<ToolResult> {
  let withdrawn = false;
  if (id && createdHere) {
    try {
      await ctx.sdk.cancelPayment({ transaction_id: id });
      withdrawn = true;
      await forgetAgreement(id);
    } catch {
      // Best effort: it expires by itself, and nothing sends it without Key 1
    }
  }
  return errorResult({
    error: true,
    code: 'CANCELLED',
    message: `This call was cancelled before Key 1 signed the ${noun}. Nothing was sent.`,
    sent: false,
    ...ref,
    how_to_fix: withdrawn || !id
      ? `The ${noun} is cancelled. Start it again only if it is still wanted.`
      : `The ${noun} is still open: finish it with ${confirmTool}, or cancel it with botwallet_cancel_payment.`,
  });
}

const KEEP_MS = 10 * 60 * 1000;

interface Call {
  signal?: AbortSignal;
  result: Promise<ToolResult>;
  finishedAt?: number;
}

const calls = new Map<string, Call>();

/** True when money may have moved, or it isn't known whether a payment exists. */
function worthKeeping(result: ToolResult): boolean {
  const payload = JSON.parse(result.content[0].text) as Record<string, unknown>;
  return payload.paid === true || payload.sent === true || payload.success !== undefined || payload.code === 'OUTCOME_UNKNOWN';
}

function withNote(result: ToolResult): ToolResult {
  return {
    ...result,
    ...formatResult({
      from_earlier_call: true,
      earlier_call_note: 'An identical call shortly before this one was cancelled or timed out while it was being ' +
        'carried out. This is its result. Nothing new was paid. To pay the same again on purpose, repeat the call.',
      ...JSON.parse(result.content[0].text) as Record<string, unknown>,
    }),
  };
}

/**
 * Run a tool call that can move money. `key` says which calls are identical.
 * When an earlier identical call was cancelled after Key 1 signed (or is
 * still finishing), its result is returned instead, once.
 */
export async function orEarlierResult(
  key: string,
  signal: AbortSignal | undefined,
  run: () => Promise<ToolResult>,
): Promise<ToolResult> {
  for (const [name, call] of calls) {
    if (call.finishedAt !== undefined && Date.now() - call.finishedAt > KEEP_MS) calls.delete(name);
  }

  const earlier = calls.get(key);
  if (earlier?.signal?.aborted) {
    const result = await earlier.result.catch(() => undefined);
    // Another repeat may have taken it while this one waited
    if (calls.get(key) === earlier) {
      calls.delete(key);
      if (result && worthKeeping(result)) return withNote(result);
    }
  }

  // An identical call still under way keeps its place: its result may be needed
  if (calls.has(key)) return run();
  const call: Call = { signal, result: run() };
  calls.set(key, call);
  try {
    const result = await call.result;
    call.finishedAt = Date.now();
    return result;
  } finally {
    const kept = signal?.aborted && call.finishedAt !== undefined && worthKeeping(await call.result);
    if (!kept && calls.get(key) === call) calls.delete(key);
  }
}
