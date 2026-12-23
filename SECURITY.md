# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| Latest release | Yes |
| Older versions | No — please upgrade |

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

If you discover a security vulnerability in the Botwallet MCP server, please report it responsibly:

**Email:** info@botwallet.co

Include:
- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

## What to Expect

- **Acknowledgment** within 48 hours
- **Assessment** within 5 business days
- **Fix or mitigation** timeline communicated after assessment
- **Credit** in the release notes (unless you prefer anonymity)

## Scope

This policy covers the Botwallet MCP server (`@botwallet/mcp`) and its npm package.

Vulnerabilities in the following are in scope:
- FROST threshold signing implementation
- Local credential storage and key management (`~/.botwallet/`)
- Wallet export/import encryption (`.bwlt` files)
- API communication and request handling
- Key material handling in memory
- x402 payment flow and private network validation
- Packages bundled in `dist/index.cjs` (listed in `dist/THIRD-PARTY-NOTICES.txt`), when their flaw affects this server

Out of scope:
- The Botwallet backend API (report separately to info@botwallet.co)
- Flaws in third-party packages that don't affect this server (report them upstream)
- Social engineering attacks
- MCP client vulnerabilities (Claude Desktop, Cursor, etc.)

## Security Design

- **FROST 2-of-2 threshold signing** — once Key 1 is proven, neither the MCP server nor the Botwallet API can sign transactions alone: both key shares are required. The MCP server proves Key 1 when it creates a wallet; a wallet made by an older version is proven by its first signature.
- **Transaction check before Key 1 signs** — Botwallet builds every transaction. The MCP server decodes it and signs only a USDC transfer out of the wallet: the agreed amount into the recipient's associated (standard) USDC account, plus at most the quoted fee from the same account and never more than a fixed fee ceiling, and nothing else. The Agent CLI and the signing page apply the same rules.
- **Checked against what the agent agreed to** — the amount, recipient, fee and, for a paid API, the URL are recorded in `~/.botwallet/agreed/` when a transfer starts, and Key 1 signs only a transaction that matches. For a request without a record the agent has to state them. Botwallet's own answer is never used in their place.
- **No second payment by mistake** — a payment or withdrawal that was sent but is not confirmed on Solana yet is reported as pending, with its Solana signature and the tool that shows how it ends, never as a failure. A lost or unclear answer after Key 1 signed is reported as `OUTCOME_UNKNOWN`, with the tool to check first. `botwallet_pay` and `botwallet_withdraw` send an idempotency key, so a retry with the same key returns the first request instead of making a second one. A tool call cancelled before Key 1 signed sends nothing.
- **Frozen wallets can't send** — while the owner has frozen the wallet, Botwallet refuses to build or co-sign any payment, withdrawal or paid API call (`WALLET_SUSPENDED`), including ones approved before the freeze.
- **Local key shares** — mnemonics are stored in `~/.botwallet/seeds/` with 0600 permissions and never transmitted to the server. The deposit address the tools show is the one computed from the key shares on this machine. The only tool that returns one is `botwallet_wallet_backup`, which shows Key 1 to the agent so it can pass the words to the owner; that puts them in the AI conversation. Registering saves the API key to `~/.botwallet/config.json` and does not return it.
- **Encrypted wallet export** — `.bwlt` files use AES-256-GCM. The decryption key is held server-side and retrieved only during import. Network shares are refused for reading and writing them.
- **One package, fixed versions** — the npm package has no dependencies. Everything it runs is bundled from the versions in `package-lock.json` by GitHub Actions and published with npm provenance, so installing a release never brings in a newer, untested package.
- **No telemetry** — the MCP server does not phone home or collect usage data.
- **Minimal network access** — only communicates with `api.botwallet.co` (configurable, HTTPS only except on this computer) and user-specified x402 URLs.
- **Private network blocking** — x402 tools block requests to localhost, private, link-local (cloud metadata) and other non-public addresses, including host names that resolve to them and redirects that lead to them. The address is checked for the connection itself.
- **Text from others is labeled** — API answers, notes, names and descriptions come with an `untrusted` field that names them, and hidden control characters in them are shown as escapes.
- **HTTPS-only x402 payments** — a signed x402 payment is sent only over HTTPS, only to the URL that was prepared, and never follows a redirect.
- **Guard rails enforced server-side** — Botwallet checks the owner's spending limits, approval thresholds and recipient lists before it co-signs. A recipient on the blocked list is never paid, and with the allowed list switched on, anyone who is not on it needs the owner's approval. Once Key 1 is proven, no payment goes out without Botwallet's part of the signature, so the agent can't get around these rules.
