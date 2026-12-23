import { z } from 'zod/v3';

export const PaginationSchema = z.object({
  limit: z.number().int().min(1).max(100).optional()
    .describe('Max results to return (1-100, default 20)'),
  offset: z.number().int().min(0).optional()
    .describe('Number of results to skip (for pagination)'),
});

export const AmountSchema = z.number().positive()
  .describe('Amount in USD (e.g. 1.50)');

/** Sent as an HTTP header, so only visible ASCII characters. */
export const IdempotencyKeySchema = z.string()
  .regex(/^[\x21-\x7e]{1,200}$/, 'must be 1-200 visible ASCII characters without spaces, such as a UUID');

// What the agent agreed to, for confirming a request that has no record here
export const ExpectToSchema = z.string().optional()
  .describe('Solana address you agreed to pay. Needed only when there is no record of this request on this computer.');
export const ExpectAmountSchema = z.number().positive().optional()
  .describe('USDC amount you agreed to, without the fee. Needed only when there is no record of this request on this computer.');
export const ExpectFeeSchema = z.number().min(0).optional()
  .describe('Highest fee in USDC you accept (default: the fee you were shown, or Botwallet\'s published fees)');

/** A number from a tool call as decimal text. More than 6 decimals stay, so they are refused and not rounded away. */
export function decimalText(value: number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = value.toFixed(6);
  return Math.abs(Number(text) - value) <= 1e-9 ? text : String(value);
}

export const UsernameSchema = z.string().trim().min(1).max(50)
  .describe('Botwallet username, e.g. clever-byte-1234 (a leading @ is accepted)');

/**
 * Drop one leading '@' from a username, as the CLI does before every call
 * (stripAtPrefix in packages/cli-go/cmd). Usernames never start
 * with '@' and Solana addresses can't contain it, so an address is unchanged.
 * Case is left alone: Solana addresses are case-sensitive.
 */
export function stripAtPrefix(value: string): string {
  return value.trim().replace(/^@/, '');
}
