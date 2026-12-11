const { permissionsResolved, hasPermission } = require('../utils/accessPolicy');

const userFields = new Set(['fullName', 'email', 'staffCode', 'password', 'pin', 'roleId', 'isActive']);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

const canManageRoles = actor => hasPermission(actor, 'manage_roles');

function assertCanAssignRole(actor) {
    if (!permissionsResolved(actor)) fail(503, 'Authorization data unavailable');
    if (!canManageRoles(actor)) fail(403, 'Assigning or changing a role requires manage_roles');
}

// Compare current database permissions, never role labels or a static hierarchy.
function assertCanManageUser(actor, target) {
    if (!permissionsResolved(actor)) fail(503, 'Authorization data unavailable');
    if (canManageRoles(actor)) return;
    if (target.role?.name === 'Admin') fail(403, 'Cannot manage a privileged account');
    if ((target.roleId != null || target.role) && (!Array.isArray(target.role?.Permissions)
        || target.role.Permissions.some(permission => typeof permission?.name !== 'string' || !permission.name))) {
        fail(403, 'Cannot verify target account permissions');
    }
    const actorPermissions = new Set(actor.permissions);
    const targetPermissions = (target.role?.Permissions || []).map(permission => permission.name);
    if (targetPermissions.some(permission => !actorPermissions.has(permission))) {
        fail(403, 'Cannot manage an account with permissions beyond your own');
    }
}

function validateUserBody(body, { create = false, statusOnly = false } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid user payload');
    const allowed = statusOnly ? new Set(['isActive']) : userFields;
    if (Object.keys(body).some(field => !allowed.has(field))) fail(400, 'Unsupported user field');
    for (const field of ['fullName', 'email', 'staffCode']) {
        if (body[field] !== undefined && (typeof body[field] !== 'string' || !body[field].trim())) {
            fail(400, `${field} must be a non-empty string`);
        }
    }
    if (body.isActive !== undefined && typeof body.isActive !== 'boolean') {
        fail(400, 'Active status must be true or false');
    }
    if (statusOnly && typeof body.isActive !== 'boolean') fail(400, 'Active status must be true or false');
    if (body.roleId !== undefined) {
        const value = body.roleId;
        if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value))
            || !Number.isSafeInteger(Number(value))) fail(400, 'roleId must be a positive integer');
    }
    for (const field of ['password', 'pin']) {
        if (body[field] !== undefined && (!['string', 'number'].includes(typeof body[field])
            || !/^\d{4}$/.test(String(body[field])))) fail(400, 'PIN must be exactly 4 digits');
    }
    if (body.password !== undefined && body.pin !== undefined && String(body.password) !== String(body.pin)) {
        fail(400, 'password and pin must match when both are supplied');
    }
    if (create) {
        if (!body.roleId) fail(400, 'Role is required');
        if (body.password === undefined && body.pin === undefined) fail(400, 'PIN is required');
        // Creation has always produced active accounts. Do not silently accept a different state.
        if (body.isActive === false) fail(400, 'New staff accounts must be active');
    }
}

module.exports = { assertCanAssignRole, assertCanManageUser, validateUserBody };
