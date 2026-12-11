const zones = require('../services/zoneService');

const createZone = async (req, res) => {
    const zone = await zones.createZone(req.body);
    res.status(201).json({ success: true, message: 'Zone created successfully', data: zone });
};
const getAllZones = async (_req, res) => {
    res.status(200).json({ success: true, message: 'Zones fetched successfully', data: await zones.getAllZones() });
};
const getZoneById = async (req, res) => {
    res.status(200).json({ success: true, message: 'Zone fetched successfully', data: await zones.getZoneById(req.params.id) });
};
const updateZone = async (req, res) => {
    const zone = await zones.updateZone(req.params.id, req.body);
    res.status(200).json({ success: true, message: 'Zone updated successfully', data: zone });
};
const deleteZone = async (req, res) => {
    await zones.deleteZone(req.params.id);
    res.status(200).json({ success: true, message: 'Zone deleted successfully' });
};
module.exports = { createZone, getAllZones, getZoneById, updateZone, deleteZone };
