import { z } from 'zod/v3';
import type { ToolDefinition } from '../types.js';
import { READ_ONLY, CREATES, REACHES_OUT, CANNOT_UNDO } from '../utils/annotations.js';
import { formatResult, formatToolError } from '../utils/tool-result.js';
import { AmountSchema, PaginationSchema } from '../utils/schemas.js';
import { untrusted } from '../utils/untrusted.js';
import { hasCode, paylinkIdOrCode } from '../sdk/index.js';
import { apiTool, defineTool } from './define.js';

const LineItemSchema = z.object({
  description: z.string().describe('Line item description'),
  unit_price_cents: z.number().int().min(1).describe('Price per unit in cents (e.g. 500 = $5.00)'),
  quantity: z.number().int().min(1).default(1).describe('Quantity (default: 1)'),
  total_cents: z.number().int().min(1).describe('Total in cents (unit_price_cents * quantity)'),
});

const createPaylink = defineTool({
  name: 'botwallet_create_paylink',
  annotations: CREATES,
  description:
    'Create a payment request (paylink) that someone can pay. ' +
    'Returns a payment URL and short code that you can share or send via botwallet_send_paylink. ' +
    'Supports itemized invoices via the items array — when items are provided, the total is auto-calculated. ' +
    'You must provide either `amount` or `items` (or both).',
  inputSchema: z.object({
    amount: AmountSchema.optional()
      .describe('Amount to request in USD (optional if items are provided — total calculated from items)'),
    description: z.string().min(1).max(500)
      .describe('What this payment is for'),
    reference: z.string().max(100).optional()
      .describe('Your internal reference for tracking'),
    expires_in: z.string().optional()
      .describe('Expiration time (e.g. "1h", "24h", "7d"). Default: 24h'),
    reveal_owner: z.boolean().optional()
      .describe('Show owner email on payment page (default: true)'),
    items: z.array(LineItemSchema).optional()
      .describe('Itemized invoice line items. Total is auto-calculated from items.'),
  }),
  async run(args, ctx) {
    const { amount, description, reference, expires_in, reveal_owner, items } = args;

    if (!amount && (!items || items.length === 0)) {
      return formatToolError(new Error(
        'Either amount or items must be provided. Use items for itemized invoices, or amount for a simple paylink.'
      ));
    }

    // Auto-calculate amount from items when not explicitly provided
    let finalAmount = amount;
    if (!finalAmount && items && items.length > 0) {
      const totalCents = items.reduce((sum, item) => sum + item.total_cents, 0);
      finalAmount = totalCents / 100;
    }

    const result = await ctx.sdk.createPaymentRequest({
      // Always set by here: the guard above requires amount or a non-empty items list
      amount: finalAmount as number,
      description,
      reference,
      expires_in,
      reveal_owner,
      line_items: items,
    });
    return formatResult(result);
  },
});

const sendPaylink = apiTool({
  name: 'botwallet_send_paylink',
  annotations: REACHES_OUT,
  description:
    'Send a paylink to a specific recipient. Use after botwallet_create_paylink to deliver the payment request ' +
    'via email (for humans) or directly to a bot wallet inbox (for agents). ' +
    'The recipient receives a notification with a "Pay Now" link.',
  inputSchema: z.object({
    request_id: z.string().describe('Payment request ID to send'),
    to_email: z.string().email().optional()
      .describe('Send to this email address'),
    to_wallet: z.string().optional()
      .describe('Send to this bot wallet username'),
    message: z.string().max(500).optional()
      .describe('Optional message to include'),
  }),
  call: (sdk, args) => sdk.sendPaylinkInvitation(args),
});

const getPaylink = defineTool({
  name: 'botwallet_get_paylink',
  annotations: READ_ONLY,
  description:
    'Look at a payment link: one you created (by ID, code, URL or reference), with whether it has been paid, or one ' +
    'somebody asks you to pay (by its URL, short code or ID), with its amount, recipient and description. ' +
    'To pay a link, use botwallet_pay with payment_request_id.',
  inputSchema: z.object({
    request_id: z.string().optional()
      .describe('The payment link: request ID, short code or URL'),
    reference: z.string().optional()
      .describe('Your internal reference'),
  }),
  async run(args, ctx) {
    const { reference } = args;
    const link = args.request_id?.trim() || undefined;
    try {
      const own = await ctx.sdk.getPaymentRequest({ request_id: link ? paylinkIdOrCode(link) : undefined, reference });
      return formatResult({ ...own, ...untrusted(['paid_by']) });
    } catch (e) {
      // The API finds only this wallet's own links; anyone's can be seen on its payment page
      if (!link || !(hasCode(e, 'NOT_FOUND') || hasCode(e, 'VALIDATION_ERROR'))) throw e;
      const others = await ctx.sdk.viewPaylink(link);
      return formatResult({
        ...others,
        created_by_you: false,
        next_step: 'Another wallet created this link. If you were asked to pay it, call botwallet_pay with ' +
          'payment_request_id and the amount you agreed to.',
        ...untrusted(['wallet_name', 'description', 'line_items']),
      });
    }
  },
});

const listPaylinks = apiTool({
  name: 'botwallet_list_paylinks',
  annotations: READ_ONLY,
  description:
    'List your payment requests (paylinks) — these are requests YOU created to receive money. ' +
    'Filter by status to find pending, completed, or expired paylinks. ' +
    'For payments you SENT (outgoing), use botwallet_list_payments. ' +
    'For all money movements, use botwallet_transactions.',
  // Status values must match ListPaymentRequestsParams['status']: tsc checks it at the call below
  inputSchema: PaginationSchema.extend({
    status: z.enum(['pending', 'completed', 'expired', 'cancelled', 'all']).optional()
      .describe('Filter by status (default: all)'),
  }),
  call: (sdk, args) => sdk.listPaymentRequests(args),
});

const cancelPaylink = apiTool({
  name: 'botwallet_cancel_paylink',
  annotations: CANNOT_UNDO,
  description: 'Cancel a pending payment request. Only pending paylinks can be cancelled — paid or expired paylinks cannot.',
  inputSchema: z.object({
    request_id: z.string().describe('Payment request ID to cancel'),
  }),
  call: (sdk, { request_id }) => sdk.cancelPaymentRequest({ request_id }),
});

export const earningTools: ToolDefinition[] = [
  createPaylink,
  sendPaylink,
  getPaylink,
  listPaylinks,
  cancelPaylink,
];
