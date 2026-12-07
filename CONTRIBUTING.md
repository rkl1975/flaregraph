# Contributing to FlareGraph

Thanks for your interest in contributing to FlareGraph!

## Local Setup & Verification

Requires **Node.js 22+** and **Python 3**.

```bash
npm ci
npm run types       # Regenerate worker-configuration.d.ts from wrangler.jsonc
npm test            # Offline Vitest + Miniflare suite (zero network calls)
npm run typecheck   # Strict TypeScript check
npm run lint        # Biome lint & format check
npm run invariants  # Deterministic repository invariants (< 1s)
```

All checks above must pass before opening a pull request.

## Guidelines

- **Forward-only D1 migrations:** Never edit an existing file in `migrations/`. Always add a new numbered forward migration (e.g., `0004_<slug>.sql`).
- **Keep `wrangler.jsonc` clean:** Never commit personal domains, Cloudflare account/D1 IDs, Access AUDs, or secrets into `wrangler.jsonc`. Use a gitignored `wrangler.local.jsonc` for personal production deploys (`npx wrangler deploy -c wrangler.local.jsonc`).
- **Tests for behavior changes:** Add or update offline Miniflare unit/integration tests under `tests/` for bug fixes, security rules, and new features.
- **Architecture decisions:** For significant design changes, propose an ADR under `docs/adr/` using `docs/adr/0000-adr-template.md`.

## License

By contributing to FlareGraph, you agree that your contributions will be licensed under the **Apache License 2.0** (`LICENSE`).
