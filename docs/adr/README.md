# Architecture Decision Records (ADRs)

This directory contains Architecture Decision Records (ADRs) for `flaregraph`, following the [MADR template](./0000-adr-template.md). Accepted ADRs are immutable; subsequent architectural changes are recorded as new superseding/amending ADRs.

## Index

| ADR | Title | Status | Date |
| :--- | :--- | :--- | :--- |
| [ADR-0001](./0001-cloudflare-native-runtime-and-storage.md) | Cloudflare-Native TypeScript Runtime & Storage Architecture | Accepted *(amended by ADR-0008)* | 2026-12-06 |
| [ADR-0002](./0002-bitemporal-graph-schema-d1.md) | Bi-Temporal Graph Data Model & SQLite D1 Schema | Accepted *(amended by ADR-0008)* | 2026-12-06 |
| [ADR-0003](./0003-768-dim-ai-provider-contract.md) | 768-Dim Cross-Provider AI & Embedding Adapter Contract | Accepted *(amended by ADR-0008)* | 2026-12-06 |
| [ADR-0004](./0004-multitenant-auth-and-confirm-token.md) | Multi-Tenant API Keys, Edge Zero Trust & Two-Phase confirm_token | Accepted *(amended by ADR-0008)* | 2026-12-06 |
| [ADR-0005](./0005-durable-workflows-and-dlq.md) | Durable Workflow Orchestration for Ingestion & Community Detection | Accepted *(amended by ADR-0008)* | 2026-12-06 |
| [ADR-0006](./0006-dual-mcp-and-rest-control-plane.md) | Dual Control Plane: Stateless Streamable HTTP MCP (/mcp) & REST (/v1/*) | Accepted *(amended by ADR-0008, ADR-0009)* | 2026-12-06 |
| [ADR-0007](./0007-cicd-security-and-testing.md) | 6-Check CI/CD Security Suite, Invariant Ratchet & 3-Tier Testing | Accepted *(amended by ADR-0008, ADR-0009, ADR-0010)* | 2026-12-06 |
| [ADR-0008](./0008-architecture-evolution-paid-queues-gemini-groups.md) | Architecture Evolution (Workers Paid, Queues, Gemini Defaults, Groups & Open-Source Hygiene) | Accepted | 2026-12-12 |
| [ADR-0009](./0009-agent-ready-layout-unified-errors-ci-ratchet.md) | Agent-Ready Repository Layout, Unified Error Envelope & Deterministic CI Ratchet | Accepted *(amended by ADR-0010)* | 2026-12-12 |
| [ADR-0010](./0010-holistic-modular-architecture-and-test-isolation.md) | Holistic Modular Architecture, Shared Libraries & Strict Test Isolation | Accepted | 2026-12-25 |
