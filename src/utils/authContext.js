const { randomUUID } = require('node:crypto');

const positiveId = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const invalidClaims = () => { throw Object.assign(new Error('Invalid authentication identity claims'), { status: 401 }); };

// Call only AFTER signature verification and current effective-user resolution.
// Signed attribution is NOT a claim of current actor eligibility or ADR compliance.
function createAuthContext(payload, effectiveUserId) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalidClaims();
    if (!positiveId(effectiveUserId)) {
        throw Object.assign(new Error('Authorization data unavailable'), { status: 503 });
    }
    const subject = payload.id;
    const validSubject = positiveId(subject) || (typeof subject === 'string' && /^[1-9]\d*$/.test(subject) && positiveId(Number(subject)));
    if (!Object.hasOwn(payload, 'id') || !validSubject || Number(subject) !== effectiveUserId) invalidClaims();
    const isImpersonated = Object.hasOwn(payload, 'impersonatedBy');
    const originalActorId = isImpersonated ? payload.impersonatedBy : null;
    if (isImpersonated && (!positiveId(originalActorId) || originalActorId === effectiveUserId)) invalidClaims();

    let impersonationTokenVersion = null;
    if (Object.hasOwn(payload, 'impersonationTokenVersion')) {
        if (!isImpersonated || !positiveId(payload.impersonationTokenVersion)) invalidClaims();
        impersonationTokenVersion = payload.impersonationTokenVersion;
    }

    return Object.freeze({
        isImpersonated,
        effectiveUserId,
        originalActorId,
        impersonationTokenVersion,
        requestId: randomUUID()
    });
}

module.exports = createAuthContext;
