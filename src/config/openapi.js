// Existing API contracts only: documentation does not register/authorize routes.
const s = { type: 'string' }, n = { type: 'number' }, b = { type: 'boolean' }, id = { type: 'integer', minimum: 1 };
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const arr = items => ({ type: 'array', items });
const ref = name => ({ $ref: `#/components/schemas/${name}` });
const json = schema => ({ 'application/json': { schema } });
const staff = [{ BearerAuth: [] }, { LegacyAuthToken: [] }], guest = [{ TableSession: [] }];
const paths = {};
const q = (name, schema = s) => ({ in: 'query', name, schema });

function op(method, path, tag, summary, options = {}) {
    const security = options.security ?? staff;
    const parameters = [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ in: 'path', name, required: true, schema: ['code', 'reference'].includes(name) ? s : id }));
    parameters.push(...(options.parameters || []));
    if (options.retry) parameters.push({ in: 'header', name: 'Idempotency-Key', required: false, schema: { type: 'string', minLength: 1, maxLength: 64 }, description: 'Recommended for retries. Reuse only for the same effective user, method, exact URL and JSON body. Current authorization is required before replay. Conflicts return 409; reconcile uncertain payments rather than blindly using a new key.' });
    const responses = {};
    for (const status of options.statuses || [200]) responses[status] = { description: status === 201 ? 'Created' : 'Success (existing response shape retained)', content: json(options.response || ref('OperationResponse')) };
    for (const status of [400, 404, 409, 423, 429, 500]) responses[status] = { $ref: `#/components/responses/Error${status}` };
    if (security.length) for (const status of [401, 403, 503]) responses[status] = { $ref: `#/components/responses/Error${status}` };
    for (const status of options.errors || []) responses[status] = { $ref: `#/components/responses/Error${status}` };
    if (options.retry) responses[503] = { $ref: '#/components/responses/Error503' };
    const value = { tags: [tag], summary, operationId: `${method}_${path.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`, description: [options.permission && `Staff authorization: ${options.permission}. Database Admin bypass applies unless exact Admin is explicitly required.`, options.description].filter(Boolean).join('\n\n'), security, parameters, responses };
    if (options.deprecated) value.deprecated = true;
    if (options.body) value.requestBody = { required: true, content: { [options.multipart ? 'multipart/form-data' : 'application/json']: { schema: options.body } } };
    paths[path] ||= {}; paths[path][method] = value;
}

const pin = { type: 'string', pattern: '^\\d{4}$', description: 'Exactly four digits; keep leading zeroes.' };
const userFields = { fullName: s, email: { type: 'string', format: 'email' }, staffCode: s, roleId: { oneOf: [id, { type: 'string', pattern: '^[1-9]\\d*$' }] }, pin, password: { ...pin, description: 'Legacy pin alias; if both are present they must match.' }, isActive: b };
const product = { name: s, internalName: s, displayName: s, description: s, price: n, categoryId: id, status: s, remainingQty: n };
const table = { name: s, zoneId: id, guestCount: s, nationality: s, specialNote: s, allergyNote: s, guestAllergies: arr(s) };
const ingredient = { name: s, category: s, unit: s, quantity: n, reorderLevel: n, supplier: s };
const roster = { staffId: id, assignmentId: id, shiftName: s, position: s, area: s, notes: s };
const bill = { voucherCode: s, billDiscountPercent: { type: 'integer', enum: [0, 5, 10, 15, 20] }, billDiscountReason: s };
const order = obj({ tableId: id, courseTiming: { type: 'string', enum: ['ALL_NOW', 'SHARE', 'SAME_TIME'] }, items: arr(obj({ productId: id, quantity: n, note: s, priority: s, expectedAt: { type: 'string', format: 'date-time' } }, ['productId', 'quantity'])) }, ['tableId', 'items']);

