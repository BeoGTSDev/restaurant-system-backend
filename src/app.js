// HTTP composition root: middleware, routes and error handling. No listener or DB writes.
const path = require('path');
const environmentFile = process.env.MLS_LOCAL_DEV === 'true' ? '../.env.local' : '../.env';
require('dotenv').config({ path: path.resolve(__dirname, environmentFile) });
require('./config/validateEnv')();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const requestLogger = require('./middleware/requestLogger');
const errorHandler = require('./middleware/errorHandler');
const { apiLimiter } = require('./middleware/rateLimitMiddleware');
const swaggerSetup = require('./config/swagger');
const { originAllowed } = require('./config/cors');
const { UPLOADS_DIR } = require('./config/uploads');
const registerRoutes = require('./routes/index');
const app = express();

// Security middleware
app.use(helmet());

// Request logging
app.use(requestLogger);

// Swagger API Documentation
if (process.env.NODE_ENV !== 'production') swaggerSetup(app);

// Menu images are public and shown by the POS and the guest site on other origins.
app.use('/uploads', express.static(UPLOADS_DIR, {
    index: false,
    setHeaders: res => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
}));

app.use((req, res, next) => {
    req.io = app.locals.io;
    next();
});
app.use(cors({
    origin: (origin, callback) => originAllowed(origin)
        ? callback(null, true)
        : callback(Object.assign(new Error('Origin not allowed by CORS'), { status: 403 })),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'auth-token', 'x-table-session', 'x-payment-token', 'Idempotency-Key']
}));

// Rate limiting runs after CORS: a 429 without CORS headers looks like a network
// failure to the POS, which would then switch to its offline queue.
app.use(apiLimiter);

// Body parser MUST come before routes
app.use(express.json({
    verify: (req, res, buffer) => {
        req.rawBody = Buffer.from(buffer);
    }
}));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

app.get('/', (req, res) => {
  res.send('<h1>Maison Lucas Server is running!</h1>');
});


registerRoutes(app);
app.use(errorHandler);

module.exports = app;
