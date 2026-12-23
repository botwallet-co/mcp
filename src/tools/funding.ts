import { z } from 'zod/v3';
import type { ToolDefinition } from '../types.js';
import { READ_ONLY, CREATES } from '../utils/annotations.js';
import { AmountSchema, PaginationSchema } from '../utils/schemas.js';
import { depositAddressWarning, ownAddress } from '../utils/deposit-address.js';
import { formatResult, toolError } from '../utils/tool-result.js';
import { apiTool, defineTool } from './define.js';

const getDepositAddress = defineTool({
  name: 'botwallet_get_deposit_address',
  annotations: READ_ONLY,
  description:
    'Get your USDC deposit address on Solana. Anyone can send USDC to this address to fund your wallet. ' +
    'Also returns a funding URL for the owner portal. The address is compared with the one stored here when the wallet was ' +
    'created: if they differ, neither is returned as safe to use.',
  inputSchema: z.object({}),
  async run(_args, ctx) {
    const own = ownAddress(ctx.config);
    const result = await ctx.sdk.getDepositAddress();
    const warning = depositAddressWarning(result.deposit_address, own);
    if (warning) {
      return toolError('DEPOSIT_ADDRESS_MISMATCH', warning, 'Do not deposit or share an address until this is cleared up.');
    }
    return formatResult(result);
  },
});

const requestFunds = apiTool({
  name: 'botwallet_request_funds',
  annotations: CREATES,
  description:
    'Request funds from your human owner. Sends a notification with the amount and reason. ' +
    'Use this when your balance is too low to complete a task.',
  inputSchema: z.object({
    amount: AmountSchema.describe('Amount to request in USD'),
    reason: z.string().min(1).max(500)
      .describe('Why you need the funds (shown to owner)'),
  }),
  call: (sdk, { amount, reason }) => sdk.requestFunds({ amount, reason }),
});

const listFundRequests = apiTool({
  name: 'botwallet_list_fund_requests',
  annotations: READ_ONLY,
  description: 'List your fund requests with status (pending, funded, dismissed). Supports pagination.',
  // Status values must match ListFundRequestsParams['status']: tsc checks it at the call below
  inputSchema: PaginationSchema.extend({
    status: z.enum(['pending', 'funded', 'dismissed', 'all']).optional()
      .describe('Filter by status (default: all)'),
  }),
  call: (sdk, args) => sdk.listFundRequests(args),
});

export const fundingTools: ToolDefinition[] = [
  getDepositAddress,
  requestFunds,
  listFundRequests,
];
