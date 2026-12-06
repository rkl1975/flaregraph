# ADR-NNNN: <Short Imperative Decision Title>

- **Status:** `Proposed` | `Accepted` | `Superseded by ADR-XXXX` | `Deprecated`
- **Date:** YYYY-MM-DD
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** #<issue_number>
- **Affected Subsystems:** <Subsystems>

---

## 1. Context and Problem Statement

Describe the architectural context, constraints, and problem forcing a decision.

## 2. Decision Drivers

- **Driver 1:** <FinOps / Cost guardrail>
- **Driver 2:** <Security / Tenant isolation>
- **Driver 3:** <Reliability / Performance>

## 3. Considered Options

1. **Option 1 (Chosen):** <Summary>
2. **Option 2:** <Summary>
3. **Option 3:** <Summary>

## 4. Decision Outcome

**Chosen option:** **Option 1 — <Title>**, because <justification>.

### Consequences

- **Positive:**
  - <Benefit>
- **Negative / Trade-offs:**
  - <Trade-off & mitigation>
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** <Details>
  - **Monthly Cloud / AI Cost Impact:** <Details>

## 5. Pros and Cons of the Options

### Option 1: <Title>
- **Good, because** ...
- **Bad, because** ...

### Option 2: <Title>
- **Good, because** ...
- **Bad, because** ...

## 6. Verification & Rollback Plan

- **Verification:** Unit, emulator/mock, and staging canary checks.
- **Rollback / Migration:** Safe rollback path without downtime or data loss.
