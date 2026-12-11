# MLS-SEC-003-F1 — Write-once trusted auth context

## Scope and investigation

The previous frozen value was assigned to a normal writable/configurable request
property. Production search found verifyToken as the only authContext writer;
no legitimate downstream consumer reassigns it. Routes register authentication
before authorization/controllers. The RBAC HTTP boundary replaces req.user
temporarily but does not replace authContext.

Before: src/middleware/authMiddleware.js cleared the property on entry, then
assigned the validated context. src/utils/authContext.js already creates a fresh,
frozen scalar-only value after JWT/current effective-user resolution. That
factory, JWT verification/issuance and authorization policy are unchanged.

## Binding contract

- src/utils/authContextBinding.js owns preparation and property installation.
- A configurable pre-existing own property is removed without invoking getters,
  preserving previous stale-context cleanup on failed authentication.
- A locked own property (including a previous successful binding or a lookalike),
  inherited context, or non-extensible request fails closed with the established
  generic 503 body: { message: 'Authorization data unavailable' }.
- Authentication is not treated as idempotent on the same request: no existing
  context can substitute for JWT verification or fresh database authorization.
- After successful JWT verification, current effective-user/permissions resolution
  and claim validation, the frozen context is installed as an own data property:
  writable: false, configurable: false, enumerable: true. Enumerability preserves
  the former assignment behavior.
- bindAuthContext refuses an existing property or mutable context. The identity
  factory remains responsible for the context shape and validated claim values;
  a frozen object alone is not proof of authenticated origin.
- Installation occurs before publishing req.user; an installation failure does
  not publish a new effective user or continue to the controller.
- Sequential repeated authentication rejects before another lookup. Overlapping
  calls on the same request can both start a lookup, but only one can install the
  binding/continue; the other fails closed. The first locked context remains intact.
  This is an internal middleware configuration failure, not a new authentication.
- Locked/inherited pre-existing properties cannot safely be erased. They are not
  adopted as trusted authentication; downstream authorization is not continued.
  Error/logging consumers must distinguish authentication failure from success.
- Ordinary and impersonated requests use the same binding behavior.

Strict-mode assignment/deletion throws TypeError; non-strict operations cannot
replace/delete the binding. Redefinition with a different value fails. Context
fields remain frozen and requests receive distinct objects/server-generated IDs.
The request itself remains extensible for normal middleware/controller work.

Property descriptors prevent ordinary accidental mutation; they are not a sandbox
against arbitrary malicious code inside the Node.js process.

## Verification

New tests: tests/authContextBinding.test.js, W01–W13 coverage (31 cases).
Existing identity suite: tests/authContext.test.js (32 cases), unchanged.

Focused run: 63/63 PASS. Full current Jest suite: 244/244 PASS, 20 suites.
RBAC: 74/74 PASS. Idempotency: 49/49 PASS. Syntax/diff checks: PASS.
Tests use synthetic identities and persistence doubles; the unit setup mocks
dotenv and disables PostgreSQL connections. No database bootstrap is run.

Commands (NODE_PATH points to the existing dependency sandbox):

```powershell
node "$env:NODE_PATH/jest/bin/jest.js" --runInBand --config tests/qa/jest.unit.config.cjs --runTestsByPath tests/authContextBinding.test.js tests/authContext.test.js
node "$env:NODE_PATH/jest/bin/jest.js" --runInBand --config tests/qa/jest.unit.config.cjs
node tests/userManagement.security.cjs
node tests/idempotencyBoundary.security.cjs
node --check src/utils/authContextBinding.js
node --check src/middleware/authMiddleware.js
node --check tests/authContextBinding.test.js
git diff --check
```

PostgreSQL/concurrency: BLOCKED / NOT RUN under the existing approval restriction.
No blocked workflow is retried. HTTP tests use actual Express/JWT with model
doubles; they are not PostgreSQL integration or production-readiness evidence.

## Deferred work

This closes the ordinary replacement/deletion gap identified as SEC003-R1-01.
It does not enforce impersonation TTL, original-actor eligibility, nested/session
rules, token versions, refresh/legacy invalidation, Socket.IO policy, issuance
coordination, structured logging or durable transactional audit. Those remain
separate ADR-SEC-001 tasks. No schema/dependency/idempotency/advisory-lock change.

Independent review should focus on descriptor semantics, duplicate/reentrant
authentication, pre-existing accessor/locked/inherited properties, failure paths,
the createAuthContext-to-binding trust boundary and unchanged effective-user RBAC.
