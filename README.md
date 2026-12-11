<div align="center">

---

## Overview

This repository provides the REST and real-time backend shared by the Maison Lucas POS, customer ordering web application and kitchen/expeditor display. It centralises business rules so prices, availability, table sessions, order status and payment records remain consistent across every client.

## System context

```mermaid
flowchart LR
    POS["POS Desktop"] -->|REST + Socket.IO| API["Restaurant API"]
    Customer["Customer Web"] -->|QR session + REST| API
    Kitchen["Kitchen / Expeditor"] -->|REST + Socket.IO| API
    API --> DB[(PostgreSQL)]
    SePay["SePay Webhook"] -->|Verified bank transfer| API
```

## Core capabilities

| Domain              | Responsibilities                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------- |
| Identity and access | JWT authentication, active-account checks, RBAC and staff impersonation audit support       |
| Tables              | Zones, permanent table QR identities, open-table sessions and transfers                     |
| Ordering            | Staff/customer orders, item lifecycle, special requests, allergens and serving sequence     |
| Menu                | Categories, daily availability, sold-out rules and inventory-linked recipes                 |
| Kitchen             | Station routing, expeditor lifecycle, event logs and completed bill history                 |
| Payments            | Cash, card, bank transfer, vouchers, discounts, VAT and service charge                      |
| Operations          | Business day, cash movements, shifts, receipts and management reports                       |
| Reliability         | Rate limiting, idempotent mutation replay, request validation and transactional persistence |

## Technology

- Node.js and Express 5
- PostgreSQL with Sequelize ORM
- Socket.IO for operational updates
- JSON Web Tokens and bcrypt for authentication
- Jest and Supertest for automated tests
- Swagger UI in non-production environments
- Docker and Railway-compatible deployment configuration

## Local setup

### 1. Requirements

- Node.js 22 or later
- npm 11 or later
- PostgreSQL 15 or later, or Docker Desktop

### 2. Configure the environment

```bash
cp .env.example .env
```

Update the PostgreSQL credentials and generate a unique `JWT_SECRET` containing at least 48 characters. Never commit `.env`.

### 3. Install and run

```bash
npm install
npm run dev
```

The API is available at `http://localhost:5000/api`. Swagger documentation is available at `http://localhost:5000/api-docs` in development.

### Docker alternative

```bash
docker compose up --build
```

## Useful commands

| Command                     | Purpose                                   |
| --------------------------- | ----------------------------------------- |
| `npm run dev`             | Start the API with automatic reload       |
| `npm start`               | Start the production server               |
| `npm test`                | Run all Jest suites serially              |
| `npm run test:coverage`   | Generate test coverage                    |
| `npm run import:data`     | Import menu, table and inventory CSV data |
| `npm run import:vouchers` | Import voucher definitions                |
| `npm run sync:roles`      | Synchronise role permissions              |

## Repository structure

```text
src/
├── config/       Database, environment and Swagger configuration
├── controllers/  HTTP request handlers
├── middleware/   Authentication, validation, rate limit and idempotency
├── models/       Sequelize entities and associations
├── routes/       REST route composition
├── services/     Reusable business operations
└── utils/        Imports, migrations and operational helpers
tests/            Unit and integration tests
```

## Related repositories