op('post', '/auth/login', 'Authentication', 'Login by email/password', { security: [], errors: [401, 403], body: obj({ email: { type: 'string', format: 'email' }, password: s, totp: s }, ['email', 'password']), response: ref('LoginResponse'), description: 'Optional configured Admin IP/2FA checks may apply. There is no registered public registration or refresh route.' });
op('post', '/auth/staff-login', 'Authentication', 'Login by staff code/PIN', { security: [], errors: [401, 403], body: obj({ staffCode: s, pin }, ['staffCode', 'pin']), response: ref('LoginResponse') });
op('post', '/auth/authorize-supervisor', 'Authentication', 'Resolve eligible supervisor staff code', { errors: [403], body: obj({ staffCode: s }, ['staffCode']), description: 'Current implementation checks an active supervisor staff code. It does not request a PIN or issue an authentication token; do not interpret it as stronger authentication proof.' });

op('post', '/users/create', 'Staff', 'Create staff account', { permission: 'manage_users AND manage_roles', body: { ...obj(userFields, ['fullName', 'email', 'roleId']), additionalProperties: false }, statuses: [201], response: ref('StaffCreationResponse'), description: 'Provide pin or password. New accounts are active. Unsupported fields are rejected.' });
op('get', '/users', 'Staff', 'List staff and current shifts', { permission: 'manage_users OR manage_shifts', description: 'Current endpoint is not paginated. Password is excluded.' });
op('get', '/users/next-code', 'Staff', 'Preview next staff code', { permission: 'manage_users' });
op('get', '/users/me', 'Staff', 'Read current effective user profile');
op('patch', '/users/me/pin', 'Staff', 'Change own PIN', { body: obj({ currentPin: pin, newPin: pin }, ['currentPin', 'newPin']) });
op('post', '/users/{id}/impersonate', 'Staff', 'Admin account switching (10-minute impersonation)', { permission: 'exact current database role Admin', response: ref('LoginResponse'), description: 'Issues a staff-impersonation version-1 token with a maximum 600-second lifetime. Each protected HTTP request requires a current active original Admin and active non-Admin target. Nested impersonation and legacy impersonation tokens are rejected; impersonated Socket.IO handshakes are rejected. No refresh route exists. Issuance authorization uses the existing RBAC mutex and signs only after commit; coordinated user/role writes revalidate dual identity. Other business writes and real PostgreSQL concurrency verification remain separate gates. Excluded from generic idempotency caching.' });
op('patch', '/users/{id}/status', 'Staff', 'Activate/deactivate manageable staff', { permission: 'manage_users + target-scope policy', body: { ...obj({ isActive: b }, ['isActive']), additionalProperties: false } });
op('patch', '/users/{id}', 'Staff', 'Update manageable profile/PIN', { permission: 'manage_users + target-scope policy; changed role also requires manage_roles', body: { ...obj(userFields), additionalProperties: false }, description: 'Unchanged roleId resubmission is supported. Without manage_roles, Admin targets and targets with permissions beyond the actor are forbidden.' });
op('delete', '/users/{id}', 'Staff', 'Delete manageable staff', { permission: 'manage_users + target-scope policy' });

op('get', '/roles', 'Roles & Permissions', 'List roles and permissions', { permission: 'manage_roles OR manage_users (read-only exception)' });
op('get', '/roles/{id}', 'Roles & Permissions', 'Read role', { permission: 'manage_roles' });
op('post', '/roles', 'Roles & Permissions', 'Create role', { permission: 'manage_roles', body: obj({ name: s, label: s, description: s }, ['name']), statuses: [201] });
op('put', '/roles/{id}', 'Roles & Permissions', 'Update role label/description', { permission: 'manage_roles', body: obj({ label: s, description: s }), description: 'Existing partial PUT contract retained. This endpoint does not rename roles.' });
op('delete', '/roles/{id}', 'Roles & Permissions', 'Delete role', { permission: 'manage_roles' });
op('get', '/roles/permissions/all', 'Roles & Permissions', 'List permission definitions', { permission: 'manage_roles' });
op('post', '/roles/permissions', 'Roles & Permissions', 'Create permission', { permission: 'manage_roles', body: obj({ name: s, description: s }, ['name']), statuses: [201] });
op('put', '/roles/{id}/permissions', 'Roles & Permissions', 'Replace role permission membership', { permission: 'manage_roles', body: obj({ permissions: arr(s) }, ['permissions']), description: 'Permission NAMES, not IDs. Empty array removes membership.' });
op('post', '/roles/{id}/assign-user', 'Roles & Permissions', 'Assign this role to a user', { permission: 'manage_roles', body: obj({ userId: id }, ['userId']), response: obj({ success: b, data: ref('SafeUser') }), description: 'Dedicated assignment does not additionally require manage_users. Response uses a credential-free DTO.' });

