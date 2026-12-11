// Startup configuration shared by the application.
const swaggerUi = require('swagger-ui-express');
const swaggerSpec = require('./openapi');

// Function: runs the swagger setup step and returns its result to the caller.
const swaggerSetup = (app) => {
    app.get('/api-docs.json', (req, res) => res.json(swaggerSpec));
    app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, { swaggerOptions: { persistAuthorization: false } }));
    console.log('API documentation: /api-docs (OpenAPI JSON: /api-docs.json)');
};

module.exports = swaggerSetup;
