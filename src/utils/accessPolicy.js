// Only authentication's resolved permission array is an authorization source.
// An empty array is a valid, authoritative result; missing/malformed data is not.
const permissionsResolved = actor => Array.isArray(actor?.permissions)
    && actor.permissions.every(name => typeof name === 'string' && name.length > 0);

const hasPermission = (actor, permission) => permissionsResolved(actor)
    && (actor.role === 'Admin' || actor.permissions.includes(permission));

module.exports = { permissionsResolved, hasPermission };