op('get', '/categories', 'Menu', 'Public category list', { security: [] });
op('post', '/categories/create', 'Menu', 'Create category', { permission: 'manage_categories', body: obj({ name: s, description: s }, ['name']), statuses: [201] });
op('post', '/categories/bulk-create', 'Menu', 'Bulk create categories', { permission: 'manage_categories', body: obj({ categories: arr(obj({ name: s, description: s }, ['name'])) }, ['categories']), statuses: [201] });
op('get', '/products/public', 'Menu', 'Public customer menu', { security: [], description: 'Public product projection, separate from management data.' });
op('get', '/products', 'Menu', 'Staff product list', { permission: 'view_menu OR manage_products OR create_order' });
op('post', '/products/bulk-create', 'Menu', 'Bulk create products', { permission: 'manage_products', body: obj({ products: arr(obj(product)) }, ['products']), statuses: [201] });
op('post', '/products/create', 'Menu', 'Create product with optional image', { permission: 'manage_products', body: obj({ ...product, image: { type: 'string', format: 'binary' } }, ['name', 'price', 'categoryId']), multipart: true, statuses: [201] });
op('put', '/products/{id}', 'Menu', 'Update product (existing partial PUT)', { permission: 'manage_products', body: obj({ ...product, image: { type: 'string', format: 'binary' } }), multipart: true });
op('patch', '/products/{id}/availability', 'Menu', 'Update daily availability', { permission: 'set_menu_availability', body: obj({ status: s, remainingQty: n }, ['status']) });
op('delete', '/products/{id}', 'Menu', 'Delete product', { permission: 'manage_products' });

op('post', '/tables/customer/session', 'Customer QR', 'Create current QR table session', { security: [], body: obj({ qrCode: s }, ['qrCode']), description: 'Table must be open with active QR session. Response contains a credential and is excluded from idempotency caching.' });
op('put', '/tables/customer/preferences', 'Customer QR', 'Update current table preferences', { security: guest, body: obj({ language: s, allergies: arr(s) }) });
op('get', '/tables', 'Tables & Zones', 'List tables', { permission: 'manage_tables OR create_order OR view_orders' });
op('post', '/tables/create', 'Tables & Zones', 'Create table(s)', { permission: 'manage_tables', body: { oneOf: [obj({ name: s, zoneId: id }, ['name']), arr(obj({ name: s, zoneId: id }, ['name']))] }, statuses: [201] });
op('put', '/tables/{id}/open', 'Tables & Zones', 'Open table/QR session', { permission: 'create_order', body: obj({ guestCount: n, nationality: s, specialNote: s }), retry: true });
op('put', '/tables/{id}/clean', 'Tables & Zones', 'Mark table ready', { permission: 'manage_tables', retry: true });
op('put', '/tables/{id}/transfer', 'Tables & Zones', 'Transfer table state', { permission: 'update_order', body: obj({ targetTableId: id, reason: s }, ['targetTableId']), retry: true });
op('put', '/tables/{id}', 'Tables & Zones', 'Update table (existing partial PUT)', { permission: 'manage_tables', body: obj(table) });
op('delete', '/tables/{id}', 'Tables & Zones', 'Delete table', { permission: 'manage_tables' });
op('get', '/zones', 'Tables & Zones', 'List zones', { permission: 'manage_tables OR create_order OR view_orders' });
op('get', '/zones/{id}', 'Tables & Zones', 'Read zone', { permission: 'manage_tables OR create_order OR view_orders' });
op('post', '/zones', 'Tables & Zones', 'Create zone', { permission: 'manage_tables', body: obj({ name: s, description: s }, ['name']), statuses: [201] });
op('put', '/zones/{id}', 'Tables & Zones', 'Update zone (existing partial PUT)', { permission: 'manage_tables', body: obj({ name: s, description: s }) });
op('delete', '/zones/{id}', 'Tables & Zones', 'Delete zone', { permission: 'manage_tables' });

