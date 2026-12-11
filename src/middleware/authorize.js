// Compatibility import for existing routes. verifyToken must run first.
// Never infer grants from role names or substitute cached grants for fresh data.
module.exports = require('./authMiddleware').authorize;
