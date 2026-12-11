// Route imports (after env & DB are available)
const authRoutes = require('./authRoutes');
const userRoutes = require('./userRoutes');
const categoryRoutes = require('./categoryRoutes');
const productRoutes = require('./productRoutes');
const tableRoutes = require('./tablesRoutes');
const orderRoutes = require('./orderRoutes');
const revenueRoutes = require('./revenueRoutes');
const zoneRoutes = require('./zoneRoutes');
const shiftRoutes = require('./shiftRoutes');
const orderTransferRoutes = require('./orderTransferRoutes');
const roleRoutes = require('./roleRoutes');
const systemRoutes = require('./systemRoutes');
const operationalTransferRoutes = require('./operationalTransferRoutes');
const inventoryRoutes = require('./inventoryRoutes');
const voucherRoutes = require('./voucherRoutes');
const receiptRoutes = require('./receiptRoutes');
const paymentRoutes = require('./paymentRoutes');
const kitchenRoutes = require('./kitchenRoutes');


module.exports = function registerRoutes(app) {
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/products', productRoutes);
app.use('/api/tables', tableRoutes);
app.use('/api/zones', zoneRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/orders', orderTransferRoutes);
// expose transfer overview under a dedicated path
app.use('/api/order-transfers', orderTransferRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/revenue', revenueRoutes);
app.use('/api/shifts', shiftRoutes);
app.use('/api/system', systemRoutes);
app.use('/api/operational-transfers', operationalTransferRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/vouchers', voucherRoutes);
app.use('/api/receipts', receiptRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/kitchen', kitchenRoutes);

};
