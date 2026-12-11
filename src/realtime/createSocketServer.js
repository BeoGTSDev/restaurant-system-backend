const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const { originAllowed } = require('../config/cors');
const { isImpersonationPayload } = require('../utils/impersonationSession');

module.exports = function createSocketServer(server) {
    const io = new Server(server, {
        cors: { origin: (origin, callback) => originAllowed(origin) ? callback(null, true) : callback(new Error('Origin not allowed by CORS')), methods: ['GET', 'POST'] }
    });
io.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth?.token;
        if (!token) return next(new Error('Authentication required'));
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        // No equivalent per-packet lifecycle boundary exists yet. Reject all
        // impersonation handshakes, including legacy/malformed marked sessions.
        if (isImpersonationPayload(payload)) return next(new Error('Impersonated socket sessions are not supported'));
        const { User } = require('../models');
        const user = await User.findByPk(payload.id, { attributes: ['id', 'isActive'] });
        if (!user?.isActive) return next(new Error('Account disabled'));
        socket.userId = user.id;
        next();
    } catch {
        next(new Error('Invalid socket authentication'));
    }
});

io.on('connection', (socket) => {
    console.log(`New client connected: ${socket.id}`);

    socket.on('disconnect', () => {
        console.log('Client disconnected');
    });
});

    return io;
};
