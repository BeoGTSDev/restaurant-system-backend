const { User } = require('../models');
const { withRbacTransaction } = require('./authorizationTransaction');
const { permissionsResolved } = require('../utils/accessPolicy');

const deny = (status, message) => { throw Object.assign(new Error(message), { status }); };
const access = { include: [{ association: 'role', include: [{ association: 'Permissions' }] }] };

function resolvedPermissions(user) {
    if (user.role === undefined || (user.roleId != null && !user.role)
        || (user.role && !Array.isArray(user.role.Permissions))) deny(503, 'Authorization data unavailable');
    const permissions = user.role ? user.role.Permissions.map(permission => permission?.name) : [];
    if (!permissionsResolved({ permissions })) deny(503, 'Authorization data unavailable');
    return permissions;
}

// Returns only an authorized DTO, after managed transaction COMMIT succeeds.
// Signing/HTTP emission belong to the caller and never run under the mutex.
async function authorizeImpersonationIssuance(context, targetId) {
    if (!context || !Number.isSafeInteger(context.effectiveUserId) || context.effectiveUserId <= 0) {
        deny(401, 'Unauthorized');
    }
    if (context.isImpersonated) deny(403, 'Nested impersonation is not allowed');
    try {
        return await withRbacTransaction(async transaction => {
            const actor = await User.findByPk(context.effectiveUserId, { ...access, transaction });
            if (!actor) deny(401, 'Invalid Token: user not found');
            if (!actor.isActive) deny(403, 'Account is disabled');
            resolvedPermissions(actor);
            if (actor.role?.name !== 'Admin') deny(403, 'Admin role required');

            const target = await User.findByPk(targetId, { ...access, transaction });
            if (!target || !target.isActive) deny(404, 'Target account is missing or inactive');
            const permissions = resolvedPermissions(target);
            if (target.role?.name === 'Admin') deny(400, 'Admin accounts cannot be impersonated');
            return {
                originalActorId: actor.id,
                user: { id: target.id, fullName: target.fullName, email: target.email,
                    staffCode: target.staffCode, role: target.role?.name || null, permissions },
                roleId: target.roleId
            };
        });
    } catch (error) {
        const code = error.original?.code || error.parent?.code || error.code;
        if (['55P03', '40P01', '40001'].includes(code)) {
            deny(409, 'Authorization state is busy; refresh and retry');
        }
        if (error.status || error.statusCode) throw error;
        deny(503, 'Authorization transaction unavailable');
    }
}

module.exports = { authorizeImpersonationIssuance };
