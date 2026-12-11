// Redact known credential parameters without changing the actual request URL.
module.exports = function safeLogUrl(value) {
    if (typeof value !== 'string' || !value) return '-';
    try {
        const parsed = new URL(value, 'http://log.invalid');
        for (const key of [...parsed.searchParams.keys()]) {
            if (/token|password|pin|secret|auth|signature|api[_-]?key|credential/i.test(key)) {
                parsed.searchParams.set(key, '[REDACTED]');
            }
        }
        const prefix = /^https?:\/\//i.test(value) ? `${parsed.protocol}//${parsed.host}` : '';
        return `${prefix}${parsed.pathname}${parsed.search}`;
    } catch {
        // Never fall back to a raw credential-bearing URL on parsing failure.
        return '[invalid-url]';
    }
};
