// Reusable helper code used by startup or business files.
const bcrypt = require('bcryptjs');
const { User, Role, Permission } = require('../models');
const { PERMISSIONS: PERMISSION_DEFINITIONS, DEFAULT_ROLE_PERMISSIONS } = require('../config/roleAccess');
const { withRbacTransaction } = require('../services/authorizationTransaction');
const PERMISSIONS = PERMISSION_DEFINITIONS.map(([name]) => name);

const ROLES = [
    'Admin',
    'RM',
    'AssistantManager',
    'Leader',
    'Waiter',
    'Reception',
    'Cashier',
    'Chef',
    'HR',
    'SupplyManager',
    'Customer'
];

const ROLE_PERMISSIONS = DEFAULT_ROLE_PERMISSIONS;

// Helper: runs the init data step and returns the value to its caller.
const initData = async () => {
    try {
        await withRbacTransaction(async transaction => {
        // create permissions
        const newlyCreatedPermissions = new Set();
        for (const [permName, description] of PERMISSION_DEFINITIONS) {
            const [permission, created] = await Permission.findOrCreate({ where: { name: permName }, defaults: { description }, transaction });
            if (created) newlyCreatedPermissions.add(permission.name);
        }

        // create roles
        const roleMap = {};
        const newlyCreatedRoles = new Set();
        for (const roleName of ROLES) {
            const [role, created] = await Role.findOrCreate({ where: { name: roleName }, defaults: { label: roleName }, transaction });
            roleMap[roleName] = role;
            if (created) newlyCreatedRoles.add(roleName);
        }

        // Apply the full default matrix only to new roles. Existing role choices
        // made in Roles & Access are preserved; only newly introduced permissions
        // are added according to their default role mapping.
        for (const [roleName, perms] of Object.entries(ROLE_PERMISSIONS)) {
            const role = roleMap[roleName];
            if (!role) continue;
            const namesToAdd = newlyCreatedRoles.has(roleName)
                ? perms
                : perms.filter(name => newlyCreatedPermissions.has(name));
            if (!namesToAdd.length) continue;
            const permRecords = await Permission.findAll({ where: { name: namesToAdd }, transaction });
            await role.addPermissions(permRecords, { transaction });
        }

        // create admin user if none exists
        const userCount = await User.count({ transaction });
        if (userCount === 0) {
            const insecureDevelopmentBootstrap =
                process.env.NODE_ENV !== 'production'
                && String(process.env.ALLOW_INSECURE_DEV_ADMIN).toLowerCase() === 'true';
            const initialPassword = process.env.ADMIN_INITIAL_PASSWORD
                || (insecureDevelopmentBootstrap ? 'admin123' : null);
            if (!initialPassword) {
                throw new Error(
                    'ADMIN_INITIAL_PASSWORD is required when creating the first administrator. '
                    + 'For isolated local development only, explicitly set ALLOW_INSECURE_DEV_ADMIN=true.'
                );
            }
            const salt = await bcrypt.genSalt(10);
            const hashedPassword = await bcrypt.hash(initialPassword, salt);
            const adminRole = roleMap['Admin'];

            const admin = await User.create({
                fullName: 'System Admin',
                email: 'admin@rms.com',
                password: hashedPassword,
                isActive: true,
                roleId: adminRole ? adminRole.id : null
            }, { transaction });

            // If ADMIN_2FA_REQUIRED is set, attempt to generate a TOTP secret for admin
            try {
                if (String(process.env.ADMIN_2FA_REQUIRED).toLowerCase() === 'true') {
                    let speakeasy;
                    try { speakeasy = require('speakeasy'); } catch (e) { speakeasy = null; }
                    if (speakeasy) {
                        const secret = speakeasy.generateSecret({ name: 'RMS Admin (' + admin.email + ')' });
                        admin.totpSecret = secret.base32;
                        await admin.save({ transaction });
                        console.log('Admin 2FA secret generated. Complete enrolment using an authorised administrative process.');
                    } else {
                        console.log('ADMIN_2FA_REQUIRED is true but speakeasy is not installed; please install speakeasy to enable 2FA.');
                    }
                }
            } catch (e) {
                console.warn('Failed to auto-generate admin 2FA secret:', e.message || e);
            }

            console.log('Initial administrator account created. Rotate its password before operational use.');
        }

        });
        console.log('Roles and permissions initialized');
    } catch (error) {
        console.error('Error initializing data:', error);
        throw error;
    }
};

if (require.main === module) {
    initData().then(() => {
        console.log('initData finished');
        process.exit(0);
    }).catch(err => {
        console.error(err);
        process.exit(1);
    });
}

module.exports = initData;
