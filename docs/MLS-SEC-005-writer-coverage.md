# MLS-SEC-005 — Writer coverage and remaining mutation paths

Source inspection inventory. This file does not register routes or implement a
business gate. All paths are repository-relative. Transfer aliases are listed
separately because both are exposed by the route registry.

## Coordinated RBAC coverage

- `src/controllers/userController.js:295`: createUser, updateUser, updateUserStatus,
  deleteUser and changeMyPin use authorizationWrite (5 writers).
- `src/controllers/roleController.js:112`: createRole, updateRole, deleteRole,
  createPermission, updateRolePermissions and assignRoleToUser use authorizationWrite
  (6 writers). User/role changes and association/cascade changes in those transactions
  participate in the existing protocol.
- `src/services/impersonationIssuanceService.js:18`: issuance authorization now uses
  the same coordinated transaction; signing stays outside after successful commit.
- `src/utils/initData.js:27` and `src/utils/syncRoleAccess.js:9`: maintenance RBAC writes
  already use withRbacTransaction, including permission associations. Schema sync
  outside that boundary is separate maintenance risk and was not executed.
- `src/controllers/authControllers.js:144`: register is exported but not registered
  by authRoutes; it creates an unassigned account, not an update of an existing
  actor/target. Do not expose new writers without reviewing protocol participation.
- `src/utils/checkAdmin.js`: inspected read-only diagnostic, not an RBAC writer.
- `src/models/index.js` is not modified. Manual SQL/unseen repositories cannot be
  verified by a source search and are UNKNOWN operational participants.

## Every registered POST/PUT/PATCH/DELETE entrypoint

A business transaction alone does NOT imply coordinated authorization. Idempotency
is not an authorization lock or a replacement for in-flight revalidation.

| Endpoint | Classification | Route evidence |
| --- | --- | --- |
| `POST /api/auth/login` | Outside task: credential login / read-only supervisor lookup; no authenticated staff mutation boundary | `src/routes/authRoutes.js:9` |
| `POST /api/auth/staff-login` | Outside task: credential login / read-only supervisor lookup; no authenticated staff mutation boundary | `src/routes/authRoutes.js:11` |
| `POST /api/auth/authorize-supervisor` | Outside task: credential login / read-only supervisor lookup; no authenticated staff mutation boundary | `src/routes/authRoutes.js:12` |
| `POST /api/users/create` | Already coordinated → dual-identity revalidation added | `src/routes/userRoutes.js:7` |
| `PATCH /api/users/me/pin` | Already coordinated → dual-identity revalidation added | `src/routes/userRoutes.js:11` |
| `POST /api/users/:id/impersonate` | Requires coordination → implemented (authorization COMMIT before signing) | `src/routes/userRoutes.js:12` |
| `PATCH /api/users/:id/status` | Already coordinated → dual-identity revalidation added | `src/routes/userRoutes.js:13` |
| `PATCH /api/users/:id` | Already coordinated → dual-identity revalidation added | `src/routes/userRoutes.js:14` |
| `DELETE /api/users/:id` | Already coordinated → dual-identity revalidation added | `src/routes/userRoutes.js:15` |
| `POST /api/categories/create` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/categoryRoutes.js:12` |
| `POST /api/categories/bulk-create` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/categoryRoutes.js:14` |
| `POST /api/products/bulk-create` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/productRoutes.js:14` |
| `POST /api/products/create` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/productRoutes.js:16` |
| `PUT /api/products/:id` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/productRoutes.js:18` |
| `PATCH /api/products/:id/availability` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/productRoutes.js:19` |
| `DELETE /api/products/:id` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/productRoutes.js:21` |
| `POST /api/tables/customer/session` | Outside task: public QR/customer-session domain, not staff bearer authorization | `src/routes/tablesRoutes.js:10` |
| `PUT /api/tables/customer/preferences` | Outside task: public QR/customer-session domain, not staff bearer authorization | `src/routes/tablesRoutes.js:11` |
| `POST /api/tables/create` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/tablesRoutes.js:13` |
| `PUT /api/tables/:id/open` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/tablesRoutes.js:14` |
| `PUT /api/tables/:id/clean` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/tablesRoutes.js:15` |
| `PUT /api/tables/:id/transfer` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/tablesRoutes.js:16` |
| `PUT /api/tables/:id` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/tablesRoutes.js:17` |
| `DELETE /api/tables/:id` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/tablesRoutes.js:18` |
| `POST /api/zones` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/zoneRoutes.js:10` |
| `PUT /api/zones/:id` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/zoneRoutes.js:11` |
| `DELETE /api/zones/:id` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/zoneRoutes.js:12` |
| `POST /api/orders/create` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/orderRoutes.js:20` |
| `POST /api/orders/customer` | Outside task: public QR/customer-session domain, not staff bearer authorization | `src/routes/orderRoutes.js:24` |
| `POST /api/orders/table/:tableId/bill-adjustments` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/orderRoutes.js:30` |
| `PUT /api/orders/table/:tableId/pay` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/orderRoutes.js:32` |
| `PUT /api/orders/items/:itemId/status` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/orderRoutes.js:34` |
| `POST /api/orders/items/:itemId/cancel` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/orderRoutes.js:35` |
| `POST /api/orders/:orderId/transfer-items` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/orderTransferRoutes.js:11` |
| `POST /api/orders/reverse/:transferId` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/orderTransferRoutes.js:20` |
| `POST /api/order-transfers/:orderId/transfer-items` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/orderTransferRoutes.js:11` |
| `POST /api/order-transfers/reverse/:transferId` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/orderTransferRoutes.js:20` |
| `POST /api/roles` | Already coordinated → dual-identity revalidation added | `src/routes/roleRoutes.js:10` |
| `PUT /api/roles/:id` | Already coordinated → dual-identity revalidation added | `src/routes/roleRoutes.js:11` |
| `DELETE /api/roles/:id` | Already coordinated → dual-identity revalidation added | `src/routes/roleRoutes.js:12` |
| `POST /api/roles/permissions` | Already coordinated → dual-identity revalidation added | `src/routes/roleRoutes.js:16` |
| `PUT /api/roles/:id/permissions` | Already coordinated → dual-identity revalidation added | `src/routes/roleRoutes.js:19` |
| `POST /api/roles/:id/assign-user` | Already coordinated → dual-identity revalidation added | `src/routes/roleRoutes.js:22` |
| `POST /api/shifts/open` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/shiftRoutes.js:9` |
| `POST /api/shifts/close` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/shiftRoutes.js:12` |
| `POST /api/shifts/roster/assign` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/shiftRoutes.js:14` |
| `PUT /api/shifts/areas` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/shiftRoutes.js:15` |
| `DELETE /api/shifts/assignments/:id` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/shiftRoutes.js:16` |
| `PUT /api/system/business-day/charges` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/systemRoutes.js:19` |
| `POST /api/system/business-day/start` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/systemRoutes.js:20` |
| `POST /api/system/business-day/cash-movements` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/systemRoutes.js:21` |
| `POST /api/system/business-day/close` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/systemRoutes.js:22` |
| `POST /api/system/test-reset` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/systemRoutes.js:23` |
| `POST /api/operational-transfers/staff` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/operationalTransferRoutes.js:7` |
| `POST /api/inventory` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/inventoryRoutes.js:9` |
| `PATCH /api/inventory/:id` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/inventoryRoutes.js:10` |
| `POST /api/inventory/:id/movements` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/inventoryRoutes.js:11` |
| `POST /api/vouchers/validate` | Outside task: read-only POST validation; no persistence write in handler | `src/routes/voucherRoutes.js:7` |
| `PATCH /api/vouchers/:id` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/voucherRoutes.js:9` |
| `POST /api/payments/sepay/webhook` | Outside task: provider signature domain, not staff impersonation | `src/routes/paymentRoutes.js:18` |
| `POST /api/payments/sepay/create` | Outside task: public QR/customer-session domain, not staff bearer authorization | `src/routes/paymentRoutes.js:19` |
| `POST /api/payments/sepay/pos/create` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/paymentRoutes.js:20` |
| `POST /api/payments/customer/voucher` | Outside task: public QR/customer-session domain, not staff bearer authorization | `src/routes/paymentRoutes.js:23` |
| `POST /api/kitchen/actions` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/kitchenRoutes.js:12` |
| `POST /api/kitchen/return` | Outside task: middleware-only staff authorization; separate impersonation gate/coordination required | `src/routes/kitchenRoutes.js:13` |

