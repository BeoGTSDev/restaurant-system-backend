# MLS-BE-005 transactional authorization boundary

Status: implemented; independent security/concurrency review required. No production-readiness claim.

## Protocol and serial ordering

All participating writers start a Sequelize managed transaction at READ COMMITTED,
set local lock_timeout=5s, statement_timeout=15s and
idle_in_transaction_session_timeout=15s, then acquire PostgreSQL transaction-scoped
advisory lock `(1296847669, 1)` BEFORE reading authorization or mutating rows.
This database-wide RBAC mutex is intentionally coarse: staff/access administration
is low frequency, and one lock covers user-role and role-permission membership
changes without schema changes, missing-row locks, or a competing lock mechanism.

Lock order: transaction -> local limits -> RBAC advisory lock -> fresh actor with
role/Permissions -> fresh target/role/permission reads -> policy checks -> writes
-> COMMIT -> HTTP success. Implicit row/FK locks occur only after the advisory lock.
Queued transactions read a fresh READ COMMITTED statement snapshot after acquiring
the lock; do not replace this with an earlier REPEATABLE READ snapshot.

If HR owns the lock first, its eligible write commits before promotion/revocation.
If promotion/revocation owns the lock first, the queued writer reloads actor and
target state and is denied when no longer eligible. Successful writes linearize
at commit. Route middleware remains an early gate, never the final write decision.

There are no network calls or user interaction inside this boundary. Existing
local bcrypt work remains inside; it adds bounded operational contention and should
be measured before optimizing. The JSON response is buffered until commit succeeds.

## Mutation surface

| HTTP/utility path | Final gate | Transactional rows/associations |
|---|---|---|
| POST /api/users/create | manage_users + existing assertCanAssignRole | actor, chosen Role, Users create/code lookup |
| PATCH /api/users/:id | manage_users + existing target-subset/role-assignment policy | actor, target role/Permissions, Users update |
| PATCH /api/users/:id/status | manage_users + existing target policy | actor, target role/Permissions, Users status |
| DELETE /api/users/:id | manage_users + existing target policy | actor, target role/Permissions, Users destroy/FK effects |
| PATCH /api/users/me/pin | active authenticated actor + current PIN | actor, Users password |
| POST/PUT/DELETE /api/roles[/id] | manage_roles | actor, Roles and association/FK effects |
| POST /api/roles/permissions | manage_roles | actor, Permissions create |
| PUT /api/roles/:id/permissions | manage_roles | actor, Roles, Permissions, RolePermission membership |
| POST /api/roles/:id/assign-user | manage_roles | actor, chosen Role, target Users.roleId |
| initData / syncRoleAccess | trusted operator, no HTTP actor | same advisory lock and explicit transaction on all RBAC data queries |

Admin bypass, custom-role grants, read-only GET /api/roles exception, unchanged
roleId edits, and existing delegation remain unchanged. Role-manager delegation is
still intentionally powerful; this change does not invent a role hierarchy.

Login/impersonation issue tokens but do not persist RBAC mutations. Subsequent
management writes reload authoritative state inside the boundary. The exported
auth register function is not registered in authRoutes; if enabled later it must
join this protocol before any authorization-sensitive user creation is exposed.

Maintenance schema startup/sync remains pre-existing behavior, outside the RBAC data
protocol, and must run in an exclusive maintenance window. This task does not run
those utilities against an existing database or change schema/migrations.

## Failure and operational behavior

Managed transactions roll back on throws, next(error), and JSON status >=400.
SQLSTATE 55P03 (lock timeout), 40P01 (deadlock) and 40001 (serialization conflict)
return HTTP 409 with no automatic retry. Other dependency/transaction errors,
including statement/idle timeout, return 503. Existing policy errors retain their
status and explicit rejected JSON responses retain their bodies. Successful JSON
shapes and endpoint paths are unchanged. Clients may refresh/retry failed requests;
no transparent server-side mutation retry is introduced.

One advisory lock removes cycles between participating RBAC writers; it does not
prevent deadlocks with SQL that takes other locks first or ignores the protocol.
Every new runtime or maintenance RBAC writer must join this protocol. Direct SQL,
external scripts and old application versions bypassing it are outside guarantees.
Roll out all writers together; drain old versions before relying on the boundary.
Long queues occupy database pool connections; bounded load verification is not a
capacity benchmark. Lost COMMIT acknowledgement remains an ambiguous outcome;
this work does not introduce exactly-once semantics or change idempotency.

## Verification

Use dependencies already installed in an external sandbox, never project .env:

```powershell
node tests/qa/run-isolated.cjs '<sandbox>/deps/node_modules'
node tests/userManagement.security.cjs
node tests/idempotencyBoundary.security.cjs
```

The runner creates a NEW loopback PostgreSQL cluster/database, asserts its actual
data_directory, port and empty schema before plain sync, runs acceptance, original
R03 regression, C01-C12 concurrency and Jest, then stops only its owned cluster.
Controlled interleavings inspect pg_locks for a real ungranted advisory lock;
Sequelize hooks pause real SQL writes before commit. Failure tests use actual SQL
errors; injected SQLSTATE tests are not genuine deadlock/serialization workloads.
No tests claim browser/POS E2E or production deployment readiness.
