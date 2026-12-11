# MLS-SEC-005 — Issuance and in-flight RBAC consistency

Implementation handoff, not automatic acceptance. Independent security/concurrency
review is mandatory. No deployment or SEC-006 execution is authorized by this file.

## Evidence and baseline

The SEC-004 lifecycle remains in src/middleware/authMiddleware.js and
src/utils/impersonationSession.js. The protected context remains in
src/utils/authContext.js and src/utils/authContextBinding.js, unchanged.

The existing protocol in src/services/authorizationTransaction.js is reused
unchanged: managed READ COMMITTED transaction, existing local timeouts and
pg_advisory_xact_lock(1296847669, 1), acquired before authorization reads.

All registered user/role RBAC writers already use authorizationWrite. Maintenance
RBAC writers initData and syncRoleAccess use withRbacTransaction. No mutex is added
to unrelated order/payment/inventory/business transactions.

## Before and after

Before: HTTP middleware read the original Admin, the impersonation controller read
the target separately, signed a JWT and immediately responded. A concurrent RBAC
writer could invalidate those reads before issuance completed.

After: src/services/impersonationIssuanceService.js reloads both actor and target
inside the existing coordinated transaction. It returns only a scalar authorized
DTO after managed COMMIT resolves. src/controllers/userController.js signs the
JWT and emits the existing response envelope only afterward. A failed authorization,
lock or commit never reaches token signing. Signing failure after commit returns
generic 503 without a token; the authorization transaction itself is read-only.

Before: authorizationWrite revalidated only the effective user after acquiring
the mutex. After: impersonated writes also revalidate original actor lifecycle and
reject effective targets that have become Admin, all in the same transaction.

## Serialization contract

Precondition: all competing online/maintenance RBAC changes to users, roles and
role-permission associations participate in the same advisory mutex. Direct SQL,
external services or future writers that ignore it are not covered automatically.

Issuance:

1. Existing HTTP authentication/nested/Admin guards run first.
2. Start the existing managed transaction and acquire the advisory mutex FIRST.
3. Reload actor with role/permissions, require active exact Admin; reload target,
   require active, resolved non-Admin role/permissions under the existing contract.
4. Return an authorized safe DTO from the callback; COMMIT while still holding the
   transaction-scoped lock is the authorization linearization point.
5. After successful commit/lock release, sign the existing version-1, 600-second
   session and return the existing response shape. No JWT or HTTP response is
   produced while an authorization decision is uncommitted.

No provider/network calls, logging sink writes or token signing occur inside the
issuance critical section. No schema, lock key/order, isolation level, timeout or
retry policy changes are introduced.

Valid serial orderings:

- Revocation commits first: queued issuance sees committed ineligibility and denies.
- Issuance authorization commits first: issuance may complete even if revocation
  commits before its HTTP response arrives. Subsequent token use must pass SEC-004
  current eligibility; revocation does not cancel an already committed decision.
- Protected RBAC write commits first: later revocation does not undo its effects.
- Revocation commits first: a queued impersonated RBAC write revalidates both
  identities and target permissions under the lock before reaching its handler.

Protected user/role writes:

- Capture the existing immutable context and the credential in request-local
  closure state only. No timing/token field is added to req.authContext.
- After lock acquisition, reverify the signed session/expiry and match its IDs and
  version to the trusted context. Reload effective user and original Admin in the
  SAME transaction. Require active non-Admin effective target, active exact original
  Admin, resolved associations and the effective user's required permissions.
- Keep the existing handler transaction and buffered JSON response. Recheck the
  session before returning successful callback completion. Expiry while waiting
  for the lock or inside the handler rolls back and discards buffered success.
- Preserve the existing req.user restoration and transaction cleanup.

An authorized operation may itself change eligibility (for example a target with
manage_roles assigning a role under the approved delegation policy). The operation
is authorized against pre-write state and may commit; future requests are evaluated
against the new eligibility. No new role hierarchy or self-change policy is added.

Session checks are at transaction entry and before callback completion, not a
claim that client receipt or uncertain/slow COMMIT acknowledgement occurs before
expiry. Real PostgreSQL behavior, commit/network uncertainty and operational timing
require independent verification.

## Failure handling

Existing deliberate domain statuses/envelopes remain intact. Issuance uses the
same conflict classification: 55P03/40P01/40001 -> 409, no automatic retry. Unknown
authorization transaction/dependency/commit failures -> generic 503, no raw SQL,
driver details, secrets or token in the response. New protected-session denials
are 401/403 as appropriate and roll back before success is emitted.

