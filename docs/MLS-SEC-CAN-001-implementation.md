# MLS-SEC-CAN-001 — Implementation handoff

Implementation date: 2026-11-12. CAN-POL-001 was approved on 2026-11-11.
This document is an implementation handoff, not independent acceptance or production readiness.

## A. Executive summary

Shared persisted-item cancellation now verifies current requester/approver database
state, requires per-operation supervisor PIN, rejects self-approval and impersonation,
and checks item/order/table eligibility before any protected write. Explicit item
cancellation, generic status cancellation and kitchen CANCEL use the same service.
Items, order totals and KitchenEvent records share one managed transaction. Success
Socket.IO notifications run only after that transaction resolves.

## B. Approved policy mapping

- C1: current active requester with effective create_order/update_order; a different
  active approver with exact role Admin/RM/AssistantManager/Leader. Ambiguous staff
  codes fail closed. Client approval assertions are not authorization sources.
- C2: bcrypt compares a four-digit string PIN with existing User.password. No new
  credential storage or reusable approval token. Dedicated failed-request limits
  apply before idempotency: 5 per 15 minutes by IP and by requester. These stores
  are process-local; distributed enforcement is NOT verified or implemented.
- C3: trusted context is required, remains unchanged, and impersonation cancellation
  is rejected before idempotency. Administrative test-reset also rejects impersonation.
- C4: supported unserved states are Pending/Fired/Cooking/Ready/Pickup/Remake;
  Served, prior served evidence, Cancelled, prior cancellation, BillCheck, paid and
  unsupported states are rejected. Draft UI is untouched. Inventory reversal is
  stopped under G5 because historical exact consumption is not proven.

## C. Route coverage

| Route | Boundary |
| --- | --- |
| POST /api/orders/items/:itemId/cancel | shared cancellation service |
| PUT /api/orders/items/:itemId/status with Cancelled | same service; existing route permission remains an additional gate |
| POST /api/kitchen/actions with CANCEL | same service and atomic cancellation batch |
| Other generic/kitchen status changes | compare-and-set prevents stale cancellation overwrite; served evidence retained |
| POST /api/kitchen/return | refuses cancelled source/destination; conditional update protects stale requests |
| POST /api/orders/:orderId/transfer-items and /api/order-transfers alias | locked table/order eligibility prevents settled/bill-locked parent laundering |
| POST /api/orders/reverse/:transferId and /api/order-transfers alias | equivalent terminal/bill-state guards before reversal |
| POST /api/auth/authorize-supervisor | unchanged identity lookup; NOT proof of cancellation approval |
| POST /api/system/test-reset | development maintenance only; impersonation denied, ordinary reset remains separate maintenance semantics |

No whole-order business cancellation endpoint was added. Empty-order cancellation
labels caused by transferring all items remain transfer bookkeeping, not stock reversal.
Administrative reset is not presented as a PIN-approved restaurant cancellation.
Its broader maintenance policy remains a separate acceptance boundary.

## D. PIN verification and client migration

The Product Owner separately approved the incompatible request migration. All real
cancellation requests now require these JSON fields, in addition to path/action/itemIds:

```json
{
  "approverStaffCode": "<different eligible staff member>",
  "approverPin": "<four-digit PIN string>",
  "reason": "<nonempty, maximum 160 characters>"
}
```

Never store this PIN in offline queues, logs, telemetry or reusable approval objects.
The service does not persist or return it. The reason limit matches KitchenEvent's
existing VARCHAR(160). Existing generic idempotency is unchanged; offline credential
handling/client migration is not implemented by this task.

Old approvedBy-only payloads return 400. POS and kitchen clients were NOT modified;
their cancellation UIs need a separately scoped migration before use with this API.
The former staff-code lookup alone is insufficient. An Admin account with only a
non-four-digit login password cannot approve through this four-digit staff-PIN API;
no credentials were created or reset.

## E. Domain states

| State/evidence | Ordinary cancellation |
| --- | --- |
| Local unsubmitted draft | client discard unchanged; no persisted cancellation |
| Pending | supervisor PIN + reason; no inferred stock restoration |
| Fired/Cooking/Remake | supervisor PIN + reason, if no prior served evidence |
| Ready/Pickup | supervisor PIN + reason, if no prior served evidence |
| Served, servedAt present, previousStatus Served | reject 409 |
| Cancelled or cancelledAt present | reject 409; no repeated accounting |
| Table BillCheck/CustomerPaid, parent Paid/Cancelled | reject 409 |
| Legacy Fail or unknown state | fail closed; no invented state transition |

Existing served timestamps/known served-state evidence are preserved by relevant
status writers. When a legacy Served row lacks servedAt, prior updatedAt is used
as an eligibility marker; this is not a reconstruction of the historical serving time.
Unknown erased legacy history cannot be recovered from current source/model data.

