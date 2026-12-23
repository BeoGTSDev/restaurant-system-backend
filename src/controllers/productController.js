// Controller file: receives request data, applies productController rules, and returns JSON.
const { Product, Category, ProductIngredient, Ingredient, OrderItem, sequelize } = require('../models/index');
const { publicImagePath } = require('../config/uploads');
const { getBusinessDate, resetExpiredDailyAvailability } = require('../utils/productAvailability');
const { availabilityValues: buildAvailabilityValues } = require('../services/availabilityService');
// HTTP handler: runs the availability values step. It reads req data, uses models/services, and sends JSON with res.
const availabilityValues = (status, remainingQty) => buildAvailabilityValues(status, remainingQty, getBusinessDate());

// HTTP handler: creates or starts create product. It reads req data, uses models/services, and sends JSON with res.
const createProduct = async (req, res, next) => {
    const { name, internalName, displayName, description, price, categoryId, status, remainingQty } = req.body;

    const existingProduct = await Product.findOne({ where: { name } });
    if (existingProduct) {
        const err = new Error('Product name already exists');
        err.status = 400;
        return next(err);
    }
    
    const imageUrl = req.file ? publicImagePath(req.file.filename) : null;

    const category = await Category.findByPk(categoryId);
    if (!category) {
        const err = new Error('Category not found');
        err.status = 404;
        return next(err);
    }

    const availability = availabilityValues(status || 'In Stock', remainingQty);
    const newProduct = await Product.create({
        name,
        internalName: internalName || null,
        displayName: displayName || null,
        description,
        price,
        imageUrl,
        categoryId,
        ...availability
    });

    res.status(201).json({
        success: true,
        message: 'Product created successfully',
        product: newProduct
    });
};

// HTTP handler: runs the bulk create products step. It reads req data, uses models/services, and sends JSON with res.
const bulkCreateProducts = async (req, res, next) => {
    const products = req.body?.products;

    if (!Array.isArray(products) || products.length === 0) {
        const err = new Error('Please provide an array of products');
        err.status = 400;
        return next(err);
    }

    const createdProducts = [];
    const errors = [];

    for (const product of products) {
        try {
            const existingProduct = await Product.findOne({ where: { name: product.name } });
            if (existingProduct) {
                errors.push(`Product "${product.name}" already exists`);
                continue;
            }

            const category = await Category.findByPk(product.categoryId);
            if (!category) {
                errors.push(`Category ID ${product.categoryId} for "${product.name}" not found`);
                continue;
            }

            const newProduct = await Product.create({
                name: product.name,
                internalName: product.internalName || null,
                displayName: product.displayName || null,
                description: product.description || '',
                price: product.price,
                imageUrl: product.imageUrl || null,
                categoryId: product.categoryId
            });
            createdProducts.push(newProduct);
        } catch (error) {
            errors.push(`Error creating "${product.name}": ${error.message}`);
        }
    }

    res.status(201).json({
        success: true,
        message: `${createdProducts.length} products created successfully`,
        data: createdProducts,
        errors: errors.length > 0 ? errors : null
    });
};

// HTTP handler: loads get all products data. It reads req data, uses models/services, and sends JSON with res.
const getAllProducts = async (req, res, next) => {
    await resetExpiredDailyAvailability(Product);
    const products = await Product.findAll({
        include: [{ model: Category, as: 'category', attributes: ['name'] }]
    });
    res.status(200).json({
        success: true,
        data: products
    });
};

// HTTP handler: loads get public products data. It reads req data, uses models/services, and sends JSON with res.
const getPublicProducts = async (req, res) => {
    await resetExpiredDailyAvailability(Product);
    const products = await Product.findAll({
        attributes: ['id', 'displayName', 'name', 'description', 'price', 'imageUrl', 'categoryId', 'status', 'remainingQty'],
        include: [
            { model: Category, as: 'category', attributes: ['name'] },
            {
                model: ProductIngredient,
                as: 'recipe',
                attributes: ['id'],
                include: [{ model: Ingredient, as: 'ingredient', attributes: ['name'] }]
            }
        ]
    });
    res.status(200).json({
        success: true,
        data: products.map(product => {
            const item = product.toJSON();
            item.name = item.displayName || item.name;
            item.allergenIngredients = (product.recipe || [])
                .map(link => link.ingredient?.name)
                .filter(Boolean);
            delete item.recipe;
            delete item.displayName;
            return item;
        })
    });
};

