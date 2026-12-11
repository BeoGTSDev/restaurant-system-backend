# HTTP API contract and migration plan

## Implemented, without renaming existing endpoints

- `/api-docs` documents all 104 registered API operations across 94 path templates,
  including transfer aliases. `/api-docs.json` serves the OpenAPI 3.0.3 document.
  Servers use `/api`, relative to the docs origin; no hardcoded port or remote host.
- Public login/menu, staff JWT (Bearer or legacy auth-token), QR x-table-session,
  payment x-payment-token and SePay HMAC security contracts are documented separately.
- Phantom `/auth/register` documentation was removed, not exposed as a new route.
- Staff/role delegation, legacy HTTP methods, response envelopes and idempotency
  registration remain intact. Generic operation responses are intentionally open:
  the documentation does not pretend every controller has one uniform envelope.
- Role assignment returns an explicit credential-free user DTO. Password/TOTP/
  refresh fields and any future unlisted fields are not serialized.
- Test reset responds 404 unless NODE_ENV=development AND ENABLE_TEST_RESET=true.
  Production cannot enable it via the flag. Its existing manage_roles gate remains.
  Development mode is NOT proof of database isolation: never enable against shared
  or remote operational data. The POS reset button may now receive 404 by design.
- Payment polling accepts x-payment-token (preferred) or old query token (deprecated).
  A supplied header takes precedence; an invalid header cannot fall back to query.
  Invalid/non-string credentials receive the existing 404 session-not-found result.
  POS and customer web polling now use the header; CORS allows that header.
- Payment status sets Cache-Control: no-store. Customer fetch disables caching;
  POS polling opts out of its explicit offline GET cache/fallback because that
  cache is separate from HTTP cache headers. This is scoped to status polling,
  not an offline ownership/queue redesign. Settlement state must come from live status.
- Morgan URL and referrer fields redact credential-like query parameter values and
  remove URL userinfo/fragments. Existing log files were not rewritten. This is
  focused redaction, not a universal secret detector for arbitrary user-agent text.

## Intentional compatibility changes

The reset gate and removal of credential attributes are security corrections.
All business API paths/methods remain available. Legacy payment query authentication
remains accepted until a separately coordinated client migration removes it.
No pagination/envelope/status-code migration is silently introduced here.

## Proposed canonical contract — NOT implemented

| Current | Candidate new contract |
|---|---|
| POST /users/create | POST /users |
| POST /products/create | POST /products |
| POST /categories/create | POST /categories |
| POST /tables/create | POST /tables |
| PUT /products/:id, /tables/:id, /zones/:id, /roles/:id (partial) | PATCH equivalents |
| POST /roles/:id/assign-user | PUT /users/:userId/role |
| POST /orders/:orderId/transfer-items | POST /orders/:orderId/transfers |
| GET /orders/:orderId/transfer-history | GET /orders/:orderId/transfers |
| GET /order-transfers/all | GET /order-transfers |

These are design conventions, not a claim that verbs in every URL are invalid.
POST remains appropriate for non-idempotent business commands. PUT replacing a
complete permission set is retained. Separate role assignment must retain
manage_roles delegation; do not merge its authorization with profile updates.

Migration sequence: agree/version canonical contract -> add tested compatibility
handlers -> update clients and offline policy/mutations -> drain old queues ->
observe old-route usage -> deprecate/remove only in an announced breaking release.
Idempotency fingerprints include HTTP method and exact original URL; aliases do not
make keys replay-equivalent. Do not rewrite existing queue URLs/keys blindly.

Follow-up contracts: bounded pagination for unbounded users/orders lists; a common
response envelope for new/versioned APIs; explicit conflict/error codes. Preserve
established validation 400 contracts until an approved migration, rather than
globally changing unique failures to 409 as part of documentation work.

## Verification limits

Contract tests compare every documented method/path against static route mounts,
validate OpenAPI with the installed parser, and exercise actual Express/Morgan/JWT
with persistence doubles. They do not prove business E2E or PostgreSQL behavior.
The existing unit setup blocks pg.Client.connect. No database reset, payment,
provider callback, schema synchronization or blocked PostgreSQL workflow is run.
Frontend syntax checks are not a production build. Live restart imports only the
HTTP app to serve Swagger; database bootstrap and Socket.IO startup remain bypassed
as in the previously requested local documentation process.

ADR-SEC-001 lifecycle gaps remain separate work: the docs describe current legacy
impersonation behavior, not the approved-but-not-yet-implemented secured lifecycle.
