# MLS-SEC-004 — Impersonation session lifecycle

Historical SEC-004 baseline: the later issuance/RBAC in-flight changes are described
in MLS-SEC-005-consistency.md. Its narrower coordinated boundary supersedes the
effective-user-only RBAC/issuance limitations below; non-RBAC business risks remain.

Scope: HTTP authentication lifecycle, issuer token lifetime/claims, explicit nested
denial and fail-closed Socket.IO handshake restriction. Not a deployment approval.

This document supersedes the legacy-token acceptance/lifecycle descriptions in
the historical SEC-003/F1 reports. The approved ADR text is unchanged.

## Before/after compatibility matrix

| Flow | Before SEC-004 | After SEC-004 |
| --- | --- | --- |
| Ordinary email/staff login | 8-hour JWT without impersonation markers | Unchanged |
| Impersonation issuance | 2-hour JWT with impersonatedBy | 600-second JWT, mandatory type/version |
| Protected HTTP | Current effective user/permissions | Also current active original Admin and non-Admin target |
| Nested impersonation | No explicit session-type guard | Explicit 403 before verifyAdmin/controller |
| Refresh | No registered refresh endpoint/store/cookie flow | No refresh mechanism added; refresh route remains absent |
| Legacy impersonation | Structurally valid legacy accepted | Rejected with 401 |
| Socket.IO | Active effective account at handshake | All marked impersonation rejected before DB lookup |
| Business ownership, RBAC delegation, idempotency | Effective user | Unchanged |

## Signed session contract

src/utils/impersonationSession.js defines:

- type: staff-impersonation
- impersonationTokenVersion: numeric 1
- impersonatedBy: positive safe integer, distinct from effective ID (identity factory)
- id: authenticated effective database identity under the existing identity contract
- iat/exp: safe integer timestamps, iat > 0, iat <= current server time,
  exp > current time, exp > iat, exp - iat <= 600 seconds

jsonwebtoken signature/expiration verification still runs first. The lifecycle
validator is only called on verified payloads. It runs before database resolution
and again after impersonation eligibility lookups, so expiration during lookup
does not publish an already-expired context.

Any signed impersonatedBy or impersonationTokenVersion marker, or the exact new
session type, classifies a payload as impersonation for rejection/validation.
Ordinary login issuers never emit those markers. The previous issuer always
emitted impersonatedBy; supported legacy sessions are therefore distinguishable.
Removing a claim from a signed JWT does not preserve its signature. There is no
server-side inference from role/permission claims or client body/query/headers.

The classification relies on the inspected repository's issuers. Unseen external
issuers must be inventoried before rollout; a separately minted unmarked token
cannot retrospectively be identified as impersonation from its target ID alone.

## Authentication and eligibility

src/middleware/authMiddleware.js still loads current effective role/Permissions.
It constructs the validated local auth context, then for impersonation:

1. Rejects an effective database Admin target.
2. Loads originalActorId with its current role association.
3. Requires that actor to exist, remain active and have exact role name Admin.
4. Rechecks the time contract and installs the existing frozen write-once context.

Actor permissions are not granted to the target. Role-name lookalikes or a
permission string named Admin do not establish actor eligibility.

HTTP classifications:

| Condition | Status |
| --- | --- |
| Expired/malformed/legacy impersonation token | 401 |
| Deleted effective user | Existing 401 |
| Disabled effective user | Existing 403 |
| Target promoted to Admin; actor deleted/disabled/demoted | 403 |
| Unresolved role data or database dependency failure | 503 |
| Nested impersonation | 403 |
| Repeated/conflicting request-context binding | Existing generic 503 |

No context is installed and no controller continues on lifecycle rejection.
Repeated authentication retains the first protected context but does not adopt it
as proof for another authentication attempt. Overlapping same-request calls can
start two lookups; only one binds/continues, the other returns 503. Supporting
concurrent authentication/response writers on one request is not a new feature.

Eligibility is current, not permanent revocation: restoring actor eligibility
before the same token expires can make it usable again. No revocation store added.

## Issuance and refresh

src/routes/userRoutes.js uses verifyToken -> rejectNestedImpersonation -> verifyAdmin
before impersonateUser. The controller preserves the response envelope and target
checks, rejects unresolved target role data, and signs the new 600-second contract.
Client payload cannot select lifetime, version or original actor.

