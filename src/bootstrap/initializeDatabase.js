// Legacy database initialization. Called only by the executable server entry point.
// This preserves existing startup behavior; importing the HTTP app never runs it.
const { DataTypes } = require('sequelize');
const { sequelize, Role, Table } = require('../models');
const permCache = require('../utils/permCache');
const { generateTableQrCode } = require('../utils/tableQr');

module.exports = async function initializeDatabase() {
        await sequelize.authenticate();
        console.log('Database connected successfully!');

        const queryInterface = sequelize.getQueryInterface();
        const userTable = await queryInterface.describeTable('Users').catch(() => null);
        if (userTable && !userTable.staffCode) {
            await queryInterface.addColumn('Users', 'staffCode', {
                type: DataTypes.STRING,
                allowNull: true
            });
            console.log('Added staffCode column to Users table');
        }
        if (userTable && !userTable.roleId) {
            await queryInterface.addColumn('Users', 'roleId', {
                type: DataTypes.INTEGER,
                allowNull: true
            });
            console.log('Added roleId column to Users table');
        }
        if (userTable && !userTable.totpSecret) {
            await queryInterface.addColumn('Users', 'totpSecret', {
                type: DataTypes.STRING,
                allowNull: true
            });
            console.log('Added totpSecret column to Users table');
        }

        // Add product name variants if missing
        const productTable = await queryInterface.describeTable('Products').catch(() => null);
        if (productTable && !productTable.internalName) {
            await queryInterface.addColumn('Products', 'internalName', {
                type: DataTypes.STRING,
                allowNull: true
            });
            console.log('Added internalName column to Products table');
        }
        if (productTable && !productTable.displayName) {
            await queryInterface.addColumn('Products', 'displayName', {
                type: DataTypes.STRING,
                allowNull: true
            });
            console.log('Added displayName column to Products table');
        }

        const tablesTable = await queryInterface.describeTable('Tables').catch(() => null);
        if (tablesTable) {
            const qrColumns = {
                qrCode: { type: DataTypes.STRING(64), allowNull: true, unique: true },
                qrSessionActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
                qrSessionVersion: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
                qrSessionOpenedAt: { type: DataTypes.DATE, allowNull: true }
            };
            for (const [columnName, definition] of Object.entries(qrColumns)) {
                if (!tablesTable[columnName]) await queryInterface.addColumn('Tables', columnName, definition);
            }
        }
        if (productTable && !productTable.availabilityDate) {
            await queryInterface.addColumn('Products', 'availabilityDate', {
                type: DataTypes.DATEONLY,
                allowNull: true
            });
            console.log('Added availabilityDate column to Products table');
        }

        // Upgrade existing BusinessDay tables created by earlier POS versions.
        // sequelize.sync() creates new tables but does not alter existing ones.
        const businessDayTable = await queryInterface.describeTable('business_days').catch(() => null);
        if (businessDayTable) {
            const businessDayColumns = {
                openingCash: {
                    type: DataTypes.DECIMAL(14, 2),
                    allowNull: false,
                    defaultValue: 0
                },
                openingDenominations: {
                    type: DataTypes.JSON,
                    allowNull: true
                },
                closingCash: {
                    type: DataTypes.DECIMAL(14, 2),
                    allowNull: true
                },
                closingDenominations: {
                    type: DataTypes.JSON,
                    allowNull: true
                },
                cashSales: {
                    type: DataTypes.DECIMAL(14, 2),
                    allowNull: false,
                    defaultValue: 0
                },
                expectedCash: {
                    type: DataTypes.DECIMAL(14, 2),
                    allowNull: true
                },
                difference: {
                    type: DataTypes.DECIMAL(14, 2),
                    allowNull: true
                },
                foodVatActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
                foodVatRate: { type: DataTypes.DECIMAL(5, 2), allowNull: false, defaultValue: 8 },
                alcoholVatActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
                alcoholVatRate: { type: DataTypes.DECIMAL(5, 2), allowNull: false, defaultValue: 10 },
                serviceChargeActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
                serviceChargeRate: { type: DataTypes.DECIMAL(5, 2), allowNull: false, defaultValue: 0 },
                serviceChargeName: { type: DataTypes.STRING, allowNull: true }
            };

            for (const [columnName, definition] of Object.entries(businessDayColumns)) {
                if (!businessDayTable[columnName]) {
                    await queryInterface.addColumn('business_days', columnName, definition);
                    console.log(`Added ${columnName} column to business_days table`);
                }
            }
        }

        const linkedTables = [
            ['shift_records', {
                businessDayId: { type: DataTypes.INTEGER, allowNull: true },
                shiftName: { type: DataTypes.STRING, allowNull: true },
                position: { type: DataTypes.STRING, allowNull: true },
                area: { type: DataTypes.STRING, allowNull: true }
            }],
            ['Orders', {
                businessDayId: { type: DataTypes.INTEGER, allowNull: true },
                dayOrderNumber: { type: DataTypes.INTEGER, allowNull: true },
                shiftId: { type: DataTypes.INTEGER, allowNull: true },
                createdBy: { type: DataTypes.INTEGER, allowNull: true },
                paidBy: { type: DataTypes.INTEGER, allowNull: true }
            }],
            ['order_transfers', {
                businessDayId: { type: DataTypes.INTEGER, allowNull: true },
                shiftId: { type: DataTypes.INTEGER, allowNull: true }
            }],
            ['OrderItems', {
                cancelledBy: { type: DataTypes.INTEGER, allowNull: true },
                cancellationApprovedBy: { type: DataTypes.INTEGER, allowNull: true },
                cancellationReason: { type: DataTypes.STRING, allowNull: true },
                cancelledAt: { type: DataTypes.DATE, allowNull: true }
            }],
            ['Tables', {
                assignedStaffId: { type: DataTypes.INTEGER, allowNull: true },
                allergyNote: { type: DataTypes.STRING, allowNull: true },
                guestLanguage: { type: DataTypes.STRING(8), allowNull: true },
                guestAllergies: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
                billVoucherCode: { type: DataTypes.STRING(16), allowNull: true },
                billDiscountPercent: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
                billDiscountReason: { type: DataTypes.STRING, allowNull: true },
                billDiscountApprovedBy: { type: DataTypes.INTEGER, allowNull: true }
            }],
            ['receipts', {
                billDiscountPercent: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
                billDiscountAmount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
                billDiscountReason: { type: DataTypes.STRING, allowNull: true }
                ,foodVatAmount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 }
                ,alcoholVatAmount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 }
                ,serviceChargeAmount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 }
                ,serviceChargeName: { type: DataTypes.STRING, allowNull: true }
            }],
            ['receipt_items', {
                categoryName: { type: DataTypes.STRING, allowNull: true }
            }],
            ['payment_transactions', {
                createdBy: { type: DataTypes.INTEGER, allowNull: true }
            }],
            ['kitchen_events', {
                businessDayId: { type: DataTypes.INTEGER, allowNull: true }
            }]
        ];
        for (const [tableName, columns] of linkedTables) {
            const existingColumns = await queryInterface.describeTable(tableName).catch(() => null);
            if (!existingColumns) continue;
            for (const [columnName, definition] of Object.entries(columns)) {
                if (!existingColumns[columnName]) {
                    await queryInterface.addColumn(tableName, columnName, definition);
                    console.log(`Added ${columnName} column to ${tableName} table`);
                }
            }
        }
        await sequelize.query(`
            WITH ranked AS (
                SELECT id, ROW_NUMBER() OVER (
                    PARTITION BY "businessDayId" ORDER BY "createdAt", id
                ) AS sequence
                FROM "Orders"
                WHERE "businessDayId" IS NOT NULL
            )
            UPDATE "Orders" AS target
            SET "dayOrderNumber" = ranked.sequence
            FROM ranked
            WHERE target.id = ranked.id AND target."dayOrderNumber" IS NULL
        `).catch(() => {});
        await sequelize.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS "orders_business_day_sequence"
            ON "Orders" ("businessDayId", "dayOrderNumber")
            WHERE "businessDayId" IS NOT NULL AND "dayOrderNumber" IS NOT NULL
        `).catch(() => {});
        const ingredientTable = await queryInterface.describeTable('ingredients').catch(() => null);
        if (ingredientTable && !ingredientTable.category) {
            await queryInterface.addColumn('ingredients', 'category', {
                type: DataTypes.STRING,
                allowNull: false,
                defaultValue: 'Other'
            });
            console.log('Added category column to ingredients table');
        }
        // Earlier versions stored allergy alerts in specialNote. Split them so
        // customer requests and safety alerts can be displayed at the same time.
        await sequelize.query(`
            UPDATE "Tables"
            SET "allergyNote" = "specialNote", "specialNote" = NULL
            WHERE "allergyNote" IS NULL AND "specialNote" LIKE 'ALLERGY:%'
        `).catch(() => {});

        const orderItemTable = await queryInterface.describeTable('OrderItems').catch(() => null);
        if (orderItemTable) {
            const kitchenColumns = {
                courseTiming: { type: DataTypes.ENUM('ALL_NOW', 'SHARE', 'SAME_TIME'), allowNull: false, defaultValue: 'ALL_NOW' },
                orderSource: { type: DataTypes.ENUM('STAFF', 'CUSTOMER'), allowNull: false, defaultValue: 'STAFF' },
                orderedByName: { type: DataTypes.STRING(120), allowNull: true },
                priority: { type: DataTypes.ENUM('NORMAL', 'ASAP', 'REMAKE'), allowNull: false, defaultValue: 'NORMAL' },
                prepMinutes: { type: DataTypes.INTEGER, allowNull: true },
                firedAt: { type: DataTypes.DATE, allowNull: true },
                cookingAt: { type: DataTypes.DATE, allowNull: true },
                pickupAt: { type: DataTypes.DATE, allowNull: true },
                servedAt: { type: DataTypes.DATE, allowNull: true },
                previousStatus: { type: DataTypes.STRING(24), allowNull: true },
                failReason: { type: DataTypes.STRING(120), allowNull: true }
            };
            for (const [columnName, definition] of Object.entries(kitchenColumns)) {
                if (!orderItemTable[columnName]) await queryInterface.addColumn('OrderItems', columnName, definition);
            }
        }

        // Ensure PostgreSQL ENUM includes 'Disabled' before sync
        try {
            await sequelize.query(`ALTER TYPE "enum_Products_status" ADD VALUE IF NOT EXISTS 'Disabled'`);
            await sequelize.query(`ALTER TYPE "enum_OrderItems_status" ADD VALUE IF NOT EXISTS 'Pickup'`);
            await sequelize.query(`ALTER TYPE "enum_shift_records_status" ADD VALUE IF NOT EXISTS 'break'`);
        } catch (_) { /* ENUM value may already exist or type may not exist yet */ }

        await sequelize.sync();
        console.log('Database & Tables synced successfully!');
        const tablesWithoutQr = await Table.findAll({ where: { qrCode: null } });
        for (const table of tablesWithoutQr) {
            table.qrCode = generateTableQrCode();
            await table.save();
        }
        
        // Clear old data
        // await sequelize.sync({ force: true }); 

        // Call initData after models are fully defined
        // Allow skipping init (useful when wiping DB for manual work)
        if (process.env.SKIP_INIT !== 'true') {
            const initData = require('../utils/initData');
            await initData();
        } else {
            console.log('SKIP_INIT=true — skipping initData (no seed will be created)');
        }

        // Prime permission cache: load all roles -> permissions into in-memory cache
        try {
            const roles = await Role.findAll({ include: [{ association: 'Permissions' }] });
            for (const r of roles) {
                const perms = (r.Permissions || []).map(p => p.name);
                permCache.set(r.name, perms, 3600);
            }
            console.log('Permission cache primed');
        } catch (err) {
            console.error('Error priming permission cache:', err);
        }

};
