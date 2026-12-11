// Reusable helper code used by startup or business files.
const { sequelize, Permission, Role } = require('../models');
const { PERMISSIONS, DEFAULT_ROLE_PERMISSIONS } = require('../config/roleAccess');
const { withRbacTransaction } = require('../services/authorizationTransaction');

// Helper: handles the sync role access action and returns the value to its caller.
const syncRoleAccess = async () => {
    await sequelize.sync();
    await withRbacTransaction(async transaction => {
    for (const [name, description] of PERMISSIONS) {
        const [permission] = await Permission.findOrCreate({ where: { name }, defaults: { description }, transaction });
        if (permission.description !== description) await permission.update({ description }, { transaction });
    }
    for (const [roleName, names] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
        const [role] = await Role.findOrCreate({ where: { name: roleName }, defaults: { label: roleName }, transaction });
        const permissions = await Permission.findAll({ where: { name: names }, transaction });
        await role.setPermissions(permissions, { transaction });
    }
    });
    console.log('Role access matrix synchronized');
};

if (require.main === module) syncRoleAccess().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
module.exports = syncRoleAccess;
