# MLS-SEC-003 — trusted dual identity, Phase 1

The ADR file is an exact copy of the approved text, including its original
"Implementation Status: Not Started" marker. This document records the narrower
SEC-003 implementation progress and blockers; it does not amend the policy.

## Contract

Only `verifyToken`, after JWT signature verification and current effective-user
resolution, constructs the frozen `req.authContext` object:

| Field | Meaning |
|---|---|
| isImpersonated | Verified payload owns a structurally valid impersonatedBy claim |
| effectiveUserId | Current database user ID; also req.user.id |
| originalActorId | Signed original actor ID for impersonation; null for ordinary requests |
| impersonationTokenVersion | Valid optional signed metadata; null when absent |
| requestId | Server-generated random UUID; never taken from headers/body/query |

req.user retains its existing shape, current role and effective permissions. The
original actor is not loaded, verified as a current Admin, or granted privileges
by this task. Version metadata does not mean ADR compliance or supported lifecycle
version. Existing legacy impersonation tokens remain accepted when their identity
claims are structurally valid. Malformed attribution/version combinations receive
401 without trusted context; unresolved database identity remains a 503 failure.
Positive numeric-string ordinary subjects remain compatible. Attribution IDs must
be positive safe integer numbers, as emitted by current issuance. Same-identity
attribution is rejected as structurally inconsistent with current issuance.

Flow: signed JWT -> verifyToken -> fresh effective user/permissions -> authContext
-> existing authorization -> controller/business write. RBAC transaction wrappers
continue to reload req.user; the separate immutable context remains available.
This context is an authentication snapshot, not transactional actor revalidation.

## Existing consumers and compatibility

- authMiddleware/authorize/userManagementPolicy use the effective role/permissions.
- authorizationTransaction temporarily reloads the effective req.user.
- orders, payments/receipts, kitchen, inventory, transfers, system cash operations
  and shifts use effective IDs for ownership/attribution. No business columns change.
- productController availability checks also continue to use the effective role
  and permissions.
- idempotency continues to namespace by effective req.user.id; it is untouched.
- Socket.IO uses its independent authentication in server.js; it is untouched.
- POS responses and issuance claims/TTL are unchanged. authContext is not added to
  production response bodies. Only test routes expose it for assertions.

Direct req.user consumers inspected: middleware/authMiddleware.js,
middleware/idempotency.js, services/authorizationTransaction.js and controllers/
userController.js, productController.js, orderController.js, kitchenController.js,
paymentController.js, orderTransferController.js, operationalTransferController.js,
tableController.js, shiftController.js, systemController.js and inventoryController.js.
userManagementPolicy/accessPolicy receive the effective actor as an argument.

## Logging integration blocker

Discovery found Morgan text access logging and ad-hoc console statements, not a
safe structured audit logger/interface. Per the task's conditional requirement,
this phase does not invent a logger/framework or change existing log formats.
The scalar-only context is the trusted correlation input for a subsequent explicit
logging integration; it is NOT an emitted event or durable audit record.

Future integration must combine context with a server-defined operation ID,
timestamp, outcome and entity correlation. HTTP completion must not be labelled a
committed business event without actual transaction outcome evidence. Do not log
JWTs, auth headers, PINs/passwords, request bodies or profile objects. Existing
business records keep effective ownership; a future audit stream distinguishes
the initiating actor. Audit sink, retention, delivery/failure semantics and durable
transactional storage remain separate work. No audit write was added to transactions.

I07/I08 tests check the safe correlation INPUT only. I09 checks identity propagation
through an HTTP business-write double, not persisted or emitted audit attribution.
Actual structured logging integration remains blocked pending a defined interface.

## Deferred ADR-SEC-001 enforcement

SEC-004: current original-Admin and target eligibility, target-Admin invalidation,
nested impersonation denial, 600-second maximum lifetime, refresh restrictions,
strict session/version validation, legacy rejection and socket restrictions.
SEC-005: issuance coordination and dual eligibility revalidation inside protected
transactions; gate unsupported sensitive operations where required.
SEC-006: separately authorized isolated HTTP/PostgreSQL/concurrency verification.
SEC-007: independent review. Durable audit and deployment/connected-socket transition
remain separate release gates. Current eligibility is not permanent revocation.

This phase does not make impersonation ADR-compliant or production-ready.

## Verification boundaries

`tests/qa/jest.unit.config.cjs` mocks dotenv, supplies synthetic configuration and
disables pg.Client.connect. It runs actual HTTP/JWT tests with persistence doubles,
not PostgreSQL integration. The existing cluster runner was not executed in this
phase because the earlier automatic approval restriction remains in force.
