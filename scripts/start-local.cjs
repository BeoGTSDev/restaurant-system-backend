// Local development only. Never runs the deployed server's schema-repair bootstrap.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const dotenv = require('dotenv');

const root = path.resolve(__dirname, '..');
const file = path.join(root, '.env.local');
if (!fs.existsSync(file)) throw new Error('Create the ignored .env.local development configuration first');
for (const key of Object.keys(process.env)) {
    if (/^(DB_|DATABASE_|PG|POSTGRES|RAILWAY|ADMIN_|SEPAY_|JWT_SECRET$)/i.test(key)) delete process.env[key];
}
Object.assign(process.env, dotenv.parse(fs.readFileSync(file)), {
    MLS_LOCAL_DEV: 'true', NODE_ENV: 'development',
    DATABASE_URL: '', DATABASE_PUBLIC_URL: '',
    RAILWAY_TCP_PROXY_DOMAIN: '', RAILWAY_TCP_PROXY_PORT: ''
});
const { sequelize, User } = require('../src/models');

async function start() {
    if (sequelize.config.host !== '127.0.0.1' || Number(sequelize.config.port) !== 55432
        || sequelize.config.database !== 'maison_lucas_sync_local') {
        throw new Error('Refusing to start: this launcher requires the dedicated local development database');
    }
    await sequelize.authenticate();
    const [[identity]] = await sequelize.query('SELECT current_database() AS name, host(inet_server_addr()) AS host, inet_server_port() AS port');
    if (identity.name !== 'maison_lucas_sync_local' || identity.host !== '127.0.0.1' || Number(identity.port) !== 55432) {
        throw new Error('Local database identity check failed');
    }
    if (process.argv.includes('--init')) {
        const tables = await sequelize.getQueryInterface().showAllTables();
        if (tables.length) throw new Error('Refusing initialization: the local database is not empty');
        await sequelize.sync();
        await require('../src/utils/initData')();
        if (!await User.count()) throw new Error('Local administrator initialization failed');
        console.log('Fresh local schema and administrator initialized');
    }
    const app = require('../src/app');
    const server = http.createServer(app);
    app.locals.io = require('../src/realtime/createSocketServer')(server);
    server.on('error', error => { console.error('LOCAL_HTTP_ERROR', error.code || error.name); process.exitCode = 1; });
    server.listen(Number(process.env.API_PORT || 5000), '127.0.0.1', () => {
        console.log('LOCAL_API_READY http://localhost:5000 — PostgreSQL 127.0.0.1:55432');
    });
}
start().catch(async error => {
    console.error('LOCAL_START_FAILED', error.name, error.original?.code || error.parent?.code || '');
    // Only local configuration/guard errors are safe to display verbatim.
    if (!error.original && !error.parent) console.error(error.message);
    await sequelize.close(); process.exitCode = 1;
});