op('post', '/orders/create', 'Orders & Billing', 'Create/add staff order items', { permission: 'create_order', body: order, statuses: [201], retry: true });
op('post', '/orders/customer', 'Customer QR', 'Create customer order items', { security: guest, body: order, statuses: [201], description: 'Requires open business day; tableId must match the current QR session.' });
op('get', '/orders/customer/table/{tableId}', 'Customer QR', 'Read QR-session table order', { security: guest });
op('get', '/orders', 'Orders & Billing', 'List orders', { permission: 'view_orders', description: 'Active orders plus all orders of the open business day.' });
op('post', '/orders/table/{tableId}/bill-unlock', 'Orders & Billing', 'Unlock a bill and expire its unpaid QR requests', { permission: 'create_order OR update_order OR cashout', retry: true });
op('get', '/orders/table/{tableId}/bill', 'Orders & Billing', 'Read table bill', { permission: 'view_orders' });
op('post', '/orders/table/{tableId}/bill-adjustments', 'Orders & Billing', 'Save voucher/discount adjustments', { permission: 'view_orders; nonzero discount additionally requires approve_bill_discount', body: obj(bill), retry: true });
op('put', '/orders/table/{tableId}/pay', 'Orders & Billing', 'Settle table bill (existing PUT action)', { permission: 'cashout', body: obj({ ...bill, paymentMethod: s, cashReceived: n }), retry: true, description: 'Controller enforces provider/payment rules. Path/method is retained for POS/offline compatibility.' });
op('put', '/orders/items/{itemId}/status', 'Orders & Billing', 'Update order item state', { permission: 'update_order_status OR work_kitchen_station; cancellation additionally requires create_order OR update_order', body: obj({ status: s, note: s, approverStaffCode: s, approverPin: { type: 'string', writeOnly: true }, reason: s }, ['status']), retry: true, description: 'Cancelled requires per-action approverStaffCode, four-digit approverPin and reason. Impersonation cancellation and reopening cancelled items are rejected.' });
op('post', '/orders/items/{itemId}/cancel', 'Orders & Billing', 'Cancel order item', { permission: 'create_order OR update_order; no impersonation; different eligible supervisor with per-action PIN', body: obj({ approverStaffCode: s, approverPin: { type: 'string', pattern: '^\\d{4}$', writeOnly: true }, reason: s }, ['approverStaffCode', 'approverPin', 'reason']), retry: true });

for (const [prefix, alternate] of [['/orders', false], ['/order-transfers', true]]) {
    op('post', `${prefix}/{orderId}/transfer-items`, 'Transfers', 'Transfer selected order items', { permission: 'update_order', body: obj({ orderItemIds: arr(id), targetTableId: id, reason: s }, ['orderItemIds', 'targetTableId']), retry: true, deprecated: alternate, description: alternate ? 'Compatibility alias; existing POS uses /orders/{orderId}/transfer-items.' : '' });
    op('get', `${prefix}/{orderId}/transfer-history`, 'Transfers', 'Read order transfer history', { permission: 'view_orders', deprecated: alternate });
    op('get', `${prefix}/all`, 'Transfers', 'List transfers', { permission: 'view_orders', deprecated: !alternate, description: alternate ? 'Current POS transfer overview endpoint.' : 'Compatibility alias; prefer /order-transfers/all.' });
    op('post', `${prefix}/reverse/{transferId}`, 'Transfers', 'Reverse transfer', { permission: 'update_order', deprecated: alternate });
}
op('get', '/operational-transfers', 'Transfers', 'List table/staff transfers', { permission: 'view_orders', parameters: [q('type')] });
op('post', '/operational-transfers/staff', 'Transfers', 'Reassign table staff', { permission: 'update_order', body: obj({ tableId: id, toStaffId: id, reason: s }, ['tableId', 'toStaffId']), statuses: [201] });

