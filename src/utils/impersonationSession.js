// Apply only to a JWT payload whose signature has already been verified.
const TYPE = 'staff-impersonation';
const VERSION = 1;
const TTL_SECONDS = 600;
const owns = (payload, key) => Object.hasOwn(payload, key);

function isImpersonationPayload(payload) {
    return payload !== null && typeof payload === 'object'
        && (owns(payload, 'impersonatedBy') || owns(payload, 'impersonationTokenVersion') || payload.type === TYPE);
}

function validateSessionClaims(payload, now = Math.floor(Date.now() / 1000)) {
    const reject = () => { throw Object.assign(new Error('Invalid impersonation session'), { status: 401 }); };
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) reject();
    if (!isImpersonationPayload(payload)) return;
    if (!owns(payload, 'type') || payload.type !== TYPE
        || !owns(payload, 'impersonationTokenVersion') || payload.impersonationTokenVersion !== VERSION
        || !owns(payload, 'impersonatedBy')
        || !Number.isSafeInteger(payload.impersonatedBy) || payload.impersonatedBy <= 0
        || !owns(payload, 'iat') || !Number.isSafeInteger(payload.iat) || payload.iat <= 0
        || !owns(payload, 'exp') || !Number.isSafeInteger(payload.exp)
        || payload.iat > now || payload.exp <= now || payload.exp <= payload.iat
        || payload.exp - payload.iat > TTL_SECONDS) reject();
}

module.exports = { TYPE, VERSION, TTL_SECONDS, isImpersonationPayload, validateSessionClaims };
