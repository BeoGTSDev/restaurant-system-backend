// Executable entry point. The exported app remains compatible with existing consumers.
const app = require('./app');
const http = require('http');
const createSocketServer = require('./realtime/createSocketServer');
const server = http.createServer(app);
app.locals.io = createSocketServer(server);

async function startServer() {
    try {
        await require('./bootstrap/initializeDatabase')();
        const port = process.env.API_PORT || process.env.PORT || 5000;
        server.listen(port, () => console.log(`Server is running on port ${port}`));
    } catch (error) {
        console.error('Server startup error:', error);
    }
}

if (require.main === module) startServer();

module.exports = app;