Ordinary login code and its 8-hour TTL are untouched. No refresh endpoint, refresh
token store or cookie-based renewal was found. POST /api/auth/refresh remains 404
for ordinary and impersonated requests. This is verification of existing absence,
not a claim that a new refresh service was implemented. Any future refresh flow
must explicitly refuse impersonation. A fresh credential-based login is separate
authentication, not refresh of the impersonation token.

## Socket.IO

src/realtime/createSocketServer.js rejects every verified marked impersonation
handshake, including legacy/malformed versions, before any User lookup. There is
no equivalent per-packet impersonation lifecycle boundary, so no impersonated
socket is admitted. Normal active-user socket authentication remains unchanged.

The guard runs only on new handshakes. Already-connected sockets in old processes
are not retroactively examined. Drain/restart/disconnect all old socket processes
as part of a separately approved coordinated rollout. New workers alone cannot
secure an old worker's connected sessions. Socket tests execute the actual
production callback with a Server transport double, not a real client/E2E rollout.

## Verification

49 focused lifecycle cases cover:

- Valid session, second 599/600 expiry boundary and expiry during DB resolution.
- Actor demotion/disable/delete/restoration and target promotion/disable/delete.
- Database dependency/unloaded association failures; exact Admin/current target RBAC.
- Actual registered nested/issuance routes, output envelope and 600-second claims.
- Unauthorized/anonymous issuance; ordinary staff login 8-hour token behavior.
- Refresh route absence, legacy rejection and malformed type/version/actor/time claims.
- Effective-user ownership/permission revocation, repeated/overlapping authentication.
- Production socket callback restrictions and ordinary handshake compatibility.
- Issuance console output does not contain the synthetic issued JWT.

Date.now is controlled deterministically; JWT signing/verification and Express are
real, database operations are association-aware doubles. The login test doubles
password comparison; it is not password-authentication/PostgreSQL integration.

Results: focused lifecycle + identity + binding 112/112 PASS; full Jest 293/293 PASS
(21 suites); RBAC 74/74 PASS; idempotency 49/49 PASS. Syntax/diff checks PASS.

Commands using the existing sandbox dependencies (no installation):

```powershell
node "$env:NODE_PATH/jest/bin/jest.js" --runInBand --config tests/qa/jest.unit.config.cjs --runTestsByPath tests/impersonationLifecycle.test.js tests/authContext.test.js tests/authContextBinding.test.js
node "$env:NODE_PATH/jest/bin/jest.js" --runInBand --config tests/qa/jest.unit.config.cjs
node tests/userManagement.security.cjs
node tests/idempotencyBoundary.security.cjs
git diff --check
```

PostgreSQL/concurrency BLOCKED / NOT RUN: the existing approval restriction remains.
No bootstrap, migrations or blocked workflow executed. No production readiness claim.

## Rollout and remaining gates

- No deployment performed. Legacy impersonation immediately fails on updated workers;
  ordinary tokens remain accepted under their existing lifetime/current-user checks.
- Mixed versions are not a secure rollout: old workers can accept legacy sessions,
  ignore the new actor/target lifecycle checks and admit impersonated sockets.
  Drain old HTTP/socket workers and coordinate traffic cutover/reconnects.
- Issuer/verifier clocks must be synchronized. No clock tolerance or extra lifetime
  is introduced; an ahead-of-time issuer can cause temporary rejection elsewhere.
- POS stores the original Admin session and offers Return to Admin; it is an ordinary
  session and is still checked against current DB eligibility when used. The new
  impersonation TTL does not extend or revoke that separate original token.
- POS Axios currently clears effective login state/redirects to login on 401.
  Its 403 handling does not automatically restore Admin. Ten-minute expiry and
  lifecycle denial therefore need explicit UX/smoke verification; frontend unchanged.
- POS offline replay may retain an expired impersonation credential/queued work.
  Backend rejection remains authoritative; do not automatically replay such work as
  the original Admin because this changes attribution/authorization. Reconciliation
  and offline account/session concerns remain separate frontend/ADR acceptance work.
- HTTP actor/target reads are separate, not a coordinated authorization snapshot.
  Middleware eligibility is not guaranteed through a later business commit. Existing
  authorizationWrite revalidates only the effective user, not original actor lifecycle.
  SEC-005 must address issuance and in-flight dual revalidation/gating of unsupported
  sensitive writes. This task does not change the RBAC mutex/transaction protocol.
- Structured actor/target log emission, durable transactional audit, operational
  retention/recovery, authorized PostgreSQL verification and independent security
  acceptance remain gates. Do not enable critical production impersonation based
  on this lifecycle implementation or mocked tests alone.
