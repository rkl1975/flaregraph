# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities, leaked credentials, or authentication/isolation bypasses.

Instead, report vulnerabilities privately through GitHub Security Advisories:

- **Private Security Advisory:** https://github.com/rkl1975/flaregraph/security/advisories/new

Include as much detail as possible (affected endpoint or MCP tool, reproduction steps, and impact). We will acknowledge receipt promptly and coordinate a fix before public disclosure.

## Security Architecture Highlights

- Strict `tenant_id` and `group_id` isolation across D1 and 768-dim Vectorize.
- Keyed `HMAC-SHA256` API keys (`fg_...`) verified with `timingSafeEqual` and mandatory Cloudflare Access RS256 edge JWT verification for deployed Workers.
- Worker rate limits (per-IP before auth, per-key after auth) and atomic per-tenant daily AI/workflow budgets.
- Deterministic secret/credential scanning (`400 secret_detected`) on episode ingestion.
- Two-phase `dry_run` -> `confirm_token` guardrails on destructive operations.
- SSRF allowlisting (`ALLOWED_AI_HOSTS`) with DNS resolution checks for custom OpenAI-compatible endpoints.
