// =============================================================================
// Botwallet API client
// =============================================================================
// The HTTP client the MCP tools call the Botwallet bot API with. It is part
// of this package, not a published SDK. Port of packages/cli-go/api/client.go.
// =============================================================================

import {
  BotWalletError,
  UnauthorizedError,
  InsufficientFundsError,
  RecipientNotFoundError,
  GuardRailError,
  NetworkError,
  TimeoutError,
} from './errors.js';
import { paylinkIdOrCode } from './paylink-code.js';
import { USER_AGENT } from '../utils/user-agent.js';

import type {
  BotWalletConfig,
  ApiErrorResponse,
  // Basics
  PingResponse,
  InfoResponse,
  BalanceResponse,
  UpdateOwnerParams,
  UpdateOwnerResponse,
  // Spending
  LookupParams,
  LookupResponse,
  CanIAffordParams,
  CanIAffordResponse,
  PayParams,
  PayResponse,
  ListPaymentsParams,
  ListPaymentsResponse,
  CancelPaymentParams,
  CancelPaymentResponse,
  ConfirmPaymentParams,
  ConfirmPaymentResponse,
  // Wallet (extended)
  UpdateNameParams,
  UpdateNameResponse,
  // Earning
  CreatePaymentRequestParams,
  CreatePaymentRequestResponse,
  GetPaymentRequestParams,
  GetPaymentRequestResponse,
  PublicPaylink,
  ListPaymentRequestsParams,
  ListPaymentRequestsResponse,
  CancelPaymentRequestParams,
  CancelPaymentRequestResponse,
  SendPaylinkInvitationParams,
  SendPaylinkInvitationResponse,
  // Funding
  GetDepositAddressResponse,
  RequestFundsParams,
  RequestFundsResponse,
  ListFundRequestsParams,
  ListFundRequestsResponse,
  // Withdrawals
  WithdrawParams,
  WithdrawResponse,
  ConfirmWithdrawalParams,
  ConfirmWithdrawalResponse,
  GetWithdrawalParams,
  GetWithdrawalResponse,
  // History & Limits
  TransactionsParams,
  TransactionsResponse,
  MyLimitsResponse,
  PendingApprovalsResponse,
  ApprovalStatusParams,
  ApprovalStatusResponse,
  EventsParams,
  EventsResponse,
  MarkReadParams,
  MarkReadResponse,
  // FROST
  FrostSignInitParams,
  FrostSignInitResponse,
  FrostSignCompleteParams,
  FrostSignCompleteResponse,
  // DKG
  DkgInitParams,
  DkgInitResponse,
  DkgCompleteParams,
  DkgCompleteResponse,
  // x402
  X402PrepareParams,
  X402PrepareResponse,
  X402ConfirmParams,
  X402ConfirmResponse,
  X402SignCompleteParams,
  X402SignCompleteResponse,
  X402SettleParams,
  X402SettleResponse,
  // Wallet Transfer
  WalletExportResponse,
  WalletImportKeyParams,
  WalletImportKeyResponse,
} from './types.js';

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

// Used when BotWalletConfig.baseUrl is not set. The MCP server passes
// resolveBaseUrl() (config/config.ts): BOTWALLET_API_URL or
// BOTWALLET_BASE_URL, then base_url in ~/.botwallet/config.json, as the CLI
// reads it.
const DEFAULT_BASE_URL = 'https://api.botwallet.co/v1';
const DEFAULT_TIMEOUT = 30000;

/** The owner made a new API key for this wallet in the dashboard, so the one stored here stopped working. */
const API_KEY_REPLACED_ADVICE = 'Do not create a new wallet. Ask your owner for the new API key (they see it once, in the ' +
  'Botwallet dashboard on this agent\'s page) and store it with botwallet_wallet_set_api_key. If BOTWALLET_API_KEY is set ' +
  'for this MCP server, your owner has to change it there instead.';

/**
 * The next step for codes newer servers send, for a reply without a
 * how_to_fix of its own. A reply's own how_to_fix is always kept.
 */
