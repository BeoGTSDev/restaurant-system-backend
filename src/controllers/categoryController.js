const categories = require('../services/categoryService');

const createCategory = async (req, res) => {
    const category = await categories.createCategory(req.body);
    res.status(201).json({ success: true, message: 'Category created successfully', data: category });
};

const bulkCreateCategories = async (req, res) => {
    const { createdCategories, errors } = await categories.bulkCreateCategories(req.body?.categories);
    res.status(201).json({
        success: true,
        message: `${createdCategories.length} categories created successfully`,
        data: createdCategories,
        errors
    });
};

const getAllCategories = async (_req, res) => {
    res.status(200).json({ success: true, data: await categories.getAllCategories() });
};

module.exports = { createCategory, bulkCreateCategories, getAllCategories };
