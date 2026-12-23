# Local development database

The dedicated PostgreSQL 17 cluster listens on `127.0.0.1:55432` and uses database
`maison_lucas_sync_local`. Railway is retired: `.env` and `.env.local` both point
to this database.
Credentials are stored in ignored `.env.local`; do not commit that file.

Start the existing local cluster from PowerShell if it is stopped:

```powershell
& 'C:/Program Files/PostgreSQL/17/bin/pg_ctl.exe' -D "$env:LOCALAPPDATA/MaisonLucasSync/postgres-dev-17/data" -l "$env:LOCALAPPDATA/MaisonLucasSync/postgres-dev-17/postgres.log" -w start
```

From the backend directory:

```powershell
npm run dev
```

`npm run dev` restarts on file changes; `npm run dev:local` starts the same local API
without watching.

The API listens at http://localhost:5000 and Swagger is at
http://localhost:5000/api-docs. This launcher verifies the local database identity
before serving requests and does not run the deployed schema-repair bootstrap.
Normal startup does not synchronize or seed the schema.

`npm run dev:local -- --init` is only for the first initialization of an empty
local database. It refuses a nonempty database. The current local database has
already been initialized with roles, permissions and an Admin (`admin@rms.com`).
The initial Admin password is in `.env.local`. Menu, tables and orders are not
copied from Railway.

Frontend web ports: POS `5173`, customer `3000`, kitchen `3010`. Their API base
URL must be `http://localhost:5000/api`.
