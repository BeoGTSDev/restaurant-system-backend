const { isProxy, isNativeError } = require('node:util').types;

const LIMITS = Object.freeze({ param: 128, field: 128, msg: 512, message: 512 });
const MAX_ITEMS = 50;

// Inspect data descriptors only: never invoke getters, coercion or serialization.
// Proxies are rejected before descriptor access so their traps cannot run here.
function ownValue(object, key) {
    if (!object || typeof object !== 'object' || isProxy(object)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function sanitizeValidationMetadata(error) {
    const items = ownValue(error, 'errors');
    if (!items || isProxy(items) || !Array.isArray(items)) return [];
    const result = [];
    for (let index = 0; index < Math.min(ownValue(items, 'length'), MAX_ITEMS); index++) {
        const item = ownValue(items, String(index));
        if (!item || typeof item !== 'object' || isProxy(item) || isNativeError(item) || Array.isArray(item)) continue;
        const safe = Object.create(null);
        for (const [key, limit] of Object.entries(LIMITS)) {
            const value = ownValue(item, key);
            if (typeof value === 'string' && value.length <= limit) safe[key] = value;
        }
        result.push(safe);
    }
    return result;
}

module.exports = sanitizeValidationMetadata;
