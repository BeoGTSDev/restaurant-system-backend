# MLS-SEC-CAN-001-F1 — Remediation and A1 compatibility handoff

Recorded: 2026-11-12. Partial implementation; no automatic CAN-001 acceptance.

## A. Root cause and exact R1 mapping

| Finding | Root cause | F1 result |
| --- | --- | --- |
| Maintenance bypass | systemController.resetTestEnvironment bulk-cancelled active orders without PIN | Order mutation removed; unresolved billing rejects before any reset write |
| BillCheck clean/open | Table state was overwritten without checking existing orders/payment requests | Locked table plus authoritative billing preconditions in the same transaction |
| Active empty parent | Cancellation changed item/total but did not close parent | Fail closed before writes; A1 policy approved but history compatibility gate BLOCKED |

## B. Maintenance remediation

src/controllers/systemController.js now locks the current table set, invokes
assertNoUnresolvedBilling(null, transaction), and performs only the existing
non-cancellation reset. It never invokes Order.update to cancel orders. Flags,
approver IDs, supplied PINs or maintenance assertions do not bypass the guard.
Existing development feature gating, RBAC and impersonation denial remain.
Successful response retains cancelledOrders: 0 and the non-cancellation fields.
Reset with unresolved orders/payment requests is deliberately unavailable.

## C. Table lifecycle remediation

src/services/tableBillingBoundary.js checks orders under the caller's transaction:
only existing terminal Paid/Cancelled parent states pass; unknown/active states
fail closed. A Cancelled parent containing non-Cancelled items requires
reconciliation. A Pending payment request blocks cleanup even if its expiresAt
has passed; this task does not expire, settle or refund payments.

These checks are necessary preconditions under existing status semantics, not a
new certification of financial reconciliation or missing/legacy receipt history.

openTable, cleanTable and deleteTable lock their table first and apply the guard
before writes in a managed transaction. A metadata PUT still cannot assign status.
Whole-table transfer locks both tables in ID order, checks the Ready destination
has no unresolved bill, rejects pending source payments, and checks protected
BillCheck/CustomerPaid source billing before resetting source state. Legitimate
active transfers from an unlocked table to a genuinely empty Ready table remain.
No new Socket event, payment mutation or inventory rule is introduced.

## D. CAN-POL-001-A1 compatibility matrix

| Requirement | Current-source evidence | Result |
| --- | --- | --- |
| Existing order Cancelled state | src/models/Order.js:15 uses STRING; orderTransferController uses Cancelled for empty source | VERIFIED: no new enum needed |
| Existing item states | src/models/OrderItem.js:20-32 includes Served/Cancelled/Remake etc. | VERIFIED |
| Active item set under transaction | cancellationService locks current tables/orders/items | Source support exists; PG concurrency unverified |
| Served history | OrderItem.servedAt/previousStatus; KitchenEvent contains some transitions | PARTIAL: known positive evidence, not proof of complete history |
| BillCheck history | orderController.js:512 updates current Table.status and emits Socket events | BLOCKED: no durable per-order entry history/completeness marker |
| Paid history | Order.paidBy, ReceiptItem.orderId, PaymentTransaction.billSnapshot | PARTIAL: positive evidence exists, legacy/transfer provenance completeness UNKNOWN |
| Order/table/session association | current tableId and mutable table status/version | Does not prove historical table/bill eligibility |
| Unresolved obligations | current orders and Pending payment requests can be identified | No universal settlement/reconciliation completion contract |
| Kitchen notification | existing KitchenEvent and post-commit Socket pattern | Compatible for admitted writes |
| Inventory reversal | order creation debits resources; immutable consumption proof missing | G5 remains BLOCKED |
| No table release/new statuses/schema | technically feasible to leave table untouched | Does not cure history blocker |

## E. Last-item implementation gate

The Product Owner approved A1, including the requirement that the order AND its
history have not entered Served, BillCheck or Paid. This is stronger than checking
the selected item's current status or the current table alone. Current source
cannot prove that negative historical condition for legacy/transferred orders.

No new order lifecycle service or complete immutable transition ledger was found.
Socket delivery is not stored history. Merely setting parent.status='Cancelled'
after a current-state check would silently weaken A1. The policy-dependent
whole-order transition is therefore NOT implemented.

Before any cancellation writes, cancellationService counts non-Cancelled items
remaining outside the selected target set for every locked parent order. If any
parent would become empty, the entire request rejects with 409. It does not leave
a newly active empty order, mark Paid/Cancelled, create receipts/refunds, release
the table/session or restore stock. Partial cancellation retaining another item
keeps the existing successful workflow.