op('get', '/inventory', 'Inventory', 'List ingredients', { permission: 'manage_inventory' });
op('post', '/inventory', 'Inventory', 'Create ingredient', { permission: 'manage_inventory', body: obj(ingredient, ['name', 'unit']), statuses: [201] });
op('patch', '/inventory/{id}', 'Inventory', 'Update ingredient', { permission: 'manage_inventory', body: obj(ingredient) });
op('post', '/inventory/{id}/movements', 'Inventory', 'Record inventory movement', { permission: 'manage_inventory', body: obj({ type: { type: 'string', enum: ['in', 'out', 'adjust'] }, quantity: n, reason: s }, ['type', 'quantity']), statuses: [201] });
op('post', '/vouchers/validate', 'Vouchers', 'Calculate table voucher', { permission: 'cashout', body: obj({ tableId: id, code: s }, ['tableId', 'code']) });
op('get', '/vouchers', 'Vouchers', 'List vouchers', { permission: 'manage_vouchers' });
op('patch', '/vouchers/{id}', 'Vouchers', 'Update voucher limits/validity', { permission: 'manage_vouchers', body: obj({ isActive: b, usageLimit: n, validFrom: s, validUntil: s }) });
op('get', '/receipts', 'Receipts & Reports', 'List receipts', { permission: 'view_receipts OR view_reports OR cashout', parameters: [q('startDate'), q('endDate'), q('paymentMethod'), q('receiptNumber')] });
op('get', '/receipts/{id}', 'Receipts & Reports', 'Read receipt', { permission: 'view_receipts OR view_reports OR cashout' });
op('get', '/revenue/daily', 'Receipts & Reports', 'Current business-day revenue', { permission: 'view_reports' });
op('get', '/revenue/best-selling', 'Receipts & Reports', 'Best-selling products', { permission: 'view_reports', parameters: [q('startDate'), q('endDate'), q('limit', { type: 'integer', default: 10 })] });
op('get', '/revenue/monthly', 'Receipts & Reports', 'Monthly revenue', { permission: 'view_reports', parameters: [q('year', { type: 'integer' }), q('month', { type: 'integer' })] });
op('get', '/revenue/operations', 'Receipts & Reports', 'Operational report', { permission: 'view_reports', parameters: [q('businessDayId', id)] });

op('post', '/shifts/open', 'Shifts', 'Open/update roster assignment', { permission: 'manage_shifts', body: obj(roster), statuses: [200, 201] });
op('post', '/shifts/close', 'Shifts', 'Close shift assignment', { permission: 'manage_shifts', body: obj({ shiftId: id, notes: s }, ['shiftId']) });
op('get', '/shifts/roster/current', 'Shifts', 'Read current roster');
op('post', '/shifts/roster/assign', 'Shifts', 'Save service-period roster', { permission: 'manage_shifts', body: obj({ shiftName: s, areas: arr({ type: 'object', additionalProperties: true }), assignments: arr(obj(roster)) }) });
op('put', '/shifts/areas', 'Shifts', 'Set service area status', { permission: 'manage_shifts', body: obj({ shiftName: s, zoneId: id, isOpen: b }) });
op('delete', '/shifts/assignments/{id}', 'Shifts', 'Remove roster assignment', { permission: 'manage_shifts' });
op('get', '/shifts/{shiftId}', 'Shifts', 'Read shift report', { permission: 'manage_shifts' });
op('get', '/shifts', 'Shifts', 'List shifts', { permission: 'manage_shifts', parameters: [q('startDate'), q('endDate'), q('cashierId', id), q('status')] });