// HTTP handler: changes and saves update product. It reads req data, uses models/services, and sends JSON with res.
const updateProduct = async (req, res, next) => {
    const { id } = req.params;
    const { name, internalName, displayName, description, price, categoryId, status, remainingQty } = req.body;
    const canSetAvailability = req.user?.role === 'Admin'
        || req.user?.permissions?.includes('set_menu_availability');

    if ((status !== undefined || remainingQty !== undefined) && !canSetAvailability) {
        const err = new Error('Forbidden: menu availability permission required');
        err.status = 403;
        return next(err);
    }

    const product = await Product.findByPk(id);
    if (!product) {
        const err = new Error('Product not found');
        err.status = 404;
        return next(err);
    }

    if (name && name !== product.name) {
        const existingProduct = await Product.findOne({ where: { name } });
        if (existingProduct) {
            const err = new Error('Product name already exists');
            err.status = 400;
            return next(err);
        }
        product.name = name;
    }

    if (categoryId && categoryId !== product.categoryId) {
        const category = await Category.findByPk(categoryId);
        if (!category) {
            const err = new Error('Category not found');
            err.status = 404;
            return next(err);
        }
        product.categoryId = categoryId;
    }

    if (description !== undefined) product.description = description;
    if (internalName !== undefined) product.internalName = internalName || null;
    if (displayName !== undefined) product.displayName = displayName || null;
    if (price !== undefined) product.price = price;
    if (status !== undefined || remainingQty !== undefined) {
        const availability = availabilityValues(
            status !== undefined ? status : product.status,
            remainingQty !== undefined ? remainingQty : product.remainingQty
        );
        product.status = availability.status;
        product.remainingQty = availability.remainingQty;
        product.availabilityDate = availability.availabilityDate;
    }
    if (req.file) product.imageUrl = publicImagePath(req.file.filename);

    await product.save();

    res.status(200).json({
        success: true,
        message: 'Product updated successfully',
        product: product
    });
};

// HTTP handler: changes and saves update product availability. It reads req data, uses models/services, and sends JSON with res.
const updateProductAvailability = async (req, res, next) => {
    const product = await Product.findByPk(req.params.id);
    if (!product) return next(Object.assign(new Error('Product not found'), { status: 404 }));
    if (!['In Stock', 'Out of Stock', 'Disabled'].includes(req.body?.status)) {
        return next(Object.assign(new Error('Invalid availability status'), { status: 400 }));
    }
    const availability = availabilityValues(req.body.status, req.body.remainingQty);
    await product.update(availability);
    res.json({ success: true, message: 'Menu availability updated', product });
};

// HTTP handler: removes, closes, or resets delete product. It reads req data, uses models/services, and sends JSON with res.
const deleteProduct = async (req, res) => {
    const archived = await sequelize.transaction(async transaction => {
        const product = await Product.findByPk(req.params.id, { transaction, lock: transaction.LOCK.UPDATE });
        if (!product) throw Object.assign(new Error('Product not found'), { status: 404 });
        // Deleting a sold product would blank it on past orders, so hide it instead.
        if (await OrderItem.count({ where: { productId: product.id }, transaction })) {
            await product.update(availabilityValues('Disabled'), { transaction });
            return true;
        }
        await product.destroy({ transaction });
        return false;
    });

    res.status(200).json({
        success: true,
        archived,
        message: archived
            ? 'This product has past orders, so it was hidden from the menu instead of deleted'
            : 'Product deleted successfully'
    });
};

module.exports = { createProduct, bulkCreateProducts, getAllProducts, getPublicProducts, updateProduct, updateProductAvailability, deleteProduct };