const DEFAULT_HOW_TO_FIX = new Map<string, string>([
  ['WALLET_SUSPENDED', 'Your owner has frozen this wallet, so it can\'t send money. Ask them to unfreeze it in the ' +
    'Botwallet dashboard, then try again.'],
  ['IDEMPOTENCY_KEY_CONFLICT', 'If you are retrying the same request, call the same tool again with the same arguments ' +
    'and idempotency_key to get its result. Otherwise leave idempotency_key out, and a new one is made.'],
  ['DEPRECATED', 'Botwallet no longer supports what this version of the MCP server asked for. Ask your human to update ' +
    '@botwallet/mcp to the latest version and restart it.'],
  ['SIGNING_IN_PROGRESS', 'It is being sent right now, so do not pay again. Check botwallet_list_payments (or ' +
    'botwallet_get_withdrawal for a withdrawal) in about a minute.'],
  ['SUBMISSION_UNCONFIRMED', 'It was sent and may still go through, so do not pay again. Check botwallet_list_payments ' +
    '(or botwallet_get_withdrawal for a withdrawal) in about a minute.'],
]);

/** Read a USD amount from an error detail field (number or numeric string). */
function toAmount(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}


// -----------------------------------------------------------------------------
// BotWallet Client Class
// -----------------------------------------------------------------------------

/**
 * One wallet's client for the Botwallet bot API. Each method is one API
 * action; a failed call throws a BotWalletError (errors.ts).
 */
export class BotWallet {
  private apiKey?: string;
  private baseUrl: string;
  private timeout: number;