op('get', '/system/business-day', 'Business Day', 'Read current business day');
op('put', '/system/business-day/charges', 'Business Day', 'Update VAT/service charge', { permission: 'manage_cash_day', body: obj({ foodVatActive: b, foodVatRate: n, alcoholVatActive: b, alcoholVatRate: n, serviceChargeActive: b, serviceChargeRate: n, serviceChargeName: s }) });
op('post', '/system/business-day/start', 'Business Day', 'Start business day', { permission: 'manage_cash_day OR manage_shifts', body: obj({ openingCash: n, businessDate: s, denominations: { type: 'object', additionalProperties: true }, note: s }), statuses: [201] });
op('post', '/system/business-day/cash-movements', 'Business Day', 'Record cash movement', { permission: 'manage_cash_day OR cashout', body: obj({ type: { type: 'string', enum: ['in', 'out'] }, amount: n, reason: s }, ['type', 'amount', 'reason']), statuses: [201], retry: true });
op('post', '/system/business-day/close', 'Business Day', 'Close business day', { permission: 'manage_cash_day OR manage_shifts', body: obj({ closingCash: n, denominations: { type: 'object', additionalProperties: true }, note: s }) });
op('post', '/system/test-reset', 'Maintenance', 'DEVELOPMENT ONLY: reset operational test data', { permission: 'manage_roles', description: 'DISABLED by default (404). Available only with NODE_ENV=development AND ENABLE_TEST_RESET=true. Never enabled in production, even with the flag. Destructive to operational test state; do not run against shared data.' });

op('post', '/payments/sepay/webhook', 'Payments', 'Receive signed SePay callback', { security: [{ SePaySignature: [], SePayTimestamp: [] }], body: { type: 'object', additionalProperties: true }, description: 'Not staff JWT authentication. HMAC-SHA256 over timestamp + "." + exact raw JSON body using configured webhook secret. Unix timestamp tolerance: 300 seconds. Signature may use sha256= prefix. Swagger reserialization can change signed bytes.' });
op('post', '/payments/sepay/create', 'Customer QR', 'Create customer transfer-payment session', { security: guest, statuses: [201], response: ref('PaymentCreationResponse'), description: 'Open business day required; table identity comes from x-table-session. Response contains data.clientToken; use it as x-payment-token for status polling. Never cache/log credentials.' });
op('post', '/payments/sepay/pos/create', 'Payments', 'Create POS transfer-payment session', { permission: 'cashout', body: obj({ tableId: id }, ['tableId']), statuses: [201], response: ref('PaymentCreationResponse') });
op('get', '/payments/sepay/reviews', 'Payments', 'List received transfers that did not settle a bill', { permission: 'cashout' });
op('post', '/payments/sepay/reviews/{paymentId}/resolve', 'Payments', 'Close a transfer review', { permission: 'cashout', body: obj({ transferId: s, note: s }, ['transferId', 'note']) });
op('get', '/payments/sepay/{reference}/status', 'Payments', 'Poll payment status', { security: [{ PaymentSessionToken: [] }, { LegacyPaymentQuery: [] }], parameters: [{ ...q('token'), deprecated: true, description: 'Deprecated fallback. Prefer x-payment-token; header takes precedence.' }], description: 'Requires the payment client credential, not merely a staff JWT. Missing/wrong credential returns 404. Legacy query remains supported during migration.' });
op('get', '/payments/customer/bill', 'Customer QR', 'Read QR-session bill', { security: guest });
op('post', '/payments/customer/voucher', 'Customer QR', 'Apply QR-session voucher', { security: guest, body: obj({ code: s }, ['code']) });

op('get', '/kitchen/config', 'Kitchen', 'Read station configuration', { permission: 'view_dishup OR update_order_status' });
op('get', '/kitchen/expected', 'Kitchen', 'Read expected queue', { permission: 'view_dishup OR manage_expeditor OR update_order_status' });
op('get', '/kitchen/stations/{code}', 'Kitchen', 'Read station queue', { permission: 'work_kitchen_station OR update_order_status' });
op('get', '/kitchen/logs', 'Kitchen', 'Read kitchen event history', { permission: 'view_kitchen_logs OR update_order_status', parameters: [q('limit', { type: 'integer', maximum: 1000, default: 300 })] });
op('get', '/kitchen/history', 'Kitchen', 'Read completed queue', { permission: 'view_dishup OR manage_expeditor OR update_order_status' });
op('post', '/kitchen/actions', 'Kitchen', 'Apply batch kitchen action', { permission: 'manage_expeditor OR update_order_status; CANCEL additionally requires create_order OR update_order', body: obj({ action: s, itemIds: arr(id), reason: s, approverStaffCode: s, approverPin: { type: 'string', writeOnly: true } }, ['action', 'itemIds']), description: 'CANCEL requires per-action approverStaffCode, four-digit approverPin and reason; impersonation is prohibited. Cancellation batches are atomic; other action semantics are unchanged.' });
op('post', '/kitchen/return', 'Kitchen', 'Return kitchen items', { permission: 'manage_expeditor OR update_order_status', body: obj({ itemIds: arr(id), reason: s }, ['itemIds']) });