- [POS Desktop](https://github.com/BeoGTSDev/restaurant-system-fe-pos)
- [Customer Ordering Web](https://github.com/BeoGTSDev/restaurant-system-fe-csweb)
- [Kitchen / Expeditor](https://github.com/BeoGTSDev/restaurant-system-fe-backoffice)

## Security

Secrets belong only in local or deployment environment variables. Rotate any credential that has ever been committed, restrict production CORS origins, enable database TLS and configure a verified `SEPAY_WEBHOOK_SECRET` before accepting real transfers.

### User-management authorization

`manage_users` grants ordinary staff-account management; it does not grant access
administration. The server applies the following policy:

| Operation                                                    | Required authorization                                                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create a staff account with a role                           | Admin, or both `manage_users` and `manage_roles`                                                                                                    |
| Change a role through `PATCH /api/users/:id`               | Admin, or both `manage_users` and `manage_roles`                                                                                                    |
| Assign roles or configure permissions through `/api/roles` | Admin or `manage_roles`, as before                                                                                                                    |
| Edit/reset PIN/activate/deactivate/delete an account         | `manage_users`; without `manage_roles`, the target's current permissions must be a subset of the actor's permissions and the target cannot be Admin |

This comparison uses current database associations and applies to custom roles as
well as built-in roles. There is no role-name hierarchy. Sending an unchanged
`roleId` while editing an otherwise manageable account remains supported for the
existing POS form. `/api/users/me/pin` keeps its current-PIN verification workflow.

Security corrections: HR/RM accounts with only `manage_users` can no longer create
staff or change roles. Unsupported payload fields (including nested roles,
permissions and TOTP secrets) return 400 instead of being silently ignored.
`roleId`, PIN/password aliases and `isActive` are validated before updates; newly
created accounts remain active, and an explicit `isActive: false` is rejected.
User/role routes check permissions from authentication directly, without legacy
role-name grants or fallback to a stale permission cache. Successful response
shapes and endpoint paths are unchanged.

Run focused regression tests with `npm run test:security`. These use Node's built-in
test runner and execute the actual route/middleware/controller chain with mocked
persistence, token verification and hashing; they do not start the server or write
to PostgreSQL. Run the existing Jest suite separately with `npm test` when project
dependencies are installed. PostgreSQL integration and concurrent permission/role
changes still require validation in an isolated database environment.

### Staff business idempotency boundary (MLS-BE-003)

Generic idempotency is no longer global. It is registered explicitly after staff
authentication and the existing route authorization on the POS offline mutation
surface. No controller or database schema changes are required.

| Method | Path under `/api`                                                           |
| ------ | ----------------------------------------------------------------------------- |
| POST   | `/orders/create`                                                            |
| POST   | `/orders/table/:tableId/bill-adjustments`                                   |
| PUT    | `/orders/table/:tableId/pay`                                                |
| PUT    | `/orders/items/:itemId/status`                                              |
| POST   | `/orders/items/:itemId/cancel`                                              |
| PUT    | `/tables/:id/open`, `/tables/:id/clean`, `/tables/:id/transfer`         |
| POST   | `/orders/:orderId/transfer-items` (also mounted under `/order-transfers`) |
| POST   | `/system/business-day/cash-movements`                                       |

Execution order: body parsing -> authentication -> existing authorization ->
idempotency -> controller -> persisted completion -> JSON response. Order creation
also checks the open business day before idempotency; a closed day returns 423 even
for a completed retry. It does not query or reserve a key when that guard fails.
Business validation inside controllers still runs on the initial execution.

Login/staff-login, impersonation, QR session creation, all user/role management,
SePay payment creation (which returns a client token), webhooks, customer mutations
and other routes do not use this generic cache. Their normal authentication and
provider-specific replay/deduplication behavior is unchanged. No refresh endpoint
is currently registered. An `Idempotency-Key` on an excluded route is ignored by
the generic mechanism; it does not provide duplicate-execution protection there.

For eligible routes, an optional `Idempotency-Key` must contain 1–64 visible ASCII
characters; POS UUID keys remain valid. A SHA-256 digest of the version, staff user
ID and raw key uses the existing unique key column. Existing JSON storage holds
versioned metadata, actor ID, request fingerprint, expiry and the safe JSON result.
Raw keys, JWTs, credentials and request bodies are not stored by this middleware.
Different actors get independent records; retries must use the original actor.
Token renewal for that same staff user does not invalidate a legitimate retry.

The fingerprint binds the HTTP method, exact original path/query and canonical
JSON body. Object-key ordering is ignored; array ordering and value types matter.
Reusing the same actor/key for another resource, payload or transfer alias returns
409. A matching successful retry returns the original JSON/status without running
the controller again, after the route's authentication/authorization guards.
Headers/cookies are never cached or restored. Unexpected credential-field names
or sensitive response headers make a result non-replayable; its body is not stored.

Replay is available for 24 hours from reservation. Expired records remain blocking
tombstones: they return 409 and are not automatically deleted or reused. Pending,
crashed, non-JSON, failed and otherwise non-replayable attempts also return 409 on
retry. Failed responses are sent normally to the first caller but not stored for
replay. A completion-storage failure returns 503 and retains the reservation.
The database unique constraint prevents competing reservations from both executing;
a competing request can receive 409 and retry the identical request later.

Operational compatibility: reconcile legacy raw-key records and ambiguous/expired
attempts before retrying or issuing a replacement key. Never automatically rotate
a key after a 409/503: the business action may already have committed. The existing
POS queue stops at failures and currently needs operator intervention for permanent
conflicts. Drain old backend versions during rollout: an older instance still has
the insecure global cache behavior. Legacy response bodies are never returned by
the new middleware, but existing database records are not purged by this change.

This is fail-closed duplicate suppression, not an exactly-once transaction spanning
the business write and response record. A crash can leave an unresolved reservation;
there is deliberately no lease takeover. Record retention/cleanup needs a separate
plan that preserves duplicate safety. PostgreSQL unique-constraint behavior,
cross-process races, disconnections and live order/payment workflows still require
isolated integration tests. Existing RBAC findings are outside this remediation.

Run `npm run test:idempotency` for registration/dispatch regression tests. They load
the actual server and selected route/middleware source with transport, controller,
credential verification and persistence doubles; they are not HTTP/PostgreSQL E2E
tests. The existing Jest middleware tests were updated to the versioned envelope.

### Authoritative RBAC resolution (MLS-BE-004)

Both authorization import paths now use the same permission-only checker:
`src/middleware/authMiddleware.js` and the compatibility export at
`src/middleware/authorize.js`. Every protected route must run `verifyToken` first.
The checker no longer authenticates implicitly, looks up a role by name, or reads
the legacy permission cache. Existing cache priming/storage may remain, but cached
values are not an authorization source; cache invalidation is not relied upon for
revocation correctness. No database schema or idempotency lifecycle changes apply.

| Resolution state                                         | Behavior                                             |
| -------------------------------------------------------- | ---------------------------------------------------- |
| Fresh loaded `[]`                                      | Authoritative: ordinary permission checks return 403 |
| Fresh loaded permission names                            | Evaluate those names only; no role-name grants       |
| Missing/malformed association or permission data         | 503 `Authorization data unavailable`; no fallback  |
| Database authorization lookup failure                    | 503; no cached response or stale grant               |
| Missing/invalid/expired authentication or absent account | 401                                                  |
| Disabled account                                         | 403                                                  |

A verified database role named exactly `Admin` retains the explicit administrative
bypass after authorization data is resolved, including an empty permission array.
A permission named `Admin`, a permission-shaped custom role name, request fields
and stale JWT role/permission claims do not establish administrative identity.
Dedicated role-management checks now ask for `manage_roles`, relying on the explicit
Admin bypass rather than treating `Admin` as a permission token.

The approved user-management delegation policy is unchanged. Creating staff or
changing roles via user endpoints still requires Admin or both `manage_users` and
`manage_roles`. Dedicated role/permission mutations still allow Admin or
`manage_roles`. The existing read-only `GET /api/roles` exception for `manage_users`
is retained for the POS staff form. Unchanged-role profile edits and self-service
PIN changes remain supported. Target scope compares actual role permissions; a
custom role name alone adds no implicit grant and creates no hierarchy.

Compatibility corrections: accounts relying on role-name grants now receive 403
unless their database permissions authorize the operation. Missing authorization
data and database lookup errors return 503 rather than being replaced by stale data
or classified as an invalid JWT. Explicit revocation to `[]` takes effect on the
next request; authorization still precedes idempotency replay. Permission changes
during an in-flight request remain the separate R03 concurrency concern.

Run `npm run test:security` and `npm run test:idempotency` for mocked regression
coverage of R01/R02/F01 and legitimate workflows. Real HTTP/PostgreSQL verification
and a subsequent independent review are still required. This change does not
resolve R03, POS retry identity/actor ownership, numeric fingerprinting or reservation
recovery, and does not establish production readiness.
