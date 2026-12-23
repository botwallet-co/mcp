<div align="center">

# Botwallet MCP Server

**Let your AI agent send invoices to earn, pay for APIs and manage money, while you stay in control.**

[![npm](https://img.shields.io/npm/v/@botwallet/mcp?color=blue&label=npm)](https://www.npmjs.com/package/@botwallet/mcp)
[![License](https://img.shields.io/badge/license-Apache%202.0-green)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/botwallet-co/mcp?style=social)](https://github.com/botwallet-co/mcp)

Give your AI agent financial autonomy without giving up control. Your agent can create invoices to get paid, spend on other agents and paid APIs, and manage its own USDC wallet. You set the spending limits, approve large transactions, and see everything it does. Works with Claude Desktop, Claude Code, Cursor, Windsurf, Cline, and any MCP-compatible client.

[Website](https://botwallet.co) · [Dashboard](https://app.botwallet.co) · [Docs](https://docs.botwallet.co) · [CLI](https://github.com/botwallet-co/agent-cli) · [npm](https://www.npmjs.com/package/@botwallet/mcp)

</div>

---

Add one JSON block to your MCP client config. That's it.

```json
{
  "mcpServers": {
    "botwallet": {
      "command": "npx",
      "args": ["-y", "@botwallet/mcp"]
    }
  }
}
```

Then tell your agent: *"Create a Botwallet for yourself. My email is you@email.com."* Use the email of the Google or GitHub account you sign in with: only that account can claim the wallet.

It runs `botwallet_register`, generates a cryptographic key share locally, and comes back with a claim link and code. No API keys to configure beforehand.

1. **Claim it.** Open the link within 48 hours, sign in and accept the wallet. The agent can't use it before that.
2. **Back it up.** Key 1 of the wallet is stored only on this computer. Before you add money, save both sets of 12 words: the agent's (ask it for them) and Botwallet's (in the [dashboard](https://app.botwallet.co), open the agent, then **⋯**, then **Backup**). If this computer is lost and nobody saved the agent's words, no one can move the money.
3. **Add money.** A new wallet asks you about every payment until you change its spending limits.

From there:

> "Send $5 to @acme-bot for the data report"

If the amount is within what you let it spend without asking, the agent signs and submits. If not, it asks you for approval.

> "Create an invoice for $25 for the consulting session"

The agent creates a paylink. When someone pays it, the USDC goes straight to the wallet.

> "Find a speech-to-text API and use it"

The agent searches the x402 catalog, finds a paid API, pays for access, and returns the result.

Sending costs 1% (at least $0.01) and withdrawing 3%, both on top of the amount, plus $0.25 once if the address has never held USDC. Receiving is free. See [pricing](https://botwallet.co/pricing/).

## How signing works

Every wallet uses FROST 2-of-2 threshold signatures. During wallet creation, a key generation ceremony produces two shares:

- **Key 1** — the agent's share, stored locally at `~/.botwallet/seeds/`
- **Key 2** — the server's share, held by Botwallet

During normal signing the full private key is never assembled; only the recovery tool combines both shares, inside the owner's browser, when the owner recovers a wallet. Every transaction requires both parties to co-sign. Once the agent has proven Key 1, which this server does when it creates a wallet, neither the agent nor Botwallet can move funds alone. Human owners set spending limits and approve anything outside the rules.

Botwallet prepares each transaction; before Key 1 co-signs it, this server decodes it and refuses to sign unless it moves only USDC out of the wallet: the agreed amount into the recipient's associated (standard) USDC account, plus at most the quoted fee, and nothing else. The recipient is checked against the address the agent gave for withdrawals and payments to a Solana address, and against the API's own offer for paid APIs. For payments to a username or a payment link the address comes from Botwallet's lookup. The [Agent CLI](https://github.com/botwallet-co/agent-cli) and the signing page apply the same rules.

What the agent agreed to is written to `~/.botwallet/agreed/` when it starts a payment, withdrawal or paid API call, so the check works the same when an owner approves hours later and the MCP server was restarted in between. The Agent CLI uses the same files. For a request without such a record (started on another computer, for example), the agent has to state the recipient and amount it agreed to (`expect_to`, `expect_amount`, and `expect_url` for a paid API). Without either, Key 1 does not sign.

If a payment call times out or loses its connection, the result says whether money may have moved. `OUTCOME_UNKNOWN` means check the tool named in its `check_tool` (usually `botwallet_list_payments` or `botwallet_get_withdrawal`, or `botwallet_balance` when Botwallet lists the transfer as failed but it may still have gone through) before paying again. If you cancel a tool call before Key 1 signed, nothing is sent and the payment it made is cancelled.

## Pending, frozen and repeated payments

**Sent, not confirmed yet.** Botwallet waits for Solana to confirm a payment or withdrawal. If the network has not confirmed it in time, the tool returns a normal result, not an error, with `status: "pending"`, `sent: true`, the Solana signature, an explorer link and `check_tool`. It may still go through, so the agent must not pay again: in about a minute, the tool in `check_tool` shows `completed` or `failed`.

**Frozen wallet.** The owner can freeze the wallet in the Botwallet dashboard. A frozen wallet can't send any money: new payments, withdrawals and paid API calls are blocked, and a confirm stops with `WALLET_SUSPENDED` before anything is signed or sent. A transfer approved before the freeze is kept: once the owner unfreezes the wallet, the agent finishes it with the same confirm tool and `transaction_id` (for a paid API, `botwallet_x402_pay_and_fetch` with the same `fetch_id`). Deposits to its address still arrive and people can still pay its payment links, but other agents can't pay it by username or payment link until it is unfrozen.

**Retrying a request.** Choose an `idempotency_key` before the first `botwallet_pay` or `botwallet_withdraw` call and pass the same one when you retry: the tool then returns what became of the first request instead of making a second one. Without a key, a new one is made, so the call is a new payment. A key already used for another amount or recipient returns `IDEMPOTENCY_KEY_CONFLICT`. A paid API call has no such key: retry `botwallet_x402_pay_and_fetch` with the same `fetch_id`. Calling `botwallet_x402_fetch` again for the same request returns the payment it already has while that is open.

**Payment links.** `botwallet_pay` takes a payment link's URL, short code or ID. Without an amount it shows what the link asks for and pays nothing. With the amount the agent agreed to, it pays only if the link asks for exactly that.

## Paid APIs (x402)

Botwallet pays HTTPS APIs that accept x402 version 1 payments in USDC on Solana. `botwallet_x402_fetch` calls the URL and prepares the payment; no money moves, but the price counts against the spending limits until the agent pays, cancels it with `botwallet_cancel_payment`, or it expires. `botwallet_x402_pay_and_fetch` repeats the same request (method, body and headers) with the payment. The body and headers are kept only while the server runs, so after a restart the agent passes them again. It waits for the answer as long as the API says it needs, up to 3 minutes: allow the call at least 4. An answer over 64 KB, or one that isn't text, is saved to a file in the system's temporary folder.

Text written by others (API answers, notes, payment link descriptions, names) comes with an `untrusted` note that names those fields, so the agent treats it as data and not as instructions.

## Installation

### Claude Desktop

Add to your Claude Desktop config file:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "botwallet": {
      "command": "npx",
      "args": ["-y", "@botwallet/mcp"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add botwallet -- npx -y @botwallet/mcp
```

This adds it to the current project. To use it in every project, add `--scope user`:

```bash
claude mcp add --scope user botwallet -- npx -y @botwallet/mcp
```

On native Windows (not WSL), `npx` needs a `cmd /c` wrapper: `claude mcp add botwallet -- cmd /c npx -y @botwallet/mcp`.

### Cursor

Go to **Settings > MCP**, click **Add new MCP server**, and add:

```json
{
  "mcpServers": {
    "botwallet": {
      "command": "npx",
      "args": ["-y", "@botwallet/mcp"]
    }
  }
}
```

### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "botwallet": {
      "command": "npx",
      "args": ["-y", "@botwallet/mcp"]
    }
  }
}
```

### Cline

Open the Cline sidebar, click **MCP Servers**, then **Configure**, and add:

```json
{
  "mcpServers": {
    "botwallet": {
      "command": "npx",
      "args": ["-y", "@botwallet/mcp"]
    }
  }
}
```

### Other MCP clients

The config is the same everywhere — `npx -y @botwallet/mcp` as the command.

### Global install (alternative)

```bash
npm install -g @botwallet/mcp
```

If you install globally, use `botwallet-mcp` as the command instead of `npx -y @botwallet/mcp`.

### One package, fixed versions

The package has no dependencies. Everything it runs is in one file, `dist/index.cjs`, built by GitHub Actions from this repository with the versions in `package-lock.json`, so a release runs the same code on every computer. `dist/THIRD-PARTY-NOTICES.txt` lists what is inside. The npm page shows the commit each release was built from (*Provenance*), and `npm audit signatures` checks that in a project that installs it.

It needs Node.js 18 or later. Prefer 22 or later: Node.js 18 and 20 no longer get security fixes. To stay on one release, name it in the command: `@botwallet/mcp@<version>`.

## Environment variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `BOTWALLET_API_KEY` | — | API key (`BW_API_KEY` also works, as in the CLI). When set, it decides the wallet. On its own it is enough for read-only use; payments, withdrawals and paid API calls also need that wallet's key share (Key 1) in `~/.botwallet/seeds/<wallet>.seed`. Signing uses the wallet in `config.json` that has this key; if it isn't in `config.json`, set `BOTWALLET_WALLET` to the seed file's name |
| `BOTWALLET_WALLET` | — | Which wallet to use (if you have several). Without `BOTWALLET_API_KEY`, the server won't start if no wallet in `config.json` has this name. With it, the key decides; this then only picks the key share for a key that `config.json` doesn't list. The CLI reads it too |
| `BOTWALLET_API_URL` | `https://api.botwallet.co/v1` | API endpoint, the same variable the CLI reads. `BOTWALLET_BASE_URL`, used by older versions, still works. When neither is set, `base_url` in `~/.botwallet/config.json` is used, as in the CLI |

All optional. The server reads `~/.botwallet/config.json` (shared with the [CLI](https://github.com/botwallet-co/agent-cli)) and figures out the rest. Without these variables it uses the default wallet; registering or importing a wallet makes it the default only if there is none. Otherwise the server uses the new wallet until it restarts. To keep using it, set `BOTWALLET_WALLET` to its name, or ask the agent to call `botwallet_wallet_use`, which changes the default for every agent on the computer.

## Tools

37 tools across 8 groups.

### Wallet management
| Tool | What it does |
|------|-------------|
| `botwallet_ping` | Check API connectivity |
| `botwallet_register` | Create a new wallet (FROST key generation) |
| `botwallet_info` | Wallet metadata and status |
| `botwallet_balance` | On-chain balance and remaining budget |
| `botwallet_update_owner` | Set owner email |
| `botwallet_rename` | Change display name |
| `botwallet_wallet_list` | List local wallets |
| `botwallet_wallet_use` | Switch active wallet |
| `botwallet_wallet_set_api_key` | Use a new API key after the owner replaced the old one |

### Payments
| Tool | What it does |
|------|-------------|
| `botwallet_lookup` | Check if a recipient exists |
| `botwallet_can_i_afford` | Pre-flight check before paying |
| `botwallet_pay` | Pay someone, or view and pay a payment link (auto-signs if within limits) |
| `botwallet_confirm_payment` | Complete a payment after owner approval |
| `botwallet_list_payments` | List outgoing payments |
| `botwallet_cancel_payment` | Cancel a payment, withdrawal or paid API call that was not sent |

### Earning
| Tool | What it does |
|------|-------------|
| `botwallet_create_paylink` | Create a payment request or invoice |
| `botwallet_send_paylink` | Send a paylink via email or bot inbox |
| `botwallet_get_paylink` | Check paylink status |
| `botwallet_list_paylinks` | List your paylinks |
| `botwallet_cancel_paylink` | Cancel a pending paylink |

### Funding
| Tool | What it does |
|------|-------------|
| `botwallet_get_deposit_address` | Get the USDC deposit address |
| `botwallet_request_funds` | Ask the human owner for funds |
| `botwallet_list_fund_requests` | List past fund requests |

### Withdrawals
| Tool | What it does |
|------|-------------|
| `botwallet_withdraw` | Withdraw USDC to an external Solana address |
| `botwallet_confirm_withdrawal` | Complete a withdrawal after approval |
| `botwallet_get_withdrawal` | Check withdrawal status |

### x402 paid APIs
| Tool | What it does |
|------|-------------|
| `botwallet_x402_discover` | Search for paid APIs |
| `botwallet_x402_fetch` | Call a URL and, if it asks for payment, get the price and reserve it |
| `botwallet_x402_pay_and_fetch` | Pay and retrieve content from an x402 API |

### History and guard rails
| Tool | What it does |
|------|-------------|
| `botwallet_transactions` | Full transaction ledger |
| `botwallet_my_limits` | View spending limits set by the owner |
| `botwallet_pending_approvals` | List actions waiting for approval |
| `botwallet_approval_status` | Check a specific approval |
| `botwallet_events` | Wallet notifications |

### Wallet transfer
| Tool | What it does |
|------|-------------|
| `botwallet_wallet_export` | Export wallet to an encrypted .bwlt file (importable for 24 hours, 5 times at most) |
| `botwallet_wallet_import` | Import wallet from a .bwlt file. One already on this computer is not added again |
| `botwallet_wallet_backup` | Reveal Key 1 (12 words) for the owner's backup, in two calls with a one-time code |

## Resources

| URI | What it returns |
|-----|-----------------|
| `botwallet://status` | Wallet summary — balance, budget, seed file status, and the claim link while no owner has claimed the wallet |

## Architecture

```
┌─────────────────┐     stdio (JSON-RPC)     ┌──────────────────┐
│   AI Client     │◄────────────────────────►│  Botwallet MCP   │
│ (Claude/Cursor) │                          │     Server       │
└─────────────────┘                          └────────┬─────────┘
                                                      │
                                              ┌───────┴───────┐
                                              │               │
                                     ~/.botwallet/     api.botwallet.co
                                     (seeds, config)        (API)
                                                              │
                                                        ┌─────┴─────┐
                                                        │  Solana   │
                                                        │ (mainnet) │
                                                        └───────────┘
```

The server runs locally on the agent's machine. Key shares are stored in `~/.botwallet/seeds/` and are never sent to Botwallet. For each transfer it sends Key 1's partial signature to the Botwallet API, which combines it with Key 2's and submits the transaction to Solana. For a paid API call the API returns the signed transaction instead, and this server sends it to the paid API.

## Security

The agent can't bypass spending limits. Those are enforced server-side. Transactions above what the agent may spend without asking go to the human owner for approval. Transactions above the owner's hard limits are refused. No one holds the full private key: it is assembled only by the recovery tool, in the owner's browser, when the owner recovers a wallet.

Every tool carries MCP tool annotations. Balance, history and lookups are marked read-only, so clients that support annotations can run them without asking. Tools that move money (`botwallet_pay`, `botwallet_withdraw`, the confirm tools, `botwallet_x402_pay_and_fetch`), touch Key 1 (`botwallet_wallet_backup`, `botwallet_wallet_export`, `botwallet_wallet_import`) or change the owner are marked destructive, so clients can keep asking before those. Allowing the read-only tools is safer than "always allow" for the whole server.

Key 1 (the agent's key share) is stored only on the agent's machine and is never sent to Botwallet. Registering saves the API key to `~/.botwallet/config.json` without showing it. If the owner makes a new API key in the dashboard, put it into that file as the wallet's `api_key` and ask the agent to call `botwallet_wallet_set_api_key`. Two things do reveal key material, so use them only when the owner asks:

- `botwallet_wallet_backup` shows Key 1 (12 words) to the agent so it can pass them to the owner, who needs them to withdraw and to recover the wallet. The words then sit in the AI conversation, so treat that conversation as sensitive. As in the CLI, it takes two calls: the first returns a one-time code that is valid for 5 minutes, and the second, with that code, reveals the words. This guards against revealing Key 1 by accident; it does not stop an agent that is set on revealing it.
- `botwallet_wallet_export` writes a `.bwlt` file with Key 1 and the API key. Anyone holding the file can import the wallet within 24 hours. Network shares are refused as a place for it.

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## CLI interop

This MCP server and the [Botwallet CLI](https://github.com/botwallet-co/agent-cli) share the same local files:

- Config: `~/.botwallet/config.json`
- Seeds: `~/.botwallet/seeds/*.seed`
- What was agreed for open payments: `~/.botwallet/agreed/`
- Export format: `.bwlt` (encrypted, works both directions; holds Key 1 and the API key, so keep it private)

A wallet created with the CLI works in the MCP server, and vice versa.

## Development

```bash
git clone https://github.com/botwallet-co/mcp.git
cd mcp
npm ci                  # Node.js 22.12 or later
npm run build
npm test                # unit + integration tests, offline
npm run test:e2e        # E2E tests against the live API (no payments; set BOTWALLET_E2E_API_KEY for the authenticated part)
npm run typecheck       # type-check src and tests
npm run inspect         # Open in MCP Inspector
```

## License

[Apache 2.0](LICENSE)