## F. Inventory

No automatic daily-quantity or ingredient restoration is performed. Order creation
already debits resources; current recipes/statuses do not prove exact historical
consumption or whether preparation consumed them. G5 blocks the reversal portion.
Cancellation reduces the order total but retains stock deductions. A future reversal
workflow needs separately reviewed evidence and policy; no schema was invented.

## G. Transactions and notifications

Cancellation reuses the unchanged RBAC transaction helper/key/timeouts for its own
requester/approver eligibility. It does not wrap unrelated business mutations.
Business locks are tables -> orders -> items, sorted within each class, with ownership
rechecks after discovery. Transfer guards use tables -> orders. Real PostgreSQL
deadlocks/isolation/cross-process behavior remains unverified.

All cancellation batch targets validate before writes. Item/order/KitchenEvent
failure rolls back through the managed transaction. 55P03/40P01/40001 map to 409;
unknown transaction failures map to sanitized 503. A 503 after uncertain COMMIT
does not prove rollback. Reconcile before retrying with a new operation identity.
Post-commit Socket.IO failure/delivery is not durable; no outbox was introduced.
Non-cancellation kitchen batch atomicity remains outside scope.

## H. Files

New: docs/adr/CAN-POL-001-cancellation-policy.md, this handoff,
src/services/cancellationService.js, src/middleware/cancellationGuard.js,
tests/cancellationPolicy.test.js, tests/cancellationRoutes.test.js,
tests/cancellationIndirect.test.js.

Updated only relevant portions of controllers orderController/kitchenController/
orderTransferController, routes orderRoutes/kitchenRoutes/systemRoutes,
src/config/openapi.js, and tests/idempotencyBoundary.security.cjs. The last change
mocks rate-limit HTTP transport in its VM dispatcher; real rate-limit behavior is
covered by cancellationRoutes.test.js. Generic idempotency source is untouched.

## I. Verification

Commands from the backend directory, using already installed dependencies:

```text
node node_modules/jest/bin/jest.js --config tests/qa/jest.unit.config.cjs --runInBand --runTestsByPath tests/cancellationPolicy.test.js tests/cancellationRoutes.test.js tests/cancellationIndirect.test.js --silent
node node_modules/jest/bin/jest.js --config tests/qa/jest.unit.config.cjs --runInBand --silent
node tests/userManagement.security.cjs
node tests/idempotencyBoundary.security.cjs
node --check <each changed JavaScript/CJS file>
git -c core.safecrlf=false diff --check
```

Focused cancellation: 106/106 PASS. Full Jest: 432/432 PASS, 25 suites.
RBAC: 74/74 PASS. Idempotency: 49/49 PASS. Syntax and git diff --check: PASS.
All tests use synthetic fixtures/doubles; the unit configuration disables PostgreSQL
connections and Jest cache. PostgreSQL mutation/concurrency tests: BLOCKED / NOT RUN.
No live mutation endpoints were exercised.

## J. Compatibility

Paths and existing success envelopes remain. Additional 400/403/409/429 responses
enforce the approved policy. Alternate cancellation paths retain their original
route permissions plus the shared requester/approver checks. Normal transfer and
reverse-transfer positive cases are covered. Ordinary frontend cancellation remains
incompatible until migrated; do not represent the existing UI as end-to-end verified.

## K. Remaining boundaries

Inventory reversal G5, multi-replica rate-limit storage, historical data uncertainty,
administrative-reset policy, full whole-order/refund semantics, durable notifications,
frontend/offline credential migration and real PostgreSQL verification remain open.
Cancelling all items preserves existing parent-order semantics; this task does not
invent empty-bill closure/refund rules.

## L. Preservation

No install, migrations, schema edits, database mutations, commits, pushes, resets,
stashes or branch changes. src/models/index.js SHA256 remains
3dbed3423690fa42f882464b2d92d87b435738ee5bbfd5d17021b8a6a38e153a.
Generic idempotency source and the RBAC transaction protocol were not edited.

## M. Independent review

An independent source review identified served-history and indirect transfer
eligibility gaps during implementation; fixes and regression tests were added.
Final re-review was interrupted before acceptance of the last revision. A complete
independent security/domain review of this revision is still mandatory.

## N. ChatGPT handoff

CAN-001 implements scoped shared item cancellation under approved C1-C4 and an
explicitly approved per-action PIN API migration. No frontend changes/deployment.
Inventory reversal is blocked rather than guessed. Review the final code/tests,
maintenance exception, distributed limiter and isolated PostgreSQL gaps before
scoped acceptance. Do not infer production readiness or begin unrelated tasks.
