jest.mock('../src/models/Category', () => ({ findOne: jest.fn(), findAll: jest.fn(), create: jest.fn() }));
jest.mock('../src/models', () => ({
    Zone: { findOne: jest.fn(), findAll: jest.fn(), findByPk: jest.fn(), create: jest.fn() },
    Table: { count: jest.fn() }, Order: {}, Product: {}, Category: {}, User: {},
    OrderItem: { findAll: jest.fn() }, BusinessDay: { findOne: jest.fn() },
    KitchenBillHistory: {}, KitchenEvent: {}
}));
const express = require('express');
const request = require('supertest');
const Category = require('../src/models/Category');
const models = require('../src/models');
const categories = require('../src/controllers/categoryController');
const zones = require('../src/controllers/zoneController');
const kitchen = require('../src/controllers/kitchenController');
const errors = require('../src/middleware/errorHandler');

// Actual Express 5/controllers/services, persistence doubles; no database workflow.
function appFor(method, path, handler) {
    const app = express(); app.use(express.json()); app[method](path, handler); app.use(errors); return app;
}
beforeEach(() => { jest.resetAllMocks(); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

test('category creation preserves status/envelope and explicit field whitelist', async () => {
    Category.create.mockImplementation(async data => ({ id: 4, ...data }));
    const response = await request(appFor('post', '/category', categories.createCategory)).post('/category').send({ name: 'Main', description: 'Meals', id: 99, isActive: false });
    expect(response.status).toBe(201);
    expect(response.body).toEqual({ success: true, message: 'Category created successfully', data: { id: 4, name: 'Main', description: 'Meals' } });
    expect(Category.create).toHaveBeenCalledWith({ name: 'Main', description: 'Meals' });
});
test('duplicate category rejection propagates through Express 5 without writing', async () => {
    Category.findOne.mockResolvedValue({ id: 1 });
    const response = await request(appFor('post', '/', categories.createCategory)).post('/').send({ name: 'Main' });
    expect(response.status).toBe(400); expect(response.body.message).toBe('Category name already exists'); expect(Category.create).not.toHaveBeenCalled();
});
test('category bulk import retains partial success, order and existing errors contract', async () => {
    Category.findOne.mockImplementation(async ({ where }) => where.name === 'Duplicate' ? { id: 1 } : null);
    Category.create.mockImplementation(async data => { if (data.name === 'Invalid') throw new Error('Invalid input'); return { id: 2, ...data }; });
    const response = await request(appFor('post', '/', categories.bulkCreateCategories)).post('/').send({ categories: [{ name: 'New' }, { name: 'Duplicate' }, { name: 'Invalid' }] });
    expect(response.status).toBe(201); expect(response.body.data).toEqual([{ id: 2, name: 'New', description: '' }]);
    expect(response.body.errors).toEqual(['Category "Duplicate" already exists', 'Error creating "Invalid": Invalid input']);
});
test.each([{}, { categories: [] }])('invalid bulk request remains 400', async body => {
    const response = await request(appFor('post', '/', categories.bulkCreateCategories)).post('/').send(body);
    expect(response.status).toBe(400); expect(Category.create).not.toHaveBeenCalled();
});
test('zone create validation and missing target retain 400/404 responses', async () => {
    expect((await request(appFor('post', '/', zones.createZone)).post('/').send({})).status).toBe(400);
    expect((await request(appFor('get', '/:id', zones.getZoneById)).get('/9')).status).toBe(404);
});
test('zone update preserves truthy description semantics and avoids assigning arbitrary fields', async () => {
    const zone = { id: 7, name: 'Terrace', description: 'Existing', save: jest.fn() };
    models.Zone.findByPk.mockResolvedValue(zone);
    const response = await request(appFor('put', '/:id', zones.updateZone)).put('/7').send({ name: 'Terrace', description: '', id: 99 });
    expect(response.status).toBe(200); expect(zone.id).toBe(7); expect(zone.description).toBe('Existing'); expect(zone.save).toHaveBeenCalledTimes(1);
});
test('occupied zone cannot be deleted', async () => {
    const zone = { destroy: jest.fn() }; models.Zone.findByPk.mockResolvedValue(zone); models.Table.count.mockResolvedValue(2);
    const response = await request(appFor('delete', '/:id', zones.deleteZone)).delete('/7');
    expect(response.status).toBe(400); expect(response.body.message).toBe('Cannot delete zone. It has 2 table(s). Remove tables first.'); expect(zone.destroy).not.toHaveBeenCalled();
});
test('empty zone deletion keeps successful response body', async () => {
    const zone = { destroy: jest.fn() }; models.Zone.findByPk.mockResolvedValue(zone); models.Table.count.mockResolvedValue(0);
    const response = await request(appFor('delete', '/:id', zones.deleteZone)).delete('/7');
    expect(response.status).toBe(200); expect(response.body).toEqual({ success: true, message: 'Zone deleted successfully' }); expect(zone.destroy).toHaveBeenCalledTimes(1);
});
test('kitchen station queue still resolves configuration through the extracted query service', async () => {
    models.BusinessDay.findOne.mockResolvedValue({ id: 1 }); models.OrderItem.findAll.mockResolvedValue([]);
    const response = await request(appFor('get', '/:code', kitchen.getStationQueue)).get('/HOT');
    expect(response.status).toBe(200); expect(response.body.success).toBe(true); expect(response.body.data.station.code).toBe('HOT'); expect(response.body.data.items).toEqual([]);
});
test('unexpected persistence failures are forwarded to error handling rather than success', async () => {
    Category.findAll.mockRejectedValue(new Error('Synthetic unavailable'));
    const response = await request(appFor('get', '/', categories.getAllCategories)).get('/');
    expect(response.status).toBe(500); expect(response.body.success).toBe(false);
});