The existing validation metadata handling remains in authorizationWrite. No broad
catch-and-continue path is added. On uncertain business COMMIT, a 503 does not
prove the database rolled back; reconcile before retrying state-changing requests.

## Writer coverage and non-RBAC gate proposal

See MLS-SEC-005-writer-coverage.md for every registered mutation path/alias and
identified GET side effects, with repository-relative path:line evidence.

Covered: coordinated impersonation authorization; five user/PIN writers and six
role/permission writers. The same mutex also coordinates existing maintenance
RBAC writers. Middleware-only checks do not make ordinary business writes safe
against eligibility changes after authentication.

Proposal for a SEPARATE task: explicit default-deny impersonation gate for unsafe
mutations, placed after verifyToken and BEFORE uploads, idempotency or controller
side effects, with an allowlist for demonstrated coordinated operations. Include
GET side effects (product availability reset, kitchen history snapshots, roster
normalization, payment-status expiry persistence); checking HTTP method alone is insufficient. Do not gate customer
QR or provider webhook flows as if they were staff impersonation.

That gate is NOT implemented here: it changes POS/business availability contracts
and requires endpoint/client rollout review. Until separately resolved, do not
enable critical production impersonation workflows across these business paths.

## Tests and actual verification

tests/impersonationConsistency.test.js contains 33 deterministic cases using actual
Express routes/controllers/security services. The mutex queue, transactions, staged
writes, COMMIT/ROLLBACK and failures are TEST DOUBLES, not PostgreSQL guarantees.

Cases include both serial orderings for issuance/RBAC writes; actor demotion,
disable/delete, target promotion/disable/delete, target permission revocation,
post-commit signing/response ordering, no signing on failed commit, signing failure,
original-actor lookup failure, expiry during lock wait/handler, staged-write rollback,
context/token identity mismatch, lock/deadlock/serialization error classification,
and release/identity isolation after denial. Existing ordinary login, lifecycle,
delegation, validation, idempotency and RBAC tests remain applicable.

Results: focused consistency 33/33 PASS; full Jest 326/326 PASS, 22 suites;
RBAC 74/74 PASS; idempotency 49/49 PASS. Syntax and git diff --check PASS.

```powershell
# NODE_PATH points to existing sandbox dependencies; no install performed.
node "$env:NODE_PATH/jest/bin/jest.js" --runInBand --config tests/qa/jest.unit.config.cjs --runTestsByPath tests/impersonationConsistency.test.js
node "$env:NODE_PATH/jest/bin/jest.js" --runInBand --config tests/qa/jest.unit.config.cjs
node tests/userManagement.security.cjs
node tests/idempotencyBoundary.security.cjs
git diff --check
```

PostgreSQL authorization/concurrency/R03 integration: BLOCKED / NOT RUN under the
existing approval restriction. No isolated-cluster runner, migrations or bootstrap
was executed. Mocked concurrency is not real PostgreSQL verification.

## Remaining risk register

| Risk | Verified boundary / remaining work |
| --- | --- |
| Non-RBAC business writes | Existing transactions do not coordinate with this RBAC mutex or dual eligibility; separate gate/design required |
| GET side effects | Include them in gate/revalidation scope; method-only mutation detection misses them |
| Durable transactional audit | Not implemented; ownership remains effective-user attribution |
| Structured audit logging | Context availability is not emitted audit; separate interface/failure/retention work |
| Mixed-version deployment | Old replicas may issue outside the mutex or skip dual validation; coordinated drain/cutover required |
| Active sessions/sockets | SEC-004 handshake rejection does not retroactively disconnect old sockets; deployment verification pending |
| Global mutex contention | Issuance adds short reads to the same queue; existing user password hashing/maintenance can hold it longer; measure before rollout |
| Non-participating writers | Direct SQL, schema maintenance and unseen services require inventory/operational controls; do not assume advisory lock covers them |
| COMMIT/network uncertainty | Failed/unknown issuance outcome emits no token; business write outcome may be uncertain, requiring reconciliation |
| Clock and response delay | 600-second contract preserved; commit/receipt time and synchronized clocks remain operational concerns |
| PostgreSQL verification | Real lock release, isolation, cross-process ordering and R03 rerun remain BLOCKED, not proven by doubles |

No full ADR compliance, production readiness or automatic acceptance is claimed.
Stop here for independent security/concurrency review; do not automatically start SEC-006.
