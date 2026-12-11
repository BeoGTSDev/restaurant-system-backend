const { Zone, Table } = require('../models');
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const withTables = () => ({ include: [{ model: Table, as: 'tables', attributes: ['id', 'name', 'status'] }] });

async function createZone({ name, description }) {
    if (!name) fail(400, 'Zone name is required');
    if (await Zone.findOne({ where: { name } })) fail(400, 'Zone name already exists');
    return Zone.create({ name, description });
}

const getAllZones = () => Zone.findAll(withTables());

async function getZoneById(id) {
    const zone = await Zone.findByPk(id, withTables());
    if (!zone) fail(404, 'Zone not found');
    return zone;
}

async function updateZone(id, { name, description }) {
    const zone = await Zone.findByPk(id);
    if (!zone) fail(404, 'Zone not found');
    if (name && name !== zone.name) {
        if (await Zone.findOne({ where: { name } })) fail(400, 'Zone name already exists');
        zone.name = name;
    }
    // Preserve the existing truthy-field update semantics in this structural change.
    if (description) zone.description = description;
    await zone.save();
    return zone;
}

async function deleteZone(id) {
    const zone = await Zone.findByPk(id);
    if (!zone) fail(404, 'Zone not found');
    const count = await Table.count({ where: { zoneId: id } });
    if (count > 0) fail(400, `Cannot delete zone. It has ${count} table(s). Remove tables first.`);
    await zone.destroy();
}

module.exports = { createZone, getAllZones, getZoneById, updateZone, deleteZone };
