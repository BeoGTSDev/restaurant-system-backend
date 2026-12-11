// Internal request binding only. Identity must come from createAuthContext after
// verified JWT/current-user resolution; descriptors are not a server-code sandbox.
const unavailable = () => { throw new Error('Authorization data unavailable'); };

function prepareAuthContext(req) {
    const descriptor = Object.getOwnPropertyDescriptor(req, 'authContext');
    // Never delete/reuse an installed binding, or trust a locked lookalike.
    if (descriptor && !descriptor.configurable) unavailable();
    if (descriptor && !Reflect.deleteProperty(req, 'authContext')) unavailable();
    // An inherited context cannot be cleared and must not masquerade as ours.
    if ('authContext' in req) unavailable();
    if (!Object.isExtensible(req)) unavailable();
}

function bindAuthContext(req, context) {
    if ('authContext' in req || !context || typeof context !== 'object'
        || !Object.isFrozen(context)) unavailable();
    Object.defineProperty(req, 'authContext', {
        value: context,
        writable: false,
        configurable: false,
        enumerable: true
    });
}

module.exports = { prepareAuthContext, bindAuthContext };
