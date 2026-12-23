jest.mock('../src/models', () => ({
    Table: { findByPk: jest.fn(), findAll: jest.fn(), update: jest.fn() },
    Order: { findAll: jest.fn(), update: jest.fn(), count: jest.fn(async () => 0) }, Receipt: { count: jest.fn(async () => 0) }, OrderItem: { count: jest.fn() },
    PaymentTransaction: { count: jest.fn(), update: jest.fn() }, ShiftRecord: { findOne: jest.fn(), update: jest.fn() },
    BusinessDay: { findOne: jest.fn(), update: jest.fn() }, Product: { update: jest.fn() },
    OperationalTransfer: { create: jest.fn() }, Zone: {}, User: {},
    sequelize: { transaction: jest.fn(), literal: value => value }
}));
jest.mock('../src/middleware/idempotency', () => (_req, _res, next) => next());
jest.mock('../src/middleware/authMiddleware', () => ({
    authorize: jest.requireActual('../src/middleware/authMiddleware').authorize,
    verifyToken: (req, res, next) => {
        if (!req.header('Authorization')) return res.status(401).json({ message: 'Synthetic authentication required' });
        req.user = { id: 1, role: 'Synthetic', permissions: req.header('x-no-permissions') ? [] : ['manage_roles','manage_tables','create_order','update_order'] };
        const claims = req.header('x-impersonated') ? { id: 1, impersonatedBy: 99, impersonationTokenVersion: 1 } : { id: 1 };
        require('../src/utils/authContextBinding').bindAuthContext(req, require('../src/utils/authContext')(claims, 1));
        next();
    }
}));
const express = require('express'), request = require('supertest');
const { Op } = require('sequelize');
const models = require('../src/models');
let state, app;
const previousEnv = { node: process.env.NODE_ENV, reset: process.env.ENABLE_TEST_RESET };

