// Test-only projection: associations exist only when the query requests them.
// Keep unloaded, loaded-null and loaded-empty states observably different.
function projectUserAssociations(user, role, options = {}) {
    const snapshot = { ...user };
    delete snapshot.role;
    const roleInclude = (options.include || []).find(include => include.association === 'role' || include.as === 'role');
    if (!roleInclude) return snapshot;
    if (role == null) { snapshot.role = role; return snapshot; }
    snapshot.role = { ...role };
    delete snapshot.role.Permissions;
    if ((roleInclude.include || []).some(include => include.association === 'Permissions' || include.as === 'Permissions')) {
        snapshot.role.Permissions = Array.isArray(role.Permissions)
            ? role.Permissions.map(permission => permission && typeof permission === 'object' ? { ...permission } : permission)
            : role.Permissions;
    }
    return snapshot;
}

module.exports = { projectUserAssociations };
