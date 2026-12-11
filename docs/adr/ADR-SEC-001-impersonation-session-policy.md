# ADR-SEC-001 — Impersonation Session Security Policy

**Project:** Maison Lucas Sync  
**Status:** Accepted — Product Owner Approved  
**Date:** 2026-11-10  
**Decision Owner:** Product Owner  
**Implementation Status:** Not Started

## 1. Context

Maison Lucas Sync supports administrative impersonation, allowing an authorized Admin to operate under an eligible staff account.

The existing implementation issues a token containing `impersonatedBy`, but downstream authentication does not consistently propagate the original actor identity.

MLS-SEC-001 and MLS-SEC-002 identified:

- Incomplete original-actor audit attribution.
- Potential authorization inconsistency during concurrent role changes.
- Unspecified impersonation session lifecycle.
- Missing durable transactional audit guarantees.
- Unverified PostgreSQL concurrency behavior for impersonation issuance.

No confirmed impersonation privilege escalation was established.

## 2. Decision

### D01 — Authorization

Only an active, database-verified Admin may initiate impersonation.

JWT role claims, arbitrary permission strings or client-supplied identity fields cannot establish Admin eligibility.

### D02 — Target Eligibility

The target must exist, be active and not have the Admin role.

If the target becomes Admin, its impersonation session becomes ineligible for further protected operations.

Nested impersonation is prohibited.

### D03 — Dual Identity

The system must distinguish:

- **Original Actor:** Admin who initiated impersonation.
- **Effective User:** Target account under which operations execute.
- **Session Context:** Trusted metadata identifying impersonation and its associated identities.

Effective application permissions derive from the target's current database authorization state, not from the original Admin's privileges.

### D04 — Current Eligibility

On protected requests, the backend must verify that:

- The original actor still exists, is active and remains Admin.
- The effective target still exists, is active and is not Admin.
- The impersonation session is structurally valid and unexpired.

This version adopts **current eligibility**, not permanent revocation.

If eligibility is restored before token expiration, the same session may become eligible again. Permanent session revocation requires a separate mechanism and is not included in this ADR.

### D05 — In-Flight Requests

Sensitive state-changing operations must use transactional authorization revalidation and appropriate coordination with concurrent RBAC mutations.

Existing RBAC writes must revalidate both identities inside the protected transaction where applicable.

Middleware-only authorization is insufficient to guarantee that an in-flight write cannot commit after a conflicting privilege transition.

Operations without a demonstrated transactional safety boundary must be identified and gated from impersonation where required.

### D06 — Session Duration

Impersonation sessions have a maximum lifetime of **600 seconds (10 minutes)** from issuance.

Ordinary refresh-token mechanisms must not extend impersonation sessions.

New impersonation requires a new authorized issuance process.

Token validation must enforce the session type, issuer-defined claims, signature and expiration constraints.

### D07 — Audit Attribution

Audit context must distinguish the original actor and effective user.

**Phase 1:**
- Propagate trusted dual identity.
- Add structured actor/target correlation.
- Avoid recording credentials, full JWTs or sensitive request bodies.

**Phase 2:**
- Implement durable audit storage.
- Define transactionally consistent audit behavior for critical writes.
- Establish retention, access control and recovery procedures.

Structured logs alone do not satisfy durable transactional audit requirements.

### D08 — Legacy Sessions

Previously issued impersonation tokens lacking the approved session contract must not remain valid after the secured rollout.

Existing ordinary login tokens must not be invalidated unintentionally.

Transition requires explicit token-version handling and coordinated backend deployment.

### D09 — Socket Restrictions

Impersonated WebSocket/Socket.IO sessions must not retain privileged access without equivalent session validation.

Until supported and verified, impersonated sessions must be restricted from protected socket operations or rejected.

Existing connected sessions require a defined migration/disconnection procedure.

### D10 — Issuance Consistency

Actor and target eligibility must be checked against an appropriately coordinated authorization snapshot.

Token issuance must respect the existing RBAC synchronization contract.

No token should be returned based on authorization state invalidated before the defined issuance linearization point.

### D11 — API Compatibility

Existing legitimate POS workflows should remain compatible wherever security permits.

Any incompatible session or authorization change must be documented, regression-tested and included in rollout planning.

### D12 — Release Gate

Impersonation must not be declared production-ready until:

- Trusted identity propagation is verified.
- Lifecycle policy is enforced.
- Issuance concurrency is verified.
- Critical mutation/audit requirements are satisfied.
- Legacy token and socket transition is verified.
- Authorized HTTP/PostgreSQL tests pass.
- Independent security review is accepted.

## 3. Consequences

**Benefits**
- Clear accountability.
- Reduced risk of privilege confusion.
- Defined session expiration and eligibility.
- Better concurrency guarantees.
- Explicit security and operational acceptance criteria.

**Costs / Trade-offs**
- Additional database authorization reads.
- Possible transaction contention.
- Potential compatibility changes for existing POS sessions.
- Additional auditing infrastructure.
- Coordinated deployment requirements.

## 4. Implementation Sequence

1. MLS-SEC-003 — Trusted Dual Identity & Audit Context
2. MLS-SEC-004 — Session Lifecycle Enforcement
3. MLS-SEC-005 — Issuance Consistency & Transaction Coordination
4. MLS-SEC-006 — Authorized HTTP/PostgreSQL Verification
5. MLS-SEC-007 — Independent Security Review

Durable audit and deployment-readiness tasks must be tracked separately and completed before enabling critical production impersonation workflows.

## 5. Out of Scope

- Permanent token revocation infrastructure.
- Full redesign of authentication architecture.
- Unrelated RBAC policy changes.
- Generic order/payment idempotency remediation.
- POS offline F02/F03 remediation.
- Database migration without separate approval.

## 6. Acceptance

This ADR authorizes the policy and phased implementation approach.

It does not constitute acceptance of an implementation, security test result, or production deployment.