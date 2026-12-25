# Contributing to FlareGraph

Thanks for your interest in contributing to FlareGraph!

For a concise cold-start overview of commands, directory layout, deterministic invariants, and REST/MCP parity rules (for both humans and AI coding agents), read [`AGENTS.md`](AGENTS.md).

## Local Setup & Verification

Requires **Node.js 24.19+** and **Python 3**.

```bash
npm ci
npm run verify:fast      # Fast gate: typecheck, lint, types:check, invariants, invariants:test, test:unit
npm run verify           # Full CI-parity verification (+ check:licenses + npm test)
npm run test:unit        # Fast pure-TypeScript Node unit suites
npm run test:workers     # Offline Miniflare Workers/D1 integration suites
npm run test:related     # Run suites covering specific files (e.g. npm run test:related -- src/routes/core.ts)
npm run test:changed     # Run suites affected vs origin/main (fallback: npx vitest run --changed HEAD~1)
npm run types            # Regenerate worker-configuration.d.ts from wrangler.jsonc
npm run types:check      # Verify worker-configuration.d.ts is up to date
npm run invariants:test  # Stdlib Python unit tests for invariant and CI scripts
npm run check:licenses   # Dependency SPDX license allowlist check
```

All checks above must pass before opening a pull request.

## Guidelines

- **Forward-only D1 migrations:** Never edit an existing file in `migrations/`. Always add a new numbered forward migration (e.g., `NNNN_<slug>.sql`) and append its raw-byte SHA-256 to `migrations/CHECKSUMS` (`sha256sum migrations/NNNN_<slug>.sql >> migrations/CHECKSUMS`).
- **Keep `wrangler.jsonc` clean:** Never commit personal domains, Cloudflare `account_id`, D1 `database_id` values, custom `routes`, Access AUDs/team domains, or secrets into tracked `wrangler.jsonc`. Copy it to gitignored `wrangler.local.jsonc` for all real IDs, routes, and Access settings, and run `npm run deploy:local` (or pass `-c wrangler.local.jsonc`), matching [`docs/runbooks/01-setup.md`](docs/runbooks/01-setup.md) and [`docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`](docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md). Offline verification uses `npm run verify` / `npm test`; because `npm run dev:local` passes `--env=""` (production `flaregraph-vec`), interactive remote `wrangler dev` MUST target `--env staging` (`flaregraph-vec-staging`) or a dedicated dev index, never `--env=""` production `flaregraph-vec`.
- **Tests for behavior changes:** Add or update pure-TypeScript Node unit tests (`*.unit.test.ts` / `unit` project) or offline Miniflare integration tests (`workers` project) under `tests/` (see [`tests/README.md`](tests/README.md)) for bug fixes, security rules, and new features.
- **Architecture decisions:** For significant design changes, propose an ADR under `docs/adr/` using `docs/adr/0000-adr-template.md`.

## License

By contributing to FlareGraph, you agree that your contributions will be licensed under the **Apache License 2.0** (`LICENSE`).
