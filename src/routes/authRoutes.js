// OpenAPI documentation: src/config/openapi.js (only registered endpoints).
// Route file: maps URLs to checks and controller functions.
const express = require('express');
const router = express.Router();
const { login, staffLogin, authorizeSupervisorAction } = require('../controllers/authControllers');
const { authLimiter } = require('../middleware/rateLimitMiddleware');
const { verifyToken } = require('../middleware/authMiddleware');
const { validateLogin, validateStaffLogin, validateSupervisorCode } = require('../middleware/validation');

router.post('/login', authLimiter, ...validateLogin, login);

router.post('/staff-login', authLimiter, ...validateStaffLogin, staffLogin);
router.post('/authorize-supervisor', verifyToken, authLimiter, ...validateSupervisorCode, authorizeSupervisorAction);

module.exports = router;