const responses = {};
for (const [code, description] of Object.entries({ 400: 'Invalid request/validation failure; existing error envelopes vary.', 401: 'Missing/invalid/expired authentication, QR session or signature.', 403: 'Insufficient current authorization or target scope.', 404: 'Resource/session not found or maintenance disabled.', 409: 'Business, idempotency or authorization transaction conflict.', 423: 'Business day is closed/locked.', 429: 'Rate limit exceeded.', 500: 'Unexpected server failure.', 503: 'Authorization/transaction/idempotency dependency unavailable. Reconcile uncertain outcomes before retry.' })) responses[`Error${code}`] = { description, content: json(ref('ErrorResponse')) };

module.exports = {
    openapi: '3.0.3',
    info: { title: 'Maison Lucas API', version: '1.0.0', description: 'Existing HTTP contracts, including legacy paths/methods. Response envelopes have not been globally normalized. Schemas show supported fields; controller/business validation remains authoritative. Not a production-readiness claim.' },
    servers: [{ url: '/api', description: 'Same origin as Swagger UI (local or deployed)' }],
    tags: [...new Set(Object.values(paths).flatMap(item => Object.values(item).flatMap(value => value.tags)))].map(name => ({ name })), paths,
    components: {
        securitySchemes: {
            BearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
            LegacyAuthToken: { type: 'apiKey', in: 'header', name: 'auth-token', description: 'Legacy staff JWT header. Send only one staff authentication mechanism.' },
            TableSession: { type: 'apiKey', in: 'header', name: 'x-table-session', description: 'Current QR table token from /tables/customer/session.' },
            PaymentSessionToken: { type: 'apiKey', in: 'header', name: 'x-payment-token', description: 'Payment client credential from creation response, not a staff JWT.' },
            LegacyPaymentQuery: { type: 'apiKey', in: 'query', name: 'token', description: 'Deprecated fallback; use x-payment-token.', 'x-deprecated': true },
            SePaySignature: { type: 'apiKey', in: 'header', name: 'X-SePay-Signature', description: 'Raw-body HMAC-SHA256.' },
            SePayTimestamp: { type: 'apiKey', in: 'header', name: 'X-SePay-Timestamp', description: 'Unix seconds, paired with signature.' }
        },
        schemas: {
            OperationResponse: { type: 'object', additionalProperties: true, description: 'Operation-specific JSON may use data/user/product/table/shift or other named fields; no new envelope is imposed.' },
            ErrorResponse: obj({ success: b, status: { type: 'integer' }, message: s, errors: arr(obj({ field: s, message: s })) }, ['message']),
            SafeUser: { ...obj({ id, fullName: s, email: s, staffCode: { ...s, nullable: true }, phone: { ...s, nullable: true }, roleId: id, isActive: b, createdAt: { type: 'string', format: 'date-time' }, updatedAt: { type: 'string', format: 'date-time' } }), additionalProperties: false },
            LoginResponse: obj({ success: b, message: s, token: { type: 'string', description: 'Sensitive bearer credential; do not log or persist in Swagger.' }, user: { type: 'object', additionalProperties: true }, impersonatedBy: id }),
            PaymentCreationResponse: obj({ success: b, data: obj({ reference: s, amount: n, status: s, expiresAt: { type: 'string', format: 'date-time' }, bankCode: s, accountNumber: s, accountName: s, qrUrl: s, clientToken: { type: 'string', description: 'Sensitive payment credential for x-payment-token; never put in URLs on new clients.' } }) }),
            StaffCreationResponse: obj({ success: b, message: s, user: obj({ id, email: s, staffCode: s, roleId: id }) })
        }, responses
    }
};
