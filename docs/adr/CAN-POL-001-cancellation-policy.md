# CAN-POL-001 — Cancellation Authorization & Domain Consistency

- Status: APPROVED
- Approval date: 2026-11-11
- Authorization: Product Owner explicitly approved C1–C4.
- Implementation task: MLS-SEC-CAN-001
- Policy version: 1
- Implementation status: Implemented for persisted item cancellation; independent review pending. Inventory reversal is blocked under G5 without proof of historical consumption. Policy approval does not constitute implementation acceptance.
- API migration: Product Owner explicitly approved mandatory approverStaffCode, approverPin and reason per cancellation on 2026-11-11; legacy approvedBy-only payloads are rejected. Frontend migration is not included.

The approved C1–C4 text below is reproduced verbatim from the Product Owner request.

## C1 — Requester and Approver

Cancellation requester:

- Must be an authenticated active staff member.
- Must hold current database permission `create_order` OR `update_order`.

Cancellation approver:

- Must be a different active staff member.
- Must hold a current database role equivalent to one of:
  - Admin
  - RM
  - AssistantManager
  - Leader

Verify actual role names and role resolution in the repository.

Do not silently broaden the approver list.

Use authoritative database state.

Client-supplied IDs may identify the proposed approver but are never sufficient proof of authorization.

Never trust client-provided:
- approverRole
- isApproved
- approvedBy
- supervisorApproved
- PIN validation flags
- JWT role claims as current database authority

Preserve existing role-delegation protections.

## C2 — Per-Cancellation PIN Verification

Each cancellation requiring supervisor approval must verify the actual approver's staff PIN server-side.

Requirements:

1. Resolve the actual approver.
2. Validate current active account status.
3. Validate approver role.
4. Verify the existing staff PIN against server-side credentials.
5. Bind verification to the exact cancellation request and target.
6. Never create a reusable approval token.
7. Never trust client-side PIN verification.
8. Never store or log raw PIN.
9. Apply appropriate rate limiting to failed PIN verification.
10. Reject replay and duplicate cancellation side effects.

Verify whether existing PIN infrastructure supports these requirements safely.

If the existing mechanism lacks trustworthy verification or effective rate limiting, report the blocker rather than weakening the policy.

Do not introduce new credential storage or schema changes without approval.

## C3 — Separation of Duties and Impersonation

- Requester and approver must be different authenticated staff identities.
- Self-approval is prohibited even when the requester is Admin.
- Impersonated sessions cannot request cancellation.
- Impersonated sessions cannot approve cancellation.
- Original Admin privileges must not be inherited by an effective target.
- Trusted req.authContext must remain protected.
- req.user remains the current effective database user.

Apply these restrictions to every cancellation-capable path.

## C4 — Cancellation Domain Policy

### DRAFT

An unsubmitted local draft may be discarded without supervisor approval.

Do not confuse draft dismissal with cancellation of a persisted submitted order.

### SUBMITTED — NOT YET PREPARING

Cancellation is allowed with valid supervisor approval.

Inventory reversal is allowed only when the implementation can prove the resources were not consumed and reversal is correct and exact-once.

### PREPARING

Cancellation is allowed with:
- Valid supervisor approval
- Recorded cancellation reason
- Appropriate Kitchen notification

Do not automatically restock already consumed ingredients.

### READY — NOT SERVED

Cancellation is allowed with:
- Valid supervisor approval
- Recorded cancellation reason
- Appropriate Kitchen notification

Do not automatically restock already prepared ingredients.

### SERVED

Reject ordinary cancellation.

### BILLCHECK

Reject ordinary cancellation.

### PAID

Reject ordinary cancellation.

Any post-service void, refund, payment adjustment, or financial correction requires a separately approved workflow.

Do not introduce it in this task.

### DOMAIN CONSISTENCY

Every equivalent cancellation path must enforce the same relevant policy.

An invalid cancellation must:
- Produce zero business mutations
- Not emit a success Socket.IO event
- Not bypass via general status endpoints

Changes to order, items, inventory, and billing must preserve transactional consistency.

Emit successful external/socket notifications only after successful database commit.

If post-commit delivery reliability requires an outbox or infrastructure change, document the gap rather than inventing infrastructure.

---

## CAN-POL-001-A1 — Last-Item Cancellation Lifecycle

- Status: APPROVED by Product Owner.
- Recorded: 2026-11-12.
- Implementation task: MLS-SEC-CAN-001-F1.
- Implementation status: BLOCKED at compatibility gate. Approval is not implementation acceptance.

Approved policy:

When the final active item of an order is validly cancelled, transition the entire order to the existing Cancelled state, provided that:
1. The order and its history have not entered Served, BillCheck or Paid states.
2. No unresolved billing, payment or settlement obligations remain.
3. The cancellation satisfies CAN-POL-001 C1–C4.
4. No automatic table release or reopening occurs.
5. No automatic restock of consumed inventory occurs.
6. No new status values or database migrations are introduced.

Implementation gate: inspect current source and proceed only when these conditions
can be established without new schema/status/migration, unapproved API changes,
payment/refund redesign, unsafe reversal or authorization changes. Otherwise stop
the policy-dependent portion; do not invent fallback domain behavior.

Current-source blocker: Order.status and Tables.status are mutable strings; normal
bill-check writes only current table state and Socket events, not durable per-order
BillCheck provenance. Served markers and receipts provide positive evidence for
some histories but cannot prove absence of historical Served/BillCheck/Paid across
legacy data and transfers. Current state alone does not satisfy A1 condition 1.
Final-item cancellation therefore fails closed before business writes pending a
separately approved history/provenance design. C1–C4 above remain unchanged.
