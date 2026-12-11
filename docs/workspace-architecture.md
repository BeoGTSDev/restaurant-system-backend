# Workspace architecture — Maison Lucas Sync

Ngày kiểm tra/refactor: 2026-11-11.

Workspace có bốn Git repositories độc lập. Thay đổi này giữ nguyên cách chạy và deploy từng ứng dụng; không biến workspace thành monorepo và không thêm framework/dependency.

| Repository | Vai trò thực tế | Entry point |
| --- | --- | --- |
| `restaurant-system-backend` | Express HTTP API + Socket.IO + Sequelize/PostgreSQL | `src/server.js` |
| `restaurant-system-fe-pos` | React/Vite renderer + Electron desktop + offline SQLite | `src/main.jsx`, `electron/main.js` |
| `restaurant-system-fe-csweb` | Next.js customer QR ordering/payment | `app/page.tsx` → `features/customer-order/CustomerOrderPage.tsx` |
| `restaurant-system-fe-backoffice` | Next.js Kitchen/Dish Up, expeditor/station display | `app/page.tsx` → `features/kitchen/KitchenPage.tsx` |

Tên backoffice chưa được đổi vì tên repository và deployment có thể được tham chiếu bên ngoài. Không suy diễn đây là một Admin Dashboard khác.

## Backend: ranh giới trách nhiệm

```text
src/
  server.js                    HTTP listener + Socket.IO composition + gọi startup
  app.js                       Express middleware + routes + error handler
  bootstrap/
    initializeDatabase.js      startup schema compatibility/sync/seed/QR/cache hiện có
  realtime/
    createSocketServer.js      Socket.IO setup, handshake auth, connection listeners
  routes/
    index.js                   mount routers và legacy aliases, giữ nguyên thứ tự
    *Routes.js                 URL/method + middleware + controller binding
  middleware/
    authorizationWrite.js      HTTP auth boundary; buffer JSON đến khi commit
    authMiddleware.js          signed authentication + current database identity
    ...                        request validation, idempotency, logging, upload
  controllers/                 đọc HTTP input, gọi nghiệp vụ, response envelope
  services/
    authorizationTransaction.js PostgreSQL transaction + advisory mutex
    userManagementPolicy.js    RBAC business policy
    categoryService.js         category persistence + duplicate/bulk rules
    zoneService.js             zone persistence + deletion/update rules
    kitchenQueueService.js     query/projection + completed bill snapshots
    kitchenWorkflowService.js  status/timing business rules
    paymentBillService.js      bill query/snapshot/fingerprint, nhận caller transaction
    billingService.js          calculation rules
    ...                        các domain services hiện có
  models/                      Sequelize definitions/associations
  config/                      environment/database/CORS/OpenAPI configuration
  constants/                   domain constants
  utils/                       helpers và legacy maintenance utilities
scripts/
  check-workspace-structure.cjs kiểm tra imports/layer boundaries, không load app/DB
```

Hướng dependency: route → controller → service → model; middleware có thể gọi security services/models để xác thực. Services không import routes/controllers và không truy cập Express `req`/`res`. Không thêm repository abstraction chỉ để bọc một Sequelize call.

`authorizationWrite` là HTTP boundary nên được chuyển khỏi `services/`. Thân `withRbacTransaction` và `authorizationWrite` được giữ nguyên khi tách: advisory key, READ COMMITTED, timeouts, actor revalidation, rollback/error classifications và response buffering không đổi. User/role controller imports và regression tests đã được cập nhật. Maintenance writers vẫn dùng cùng `withRbacTransaction`.

`src/server.js` tiếp tục export Express app cho consumers/tests cũ. Entry point tạo HTTP server, gắn Socket.IO vào `app.locals.io`; middleware chuyển instance này sang `req.io`. Import `src/app.js` không khởi động listener hoặc chạy database bootstrap; caller dùng app độc lập phải cung cấp realtime adapter nếu gọi handlers có phát events.

**Bootstrap không được chạy trong refactor.** Startup vẫn có schema/data mutations như trước; việc chuyển file không biến quy trình này thành migration an toàn. Production migration strategy là công việc riêng.

## Frontend: route, feature, UI và transport

Hai Next.js applications dùng cùng conventions nhưng không tạo shared package khi chưa có build/deployment strategy cho package đó:

```text
app/
  page.tsx                 chỉ Next route entry point
  layout.tsx               root layout + providers + global styles
  globals.css, theme.css   giữ nguyên styles và thứ tự load
features/<domain>/
  CustomerOrderPage.tsx    hoặc KitchenPage.tsx: screen state/orchestration
  api.ts                   fetch transport; giữ nguyên credentials/cache/options
  types.ts                 feature DTO types
  orderRules.ts            hoặc kitchenRules.ts: business/presentation rules
  components/              components riêng feature, direct imports
  i18n.ts, copy.ts         customer copy/localization (customer web)
  presentation.ts          kitchen display helpers (kitchen web)
components/theme/          shared theme UI/provider
config/api.ts              API base URL configuration
```

`app/` thuộc Next routing/composition; feature không import ngược route modules. Shared theme không phụ thuộc feature. Mỗi component tách ra vẫn giữ props, hooks, effect cleanup và markup. Không thêm component library hoặc thay design.