The approved addendum is recorded in docs/adr/CAN-POL-001-cancellation-policy.md;
C1-C4 text remains intact. A separate reviewed history/provenance design is needed
before enabling A1. Existing KitchenEvent/receipt/transfer structures may inform
that design but must not be assumed complete or backfilled with invented history.

## F. Transactions and notification boundaries

Table lifecycle/reset guards and writes share the existing caller transactions.
Cancellation keeps the existing requester/approver/PIN/RBAC mutex protocol and
performs the final-item guard before writes. No global mutex was added to table
or maintenance operations. Success response/Socket notifications follow commit.
Rollback checks are synthetic; actual PostgreSQL interleavings and uncertain
COMMIT remain unverified. The maintenance guard locks the existing table set;
cross-process creation/maintenance races still require isolated verification.

## G. Files changed by F1

- New src/services/tableBillingBoundary.js.
- Updated src/controllers/tableController.js (open/clean/delete/transfer only).
- Updated src/controllers/systemController.js (reset cancellation removed).
- Updated src/services/cancellationService.js (final-item fail-closed guard).
- Updated tests/cancellationPolicy.test.js (realistic remaining item and final-item tests).
- New tests/cancellationLifecycleF1.test.js (actual routes/controllers with doubles).
- Appended approved A1 to docs/adr/CAN-POL-001-cancellation-policy.md.
- Added this handoff; prior implementation/review documents are historical.

No frontend, schema, migration, generic idempotency, payment/inventory service,
RBAC transaction protocol or src/models/index.js changes.

## H. Regression results

Commands from backend directory, existing installed dependencies only:

```text
node node_modules/jest/bin/jest.js --config tests/qa/jest.unit.config.cjs --runInBand --silent
node node_modules/jest/bin/jest.js --config tests/qa/jest.unit.config.cjs --runInBand --runTestsByPath tests/cancellationPolicy.test.js tests/cancellationRoutes.test.js tests/cancellationIndirect.test.js tests/cancellationLifecycleF1.test.js --silent
node tests/userManagement.security.cjs
node tests/idempotencyBoundary.security.cjs
node --check <changed JS files>
git -c core.safecrlf=false diff --check
```

Full Jest: 460/460 PASS, 26 suites. Focused cancellation/F1: 134/134 PASS.
RBAC: 74/74 PASS. Idempotency: 49/49 PASS. These are synthetic unit/HTTP tests,
not real PostgreSQL tests. PostgreSQL/concurrency: BLOCKED / NOT RUN.

Cases cover reset auth/impersonation/forged flags, blocked unresolved orders and
payments, resolved maintenance compatibility, BillCheck/dirty-Ready clean/open,
inconsistent cancelled parents, pending-payment expiry not silently resolved,
rollback/no success events, metadata status injection, protected deletion,
whole-table transfer guards and legitimate transfer, and final-item/batch denial.
No positive A1 whole-order transition is claimed or tested as implemented.

## I. Remaining findings and compatibility

R1 maintenance bypass and known table clean/open/lifecycle bypasses are remediated
at source/double scope. Last-item lifecycle remains an explicit fail-closed blocker.
Existing active empty orders are not repaired or migrated. Pending requests and
inconsistent cancelled parents require separately authorized reconciliation.

Paths/success envelopes remain. Newly invalid operations return 409; nonexistent
table cleanup now returns 404. Final-item cancellation currently returns 409.
PIN frontend/offline migration, G5, process-local limiter deployment constraints,
durable audit/notifications and PostgreSQL acceptance remain open.

## J. Working tree preservation and independent review

All pre-existing tracked/untracked files are preserved except the explicitly
listed scoped edits. No installs, DB operations, commits/pushes or deployment.
src/models/index.js retains SHA256
3dbed3423690fa42f882464b2d92d87b435738ee5bbfd5d17021b8a6a38e153a.

Independent security/domain review must verify F1 guards, the resolved-billing
precondition boundary, alternate table paths, rollback and preserved C1-C4, and
must NOT treat A1 as implemented. No automatic CAN-001 acceptance is requested.

## K. ChatGPT handoff

F1 removes maintenance bulk cancellation and protects table lifecycle transitions
with transactional unresolved-billing guards. Final-item cancellation rejects
before writes. A1 is APPROVED but implementation is BLOCKED: current source lacks
complete per-order Served/BillCheck/Paid history/provenance. Tests: 460/460 Jest,
134/134 focused, 74/74 RBAC, 49/49 idempotency PASS; real PG/concurrency NOT RUN.
No schema/frontend/payment/inventory redesign or deployment. Review independently
before scoped acceptance; do not automatically start another task.