// Real routes/controllers/billing boundary; staged ORM/transaction/auth doubles.
// No PostgreSQL, financial settlement or cross-process concurrency proof.
beforeEach(() => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'development'; process.env.ENABLE_TEST_RESET = 'true';
    state = { tables: new Map([[7, { id: 7, name: 'Synthetic', status: 'Ready', qrCode: 'synthetic-qr', qrSessionVersion: 1 }]]),
        orders: [], payments: [], cancelledContents: 0, writes: [], events: [], commitError: null };
    const row = data => {
        const result = { ...data };
        result.save = jest.fn(async options => {
            const copy = Object.fromEntries(Object.entries(result).filter(([,v]) => typeof v !== 'function'));
            // Ordinary metadata PUT is outside this billing transaction boundary.
            if (!options) { state.tables.set(result.id, copy); return result; }
            expect(options.transaction).toBe(state.tx);
            state.tx.staged.push(() => { state.tables.set(result.id, copy); state.writes.push('table'); });
        });
        result.update = jest.fn(async (values, options) => { Object.assign(result, values); return result.save(options); });
        result.destroy = jest.fn(async options => {
            expect(options.transaction).toBe(state.tx);
            state.tx.staged.push(() => { state.tables.delete(result.id); state.writes.push('delete'); });
        });
        return result;
    };
    models.sequelize.transaction.mockImplementation(async work => {
        state.tx = { LOCK: { UPDATE: 'UPDATE' }, staged: [], rollback: jest.fn(async () => state.events.push('rollback')),
            commit: jest.fn(async () => { if (state.commitError) throw state.commitError; state.tx.staged.forEach(fn => fn()); state.events.push('commit'); }) };
        if (!work) return state.tx;
        try { const result = await work(state.tx); await state.tx.commit(); return result; }
        catch(error) { await state.tx.rollback(); throw error; }
    });
    models.Table.findByPk.mockImplementation(async (id, options) => {
        if (options) expect(options).toMatchObject({ transaction: state.tx, lock: 'UPDATE' });
        const data=state.tables.get(Number(id)); return data ? row(data) : null;
    });
    models.Table.findAll.mockImplementation(async options => {
        expect(options).toMatchObject({ transaction: state.tx, lock: 'UPDATE', order: [['id','ASC']] });
        return [...state.tables.values()].filter(table => !options.where?.id || options.where.id.includes(table.id)).map(row);
    });
    models.Order.findAll.mockImplementation(async options => {
        expect(options).toMatchObject({ transaction: state.tx, lock: 'UPDATE' });
        return state.orders.filter(order => !options.where.tableId || options.where.tableId.includes(order.tableId));
    });
    models.OrderItem.count.mockImplementation(async options => { expect(options.transaction).toBe(state.tx); return state.cancelledContents; });
    models.PaymentTransaction.count.mockImplementation(async options => {
        expect(options.transaction).toBe(state.tx);
        return state.payments.filter(payment => (!options.where.status || payment.status === options.where.status) && (!options.where.tableId || [].concat(options.where.tableId).includes(payment.tableId))).length;
    });
    models.PaymentTransaction.update.mockImplementation(async (values, options) => {
        expect(options.transaction).toBe(state.tx);
        expect(options.where.status).toBe('Pending');
        const cutoff = options.where.expiresAt[Op.lt];
        const due = state.payments.filter(payment => payment.status === 'Pending' && payment.expiresAt < cutoff);
        due.forEach(payment => Object.assign(payment, values));
        return [due.length];
    });
    for (const [model, name] of [[models.ShiftRecord,'shift'],[models.BusinessDay,'day'],[models.Table,'tables'],[models.Product,'product'],[models.Order,'order']]) {
        model.update.mockImplementation(async (_values, options) => {
            expect(options.transaction).toBe(state.tx);
            state.tx.staged.push(() => state.writes.push(name)); return [1];
        });
    }
    models.BusinessDay.findOne.mockResolvedValue({ id: 1 }); models.ShiftRecord.findOne.mockResolvedValue({ id: 1 });
    models.OperationalTransfer.create.mockImplementation(async (_values, options) => {
        expect(options.transaction).toBe(state.tx); state.tx.staged.push(() => state.writes.push('transfer')); return { id: 1 };
    });
    app=express(); app.use(express.json());
    app.use((req,_res,next)=>{req.io={emit:jest.fn(()=>state.events.push('socket'))};next();});
    app.use('/api/tables',require('../src/routes/tablesRoutes'));
    app.use('/api/system',require('../src/routes/systemRoutes'));
    app.use((error,_req,res,_next)=>res.status(error.status||500).json({message:error.message}));
});
afterEach(()=>{
    if(previousEnv.node===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousEnv.node;
    if(previousEnv.reset===undefined)delete process.env.ENABLE_TEST_RESET;else process.env.ENABLE_TEST_RESET=previousEnv.reset;
});
const send=(method,path,data={})=>request(app)[method](path).set('Authorization','Bearer synthetic').send(data);
function unchanged(){expect(state.writes).toEqual([]);expect(state.events).not.toContain('socket');expect(state.events).not.toContain('commit');expect(models.Order.update).not.toHaveBeenCalled();}
const reset='/api/system/test-reset';
test('unauthenticated maintenance cannot execute',async()=>{expect((await request(app).post(reset)).status).toBe(401);unchanged();});
test('missing maintenance permission cannot execute',async()=>{expect((await send('post',reset).set('x-no-permissions','1')).status).toBe(403);unchanged();});
test('impersonation cannot invoke maintenance',async()=>{expect((await send('post',reset).set('x-impersonated','1')).status).toBe(403);unchanged();});
test.each(['Pending','Order','Unknown'])('maintenance refuses unresolved %s orders without bulk cancellation',async status=>{
    state.orders=[{id:10,tableId:7,status}];expect((await send('post',reset,{maintenance:true,isApproved:true,approvedBy:99,supervisorApproved:true})).status).toBe(409);unchanged();
});
test('maintenance refuses unresolved payment requests even with Paid orders',async()=>{
    state.orders=[{id:10,tableId:7,status:'Paid'}];state.payments=[{tableId:7,status:'Pending'}];expect((await send('post',reset)).status).toBe(409);unchanged();
});
test('maintenance refuses inconsistent cancelled parents with live items',async()=>{
    state.orders=[{id:10,tableId:7,status:'Cancelled'}];state.cancelledContents=1;expect((await send('post',reset)).status).toBe(409);unchanged();
});
test('resolved maintenance preserves non-cancellation reset and reports zero cancelled orders',async()=>{
    state.orders=[{id:10,tableId:7,status:'Paid'}];const r=await send('post',reset);
    expect(r.status).toBe(200);expect(r.body.data.cancelledOrders).toBe(0);expect(models.Order.update).not.toHaveBeenCalled();
    expect(state.writes).toEqual(['shift','day','tables','product']);expect(state.events[0]).toBe('commit');
});
test('maintenance commit failure emits no success Socket events',async()=>{
    state.commitError=new Error('Synthetic commit failure');expect((await send('post',reset)).status).toBe(500);unchanged();
});
test.each(['clean','open'])('table %s cannot clear active BillCheck orders',async action=>{
    state.tables.get(7).status='BillCheck';state.orders=[{id:10,tableId:7,status:'Order'}];
    expect((await send('put','/api/tables/7/'+action)).status).toBe(409);expect(state.tables.get(7).status).toBe('BillCheck');unchanged();
});
test('reopen cannot launder an unresolved bill through a Ready table',async()=>{
    state.orders=[{id:10,tableId:7,status:'Pending'}];expect((await send('put','/api/tables/7/open')).status).toBe(409);unchanged();
});
test('clean rejects pending payment even after all parent orders are Paid',async()=>{
    state.tables.get(7).status='CustomerPaid';state.orders=[{id:10,tableId:7,status:'Paid'}];state.payments=[{tableId:7,status:'Pending'}];
    expect((await send('put','/api/tables/7/clean')).status).toBe(409);unchanged();
});
test('a payment request past its expiry is recorded as Expired and stops holding the table',async()=>{
    state.payments=[{tableId:7,status:'Pending',expiresAt:new Date(0)}];expect((await send('put','/api/tables/7/clean')).status).toBe(200);
    expect(state.payments[0]).toMatchObject({status:'Expired',failureReason:'Payment request expired'});
});
test('cleaning closes an open order that holds only cancelled items',async()=>{
    state.orders=[{id:10,tableId:7,status:'Pending'}];
    models.OrderItem.count.mockImplementation(async options=>options.where.status?0:2);
    models.Order.update.mockImplementation(async(values,options)=>{Object.assign(state.orders.find(order=>order.id===options.where.id),values);return [1];});
    expect((await send('put','/api/tables/7/clean')).status).toBe(200);expect(state.orders[0]).toMatchObject({status:'Cancelled',totalPrice:0});
});
test('cleaning never closes an open order that still has a live item',async()=>{
    state.orders=[{id:10,tableId:7,status:'Pending'}];models.OrderItem.count.mockResolvedValue(1);
    expect((await send('put','/api/tables/7/clean')).status).toBe(409);unchanged();
});
test('clean rejects inconsistent Cancelled order contents',async()=>{
    state.orders=[{id:10,tableId:7,status:'Cancelled'}];state.cancelledContents=1;expect((await send('put','/api/tables/7/clean')).status).toBe(409);unchanged();
});
test('Paid bill without pending payment can be cleaned and reopened under existing terminal-state contract',async()=>{
    state.tables.get(7).status='CustomerPaid';state.orders=[{id:10,tableId:7,status:'Paid'}];
    expect((await send('put','/api/tables/7/clean')).status).toBe(200);expect(state.tables.get(7).status).toBe('Ready');
    expect((await send('put','/api/tables/7/open',{guestCount:2})).status).toBe(200);expect(state.tables.get(7)).toMatchObject({status:'Escort',qrSessionVersion:3,guestCount:'2'});
});
test('empty cancelled transfer bookkeeping order does not prevent legitimate cleanup',async()=>{
    state.orders=[{id:10,tableId:7,status:'Cancelled'}];expect((await send('put','/api/tables/7/clean')).status).toBe(200);
});
test('table cleaning commit failure preserves all table fields and emits no success',async()=>{
    state.tables.get(7).status='CustomerPaid';state.commitError=new Error('Synthetic commit failure');expect((await send('put','/api/tables/7/clean')).status).toBe(500);
    expect(state.tables.get(7).status).toBe('CustomerPaid');unchanged();
});
test('missing table still returns 404',async()=>{expect((await send('put','/api/tables/99/clean')).status).toBe(404);unchanged();});
test('deleting a table cannot erase active BillCheck billing state',async()=>{
    state.tables.get(7).status='BillCheck';state.orders=[{id:10,tableId:7,status:'Order'}];
    expect((await send('delete','/api/tables/7')).status).toBe(409);expect(state.tables.has(7)).toBe(true);unchanged();
});
test('empty table deletion retains its legitimate success contract',async()=>{
    const r=await send('delete','/api/tables/7');expect(r.status).toBe(200);
    expect(r.body).toEqual({success:true,message:'Table deleted successfully'});expect(state.tables.has(7)).toBe(false);
});
test('a table with past orders, receipts or payments is not deleted',async()=>{
    for (const [model] of [['Order'],['Receipt']]) {
        models[model].count.mockResolvedValueOnce(1);
        expect((await send('delete','/api/tables/7')).status).toBe(409);
    }
    state.payments=[{tableId:7,status:'Paid'}];
    expect((await send('delete','/api/tables/7')).status).toBe(409);
    expect(state.tables.has(7)).toBe(true);
});
test('table edit payload cannot set status or clear an active bill',async()=>{
    state.tables.get(7).status='BillCheck';expect((await send('put','/api/tables/7',{status:'Ready'})).status).toBe(200);expect(state.tables.get(7).status).toBe('BillCheck');
});
test('whole-table transfer cannot clear BillCheck with unresolved source orders',async()=>{
    state.tables.get(7).status='BillCheck';state.tables.set(8,{id:8,status:'Ready'});state.orders=[{id:10,tableId:7,status:'Order'}];
    expect((await send('put','/api/tables/7/transfer',{targetTableId:8})).status).toBe(409);unchanged();
});
test('whole-table transfer refuses a dirty Ready target with unresolved orders',async()=>{
    state.tables.get(7).status='Order';state.tables.set(8,{id:8,status:'Ready'});state.orders=[{id:10,tableId:8,status:'Pending'}];
    expect((await send('put','/api/tables/7/transfer',{targetTableId:8})).status).toBe(409);unchanged();
});
test('legitimate active table transfer remains available without a bill lock or pending payment',async()=>{
    state.tables.get(7).status='Order';state.tables.set(8,{id:8,name:'Target',status:'Ready',qrSessionVersion:0});state.orders=[{id:10,tableId:7,status:'Order'}];
    const r=await send('put','/api/tables/7/transfer',{targetTableId:8});expect(r.status).toBe(200);expect(state.tables.get(8).status).toBe('Order');expect(state.tables.get(7).status).toBe('Ready');
    expect(models.Order.update).toHaveBeenCalledTimes(1);expect(state.events).toContain('commit');
});
