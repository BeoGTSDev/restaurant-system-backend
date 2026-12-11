const { sequelize } = require('../models');

// All online RBAC writers and maintenance RBAC writers take this one lock FIRST.
// READ COMMITTED ensures reads after a queued lock see the previous holder's commit.
async function withRbacTransaction(work) {
    return sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async transaction => {
        await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
        await sequelize.query("SET LOCAL statement_timeout = '15s'", { transaction });
        await sequelize.query("SET LOCAL idle_in_transaction_session_timeout = '15s'", { transaction });
        await sequelize.query('SELECT pg_advisory_xact_lock(1296847669, 1)', { transaction });
        return work(transaction);
    });
}

module.exports = { withRbacTransaction };