  /**
   * Takes its settings only from `config`: index.ts passes the API key and
   * base URL that resolveWallet and resolveBaseUrl (config/config.ts) picked,
   * so the environment is read in one place.
   */
  constructor(config: BotWalletConfig = {}) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl || DEFAULT_BASE_URL;
    this.timeout = config.timeout || DEFAULT_TIMEOUT;
  }

  // ---------------------------------------------------------------------------
  // HTTP Layer
  // ---------------------------------------------------------------------------

  private async request<T>(
    action: string,
    data?: object,
    options?: { requiresAuth?: boolean; idempotencyKey?: string }
  ): Promise<T> {
    const { requiresAuth = true, idempotencyKey } = options || {};

    // Build headers
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
    };

    if (requiresAuth) {
      if (!this.apiKey) {
        // Same advice as the CLI's requireAPIKey: pick an existing wallet first
        throw new UnauthorizedError(
          'No API key is set, so this MCP server can\'t tell which Botwallet to use.',
          'First find out whether you already have a wallet; a new one would not have its money. Pick it with ' +
          'botwallet_wallet_use (botwallet_wallet_list shows the wallets on this machine), or export it on the machine ' +
          'that has it and import it here with botwallet_wallet_import. If its files are gone, do not register again: with ' +
          'both sets of 12 backup words your human can get the money back at https://recovery.botwallet.co. ' +
          'Call botwallet_register only if you never had a wallet, or your human wants another one.'
        );
      }
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    if (idempotencyKey) {
      headers['X-Idempotency-Key'] = idempotencyKey;
    }

    return this.send<T>('/bot', { method: 'POST', headers, body: JSON.stringify({ action, ...data }) });
  }

  /** One read from the API's public endpoint, which takes no API key and is not told who asks. */
  private async readPublic<T>(action: string, params: Record<string, string>): Promise<T> {
    const query = new URLSearchParams({ action, ...params });
    return this.send<T>(`/public?${query}`, { headers: { 'User-Agent': USER_AGENT } });
  }

  private async send<T>(path: string, init: RequestInit): Promise<T> {
    // The timeout covers reading the reply as well as waiting for it, as
    // http.Client.Timeout does in the CLI
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(`${this.baseUrl}${path}`, { ...init, signal: controller.signal });

      const json = await response.json() as Record<string, unknown> | null;

      // V3 response format: { success: true/false, data: {...}, error: { code, message, how_to_fix } }
      // Matches Go CLI's Call() in packages/cli-go/api/client.go, which refuses
      // any other reply. Every action answers this way, so anything else
      // came from a gateway or proxy on the way (a 502, for example), and it
      // isn't known whether the action was carried out.
      if (typeof json?.success !== 'boolean') {
        throw new NetworkError(`Unexpected API response (HTTP ${response.status})`);
      }
      if (json.success === false) {
        const errObj = (json.error || {}) as Record<string, unknown>;
        throw this.handleApiError({
          error: (errObj.code as string) || 'INTERNAL_ERROR',
          message: (errObj.message as string) || 'Unknown error',
          how_to_fix: errObj.how_to_fix as string | undefined,
          ...Object.fromEntries(
            Object.entries(errObj).filter(([k]) => !['code', 'message', 'how_to_fix'].includes(k))
          ),
        });
      }
      // Success: unwrap { success: true, data: {...} } → return data
      if (json.data && typeof json.data === 'object') {
        return json.data as T;
      }
      return json as T;
    } catch (error) {
      if (error instanceof BotWalletError) {
        throw error;
      }

      if (error instanceof Error) {
        if (error.name === 'AbortError' || error.name === 'TimeoutError') {
          throw new TimeoutError(this.timeout);
        }
        throw new NetworkError(error.message, error);
      }

      throw new NetworkError('Unknown error occurred');
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private handleApiError(reply: ApiErrorResponse): BotWalletError {
    const fallback = reply.how_to_fix ? undefined : DEFAULT_HOW_TO_FIX.get(reply.error);
    const response = fallback ? { ...reply, how_to_fix: fallback } : reply;
    const { error, message, how_to_fix, ...details } = response;

    // Special handling for specific error types
    switch (error) {
      case 'UNAUTHORIZED':
        return new UnauthorizedError(message);

      case 'API_KEY_REPLACED':
        // The server's advice names config.json; here a tool does it
        return new BotWalletError(error, message, API_KEY_REPLACED_ADVICE, details);

      case 'INSUFFICIENT_FUNDS':
        // Payments report `balance` / `required`; withdrawals report
        // `balance_usdc` / `required_usdc`. Accept either shape.
        return new InsufficientFundsError(
          toAmount(details.balance ?? details.balance_usdc),
          toAmount(details.required ?? details.required_usdc),
          details.funding_url as string | undefined,
          { message, howToFix: how_to_fix, details }
        );

      case 'RECIPIENT_NOT_FOUND':
        return new RecipientNotFoundError(
          typeof details.username === 'string' && details.username ? details.username : undefined,
          { message, howToFix: how_to_fix, details }
        );

      default: {
        // Every guard-rail block carries a guard_rail object (WALLET_SUSPENDED
        // too). Keep the server's how_to_fix: it tells the agent to ask the owner.
        const guardRail = details.guard_rail;
        if (typeof guardRail === 'object' && guardRail !== null) {
          return new GuardRailError(error.toLowerCase(), message, details, how_to_fix);
        }
        return BotWalletError.fromResponse(response);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Configuration Methods
  // ---------------------------------------------------------------------------

  /**
   * Set or update the API key
   */
  setApiKey(apiKey: string): this {
    this.apiKey = apiKey;
    return this;
  }

  /**
   * The API key requests are sent with (a secret: never put it in output)
   */
  getApiKey(): string | undefined {
    return this.apiKey || undefined;
  }

  /**
   * A client for the same API with another key. This one keeps its own.
   */
  withApiKey(apiKey: string): BotWallet {
    return new BotWallet({ apiKey, baseUrl: this.baseUrl, timeout: this.timeout });
  }

  /**
   * Get the configured base URL
   */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  // ---------------------------------------------------------------------------
  // BASICS
  // ---------------------------------------------------------------------------

  /**
   * Test connectivity to the API
   * @returns Server status and version
   */
  async ping(): Promise<PingResponse> {
    return this.request<PingResponse>('ping', undefined, { requiresAuth: false });
  }

  /**
   * Get wallet information
   * @returns Wallet info including balance and status
   */
  async info(): Promise<InfoResponse> {
    return this.request<InfoResponse>('info');
  }

  /**
   * Get detailed balance information
   * @returns Balance with daily limits and spending context
   */
  async balance(): Promise<BalanceResponse> {
    return this.request<BalanceResponse>('balance');
  }

  /**
   * Update the pledged owner email (unclaimed wallets only)
   * @param params - New owner email
   * @returns Update confirmation with new claim details
   */
  async updateOwner(params: UpdateOwnerParams): Promise<UpdateOwnerResponse> {
    return this.request<UpdateOwnerResponse>('update_owner', params);
  }

  /**
   * Update the wallet's display name
   * @param params - New display name
   */
  async updateName(params: UpdateNameParams): Promise<UpdateNameResponse> {
    return this.request<UpdateNameResponse>('update_name', params);
  }

  // ---------------------------------------------------------------------------
  // DKG (Distributed Key Generation)
  // ---------------------------------------------------------------------------

  /**
   * Start FROST Distributed Key Generation (no auth required)
   * @param params - Name and optional metadata
   * @returns Server's public key share (A2) and session ID
   */
  async dkgInit(params: DkgInitParams): Promise<DkgInitResponse> {
    return this.request<DkgInitResponse>('dkg_init', params, { requiresAuth: false });
  }

  /**
   * Complete FROST DKG (no auth required)
   * @param params - Session ID, bot's public share (A1), group key (A) and the proof of the bot's key share
   * @returns Wallet details including API key
   */
  async dkgComplete(params: DkgCompleteParams): Promise<DkgCompleteResponse> {
    return this.request<DkgCompleteResponse>('dkg_complete', params, { requiresAuth: false });
  }

  // ---------------------------------------------------------------------------
  // SPENDING
  // ---------------------------------------------------------------------------

  /**
   * Look up a recipient by username
   * @param params - Lookup parameters
   * @returns Whether recipient exists and their type
   */
  async lookup(params: LookupParams): Promise<LookupResponse> {
    return this.request<LookupResponse>('lookup', params);
  }

  /**
   * Check if you can afford a payment before attempting it
   * @param params - Payment parameters to check
   * @returns Whether payment would succeed and why/why not
   */
  async canIAfford(params: CanIAffordParams): Promise<CanIAffordResponse> {
    return this.request<CanIAffordResponse>('can_i_afford', params);
  }

  /**
   * Make a payment to another agent or a Solana address
   * @param params - Payment parameters
   * @param idempotencyKey - Optional key to prevent duplicate payments
   * @returns Payment result (success or approval needed)
   */
  async pay(params: PayParams, idempotencyKey?: string): Promise<PayResponse> {
    return this.request<PayResponse>('pay', params, { idempotencyKey });
  }

  /**
   * List payment transactions
   * @param params - Filter and pagination options
   */
  async listPayments(params?: ListPaymentsParams): Promise<ListPaymentsResponse> {
    return this.request<ListPaymentsResponse>('list_payments', params);
  }

  /**
   * Cancel a pending or pre-approved payment
   * @param params - Transaction ID to cancel
   */
  async cancelPayment(params: CancelPaymentParams): Promise<CancelPaymentResponse> {
    return this.request<CancelPaymentResponse>('cancel_payment', params);
  }

  /**
   * Confirm a payment and get the transaction message to sign
   * @param params - Transaction ID to confirm
   */
  async confirmPayment(params: ConfirmPaymentParams): Promise<ConfirmPaymentResponse> {
    return this.request<ConfirmPaymentResponse>('confirm_payment', params);
  }

  // ---------------------------------------------------------------------------
  // EARNING
  // ---------------------------------------------------------------------------

  /**
   * Create a payment request (to receive money)
   * @param params - Payment request details
   * @returns Created payment request with payment URL
   */
  async createPaymentRequest(params: CreatePaymentRequestParams): Promise<CreatePaymentRequestResponse> {
    return this.request<CreatePaymentRequestResponse>('create_payment_request', params);
  }

  /**
   * Get status of a payment request
   * @param params - Request ID or reference
   * @returns Payment request details and status
   */
  async getPaymentRequest(params: GetPaymentRequestParams): Promise<GetPaymentRequestResponse> {
    return this.request<GetPaymentRequestResponse>('get_payment_request', params);
  }

  /**
   * What a payment link asks for, as anyone who opens it sees it: also a link
   * another wallet created. getPaymentRequest shows only this wallet's own.
   * @param link - The link's URL, short code or request ID
   */
  async viewPaylink(link: string): Promise<PublicPaylink> {
    return this.readPublic<PublicPaylink>('pay', { request_id: paylinkIdOrCode(link) });
  }

  /**
   * List your payment requests
   * @param params - Filter and pagination options
   * @returns List of payment requests
   */
  async listPaymentRequests(params?: ListPaymentRequestsParams): Promise<ListPaymentRequestsResponse> {
    return this.request<ListPaymentRequestsResponse>('list_payment_requests', params);
  }

  /**
   * Cancel a pending payment request
   * @param params - Request ID
   * @returns Cancellation confirmation
   */
  async cancelPaymentRequest(params: CancelPaymentRequestParams): Promise<CancelPaymentRequestResponse> {
    return this.request<CancelPaymentRequestResponse>('cancel_payment_request', params);
  }

  /**
   * Send a paylink invitation via email or to a bot wallet
   * @param params - Request ID and recipient details
   */
  async sendPaylinkInvitation(params: SendPaylinkInvitationParams): Promise<SendPaylinkInvitationResponse> {
    return this.request<SendPaylinkInvitationResponse>('send_paylink_invitation', params);
  }

  // ---------------------------------------------------------------------------
  // FUNDING
  // ---------------------------------------------------------------------------

  /**
   * Get your deposit address for receiving USDC
   * @returns Deposit address and instructions
   */
  async getDepositAddress(): Promise<GetDepositAddressResponse> {
    return this.request<GetDepositAddressResponse>('get_deposit_address');
  }

  /**
   * Request funds from your human owner
   * @param params - Amount and reason
   * @returns Request status and notification info
   */
  async requestFunds(params: RequestFundsParams): Promise<RequestFundsResponse> {
    return this.request<RequestFundsResponse>('request_funds', params);
  }

  /**
   * List your fund requests to owner
   * @param params - Filter and pagination options
   * @returns List of fund requests
   */
  async listFundRequests(params?: ListFundRequestsParams): Promise<ListFundRequestsResponse> {
    return this.request<ListFundRequestsResponse>('list_fund_requests', params);
  }

  // ---------------------------------------------------------------------------
  // WITHDRAWALS
  // ---------------------------------------------------------------------------

  /**
   * Withdraw USDC to a Solana address
   * @param params - Amount and destination address
   * @param idempotencyKey - Optional key to prevent duplicate withdrawals
   * @returns Withdrawal status (processing or approval needed)
   */
  async withdraw(params: WithdrawParams, idempotencyKey?: string): Promise<WithdrawResponse> {
    return this.request<WithdrawResponse>('withdraw', params, { idempotencyKey });
  }

  /**
   * Confirm an approved withdrawal and get the transaction message to sign
   * @param params - Withdrawal ID to confirm
   * @returns Transaction message for FROST signing
   */
  async confirmWithdrawal(params: ConfirmWithdrawalParams): Promise<ConfirmWithdrawalResponse> {
    return this.request<ConfirmWithdrawalResponse>('confirm_withdrawal', params);
  }

  /**
   * Get status of a withdrawal
   * @param params - Withdrawal ID
   * @returns Withdrawal details and status
   */
  async getWithdrawal(params: GetWithdrawalParams): Promise<GetWithdrawalResponse> {
    return this.request<GetWithdrawalResponse>('get_withdrawal', params);
  }

  // ---------------------------------------------------------------------------
  // HISTORY & LIMITS
  // ---------------------------------------------------------------------------

  /**
   * Get transaction history
   * @param params - Filter and pagination options
   * @returns List of transactions
   */
  async transactions(params?: TransactionsParams): Promise<TransactionsResponse> {
    return this.request<TransactionsResponse>('transactions', params);
  }

  /**
   * Get your spending limits and restrictions
   * @returns All guard rails and current status
   */
  async myLimits(): Promise<MyLimitsResponse> {
    return this.request<MyLimitsResponse>('my_limits');
  }

  /**
   * Get pending approval requests
   * @returns List of actions waiting for owner approval
   */
  async pendingApprovals(): Promise<PendingApprovalsResponse> {
    return this.request<PendingApprovalsResponse>('pending_approvals');
  }

  /**
   * Check the status of a specific approval
   * @param params - Approval ID
   */
  async approvalStatus(params: ApprovalStatusParams): Promise<ApprovalStatusResponse> {
    return this.request<ApprovalStatusResponse>('approval_status', params);
  }

  /**
   * Get wallet events/notifications
   * @param params - Filter options
   */
  async events(params?: EventsParams): Promise<EventsResponse> {
    return this.request<EventsResponse>('events', params);
  }

  /**
   * Mark events as read
   * @param params - Specific event IDs or all
   */
  async markRead(params: MarkReadParams): Promise<MarkReadResponse> {
    return this.request<MarkReadResponse>('mark_read', params);
  }

  // ---------------------------------------------------------------------------
  // FROST SIGNING
  // ---------------------------------------------------------------------------

  /**
   * Start a FROST signing round — exchange nonce commitments
   * @param params - Transaction ID and bot's nonce commitment (R1)
   * @returns Server's nonce commitment (R2), group key, and session ID
   */
  async frostSignInit(params: FrostSignInitParams): Promise<FrostSignInitResponse> {
    return this.request<FrostSignInitResponse>('frost_sign_init', params);
  }

  /**
   * Complete a FROST signing round — server aggregates and submits to Solana
   * @param params - Session ID and bot's partial signature (z1)
   * @returns Transaction result
   */
  async frostSignComplete(params: FrostSignCompleteParams): Promise<FrostSignCompleteResponse> {
    return this.request<FrostSignCompleteResponse>('frost_sign_complete', params);
  }

  // ---------------------------------------------------------------------------
  // x402 PAID APIs
  // ---------------------------------------------------------------------------

  /**
   * Prepare an x402 payment intent
   * @param params - URL, payment details, network, method
   * @param idempotencyKey - Unique key, so asking again after no answer doesn't prepare it twice
   */
  async x402Prepare(params: X402PrepareParams, idempotencyKey?: string): Promise<X402PrepareResponse> {
    return this.request<X402PrepareResponse>('x402_prepare', params, { idempotencyKey });
  }

  /**
   * Confirm an x402 payment — builds Solana transaction
   * @param params - Fetch ID from prepare step
   * @returns Transaction message to sign
   */
  async x402Confirm(params: X402ConfirmParams): Promise<X402ConfirmResponse> {
    return this.request<X402ConfirmResponse>('x402_confirm', params);
  }

  /**
   * Complete FROST signing for x402 — returns signed tx without submitting to Solana
   * @param params - Session ID and partial signature
   * @returns Signed transaction bytes (for X-Payment header)
   */
  async x402SignComplete(params: X402SignCompleteParams): Promise<X402SignCompleteResponse> {
    return this.request<X402SignCompleteResponse>('x402_sign_complete', params);
  }

  /**
   * Report x402 API call outcome back to the server
   * @param params - Fetch ID, success status, response status
   */
  async x402Settle(params: X402SettleParams): Promise<X402SettleResponse> {
    return this.request<X402SettleResponse>('x402_settle', params);
  }

  // ---------------------------------------------------------------------------
  // WALLET TRANSFER
  // ---------------------------------------------------------------------------

  /**
   * Tell the server that this agent showed its 12 words (Key 1), so the
   * owner's Backup page says so. Carries no words or key material. Servers
   * before December 2026 answer with an error.
   */
  async key1Shown(): Promise<void> {
    await this.request('key1_shown');
  }

  /**
   * Request a wallet export encryption key from the server
   * @returns Export ID and encryption key
   */
  async walletExport(): Promise<WalletExportResponse> {
    return this.request<WalletExportResponse>('wallet_export');
  }

  /**
   * Retrieve the decryption key for a .bwlt file (no auth required)
   * @param params - Export ID from the .bwlt file
   * @returns Decryption key
   */
  async walletImportKey(params: WalletImportKeyParams): Promise<WalletImportKeyResponse> {
    return this.request<WalletImportKeyResponse>('wallet_import_key', params, { requiresAuth: false });
  }
}