Customer payment polling tiếp tục gửi `x-payment-token`, `cache: no-store`; không đưa payment credential trở lại query. Kitchen login tiếp tục có response/error checks hiện có. Tách transport không sửa permission policy hoặc response contracts.

POS:

```text
src/
  App.jsx                    router/app composition + desktop exit flow
  pages/                     screen UI/state, dùng domain API clients
  api/                       endpoint clients + Axios transport/interceptors
  services/offline/          replay, allowlist/tender policy, optimistic mutations
  features/business-day/     BusinessDayGate và business-day UI orchestration
  components/guards/         client-side route/session guard
  components/                reusable UI
  layouts/                   MainLayout/navigation shell
  hooks/                     shared React behavior
  theme/, styles/            theme provider/tokens/styles hiện có
  config/                    assets configuration
  utils/                     pure helpers
 electron/                   native runtime, IPC/preload, SQLite persistence
```

POS pages không gọi Axios transport trực tiếp. Các clients mới: `authApi`, `inventoryApi`, `profileApi`, `receiptApi`, `shiftApi`, `transferApi`, `voucherApi`. Endpoint strings, methods, payloads, query format, refresh cache key, error handling và response shapes được giữ nguyên. Offline policy/replay/optimistic logic chuyển folder; persisted operation paths và idempotency keys không đổi.

## Verification thực tế

| Kiểm tra | Kết quả |
| --- | --- |
| Jest unit + HTTP với persistence doubles, PostgreSQL bị vô hiệu hóa | 213/213; 19 suites pass |
| RBAC security suite | 74/74 pass |
| Idempotency boundary suite | 49/49 pass |
| POS npm test | 15/15 pass |
| Customer web npm test | 5/5 pass |
| Kitchen web npm test | 5/5 pass |
| Workspace checker | local imports/layer rules của 4 apps pass |
| Babel parser + local ESM export check | source JS/JSX/TS/TSX parse và imports pass |
| git diff --check | cả 4 repositories pass |

16 regression cases mới kiểm tra Category/Zone HTTP contracts, bulk partial success, missing/occupied target handling, kitchen station configuration, payment bill transaction/row-lock forwarding, fingerprint và failure statuses. Tests không kết nối database. OpenAPI coverage test vẫn đối chiếu toàn bộ 104 operations/94 paths với route registry, gồm aliases.

Commands từ backend:

```powershell
npm run check:workspace
node tests/userManagement.security.cjs
node tests/idempotencyBoundary.security.cjs
# Với dependencies có sẵn trong sandbox, NODE_PATH trỏ tới sandbox node_modules:
node "$env:NODE_PATH/jest/bin/jest.js" --runInBand --config tests/qa/jest.unit.config.cjs
```

Từ từng frontend: `npm test`. Next lint scripts đã mở rộng từ `eslint app` thành `eslint app features components config` để không bỏ sót code sau khi chuyển folder.

Không cài dependencies. Frontend node_modules không có trong checkout; chưa chạy production builds, TypeScript checker hoặc ESLint đầy đủ. Syntax/import checks không thay thế các checks này. Không chạy PostgreSQL integration, startup bootstrap, blocked impersonation verification hoặc concurrent DB tests. Không tuyên bố production/E2E readiness.

## Giới hạn và công việc còn cần làm theo domain

Đây là refactor ranh giới ứng dụng và các responsibilities được xác định rõ, không phải rewrite toàn bộ nghiệp vụ. Các controller Order, Payment webhook, Table, Shift, Inventory, User/Role vẫn có workflow/persistence orchestration đáng kể; screen CustomerOrderPage, KitchenPage và POS TableView vẫn có state/actions dài. Đừng chỉ chuyển nguyên HTTP handlers sang services rồi đổi tên `req` thành `context`.

Ưu tiên tiếp theo:

1. Có frontend dependencies và chạy Next/Vite build + typecheck/lint, sau đó smoke test QR ordering, kitchen và desktop offline reconnect.
2. Tách order settlement/inventory deductions, webhook settlement, table/shift operations từng use case với plain input/result DTOs và tests bảo toàn transaction/event ordering. Không tạo transactions mới lồng trong transactions cũ.
3. Tách data/session/polling hooks khi đã có component/lifecycle regression coverage; giữ ownership và effect dependency/cleanup rõ ràng.
4. Chuyển CLI/maintenance utilities ra `scripts/` sau khi kiểm tra mọi invocation/data file path; script `seed` hiện tham chiếu file không có trong checkout cần quyết định riêng.
5. Thay startup schema repair bằng migration/release plan riêng. Chưa chạy/sửa schema trong thay đổi này.
6. Hoàn thành các ADR impersonation lifecycle/issuance/audit tasks theo authorization đã duyệt, không trộn vào structural refactor.

Những vấn đề chức năng/security có sẵn được bảo toàn, không tự động coi là đã sửa vì cấu trúc đẹp hơn. Không đổi branches/commits; các thay đổi có sẵn được giữ. `src/models/index.js`, idempotency middleware và migrations không bị sửa bởi refactor này.
