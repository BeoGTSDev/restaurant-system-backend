const configuredOrigins = String(process.env.CLIENT_URL || 'http://localhost:5173,http://localhost:3000,http://localhost:3010,null')
    .split(',').map(value => value.trim()).filter(Boolean);
// Function: runs the origin allowed step and returns its result to the caller.
const originAllowed = (origin) => !origin
    || configuredOrigins.includes(origin)
    || /^https:\/\/[a-z0-9-]+\.up\.railway\.app$/i.test(origin);

module.exports = { originAllowed };