## GET endpoints with confirmed persistence side effects

| Entrypoint | Side effect | Evidence | Classification |
| --- | --- | --- | --- |
| `GET /api/products` | Resets expired daily product availability | `src/controllers/productController.js:98`, `src/utils/productAvailability.js:22` | Outside RBAC boundary; include in separate staff gate/design |
| `GET /api/products/public` | Same daily reset on a public request | `src/controllers/productController.js:110` | Public maintenance side effect; a staff-only gate alone does not cover it |
| `GET /api/kitchen/history` | Creates/deletes completed bill snapshots | `src/routes/kitchenRoutes.js:11`, `src/controllers/kitchenController.js:140`, `src/services/kitchenQueueService.js:102` | Outside RBAC boundary; include in separate gate/design |
| `GET /api/shifts/roster/current` | Normalizes legacy Afternoon shift names to Mid | `src/routes/shiftRoutes.js:13`, `src/controllers/shiftController.js:86` | Outside RBAC boundary; include in separate gate/design |
| `GET /api/payments/sepay/:reference/status` | Persists Pending -> Expired status when payment request times out | `src/routes/paymentRoutes.js:21`, `src/controllers/paymentController.js:144` | Separate payment-session credential domain; outside RBAC boundary |

The inspected table-list, reports and receipt read handlers do not establish a
coordinated business-write boundary. This inventory is not proof that external
plugins, database triggers or unseen repositories have no side effects.

## Risk and proposed gate (not implemented)

Prioritize settlement/order/payment, inventory movements, table/transfer, kitchen,
shift/cash/business-day and destructive dev-reset operations. Catalog/voucher
mutations also remain outside the protected RBAC boundary. Ordinary user sessions
continue their existing authorization; impersonated sessions on these business
paths currently receive middleware-only lifecycle validation.

A separate change should default-deny impersonation on unsafe entrypoints with a
reviewed allowlist of coordinated operations, BEFORE uploads/idempotency/controller
side effects. Include GET side effects; do not apply a method-only rule. Public QR,
provider webhook and public maintenance domains need their own safety analysis.

No gate or policy expansion is silently implemented in SEC-005. Critical production
impersonation remains gated on resolving these paths and independent verification.
