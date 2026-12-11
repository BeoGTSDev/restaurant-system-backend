const Category = require('../models/Category');

async function createCategory({ name, description }) {
    if (await Category.findOne({ where: { name } })) {
        throw Object.assign(new Error('Category name already exists'), { status: 400 });
    }
    return Category.create({ name, description });
}

async function bulkCreateCategories(categories) {
    if (!Array.isArray(categories) || categories.length === 0) {
        throw Object.assign(new Error('Please provide an array of categories'), { status: 400 });
    }
    // Retain the established partial-success import contract and processing order.
    const createdCategories = [];
    const errors = [];
    for (const category of categories) {
        try {
            if (await Category.findOne({ where: { name: category.name } })) {
                errors.push(`Category "${category.name}" already exists`);
                continue;
            }
            createdCategories.push(await Category.create({ name: category.name, description: category.description || '' }));
        } catch (error) {
            errors.push(`Error creating "${category.name}": ${error.message}`);
        }
    }
    return { createdCategories, errors: errors.length > 0 ? errors : null };
}

const getAllCategories = () => Category.findAll();
module.exports = { createCategory, bulkCreateCategories, getAllCategories };
