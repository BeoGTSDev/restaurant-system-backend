// Controller file: receives request data, applies userController rules, and returns JSON.
// backend/src/controllers/userController.js
const { Op } = require('sequelize');
const { User, Role, ShiftRecord } = require('../models');
const { hasStaffHistory } = require('../services/staffHistoryService');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { assertCanAssignRole, assertCanManageUser, validateUserBody } = require('../services/userManagementPolicy');
const { authorizationWrite } = require('../middleware/authorizationWrite');
const { TYPE, VERSION, TTL_SECONDS } = require('../utils/impersonationSession');
const { authorizeImpersonationIssuance } = require('../services/impersonationIssuanceService');

const targetAccess = { include: [{ association: 'role', include: [{ association: 'Permissions' }] }] };

// HTTP handler: creates or starts generate next staff code. It reads req data, uses models/services, and sends JSON with res.
const generateNextStaffCode = async (transaction) => {
  const users = await User.findAll({
    attributes: ['staffCode'],
    where: { staffCode: { [Op.not]: null } },
    raw: true, transaction
  });
  const highest = users.reduce((max, item) => {
    const numeric = Number.parseInt(String(item.staffCode || '').replace(/\D/g, ''), 10);
    return Number.isFinite(numeric) ? Math.max(max, numeric) : max;
  }, 0);
  return String(highest + 1).padStart(4, '0');
};

// HTTP handler: creates or starts create user. It reads req data, uses models/services, and sends JSON with res.
const createUser = async (req, res, next) => {
  assertCanAssignRole(req.user);
  validateUserBody(req.body, { create: true });
  const { fullName, email, password, pin, roleId } = req.body;
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const transaction = req.authorizationTransaction;
  const staffCode = String(req.body.staffCode || await generateNextStaffCode(transaction)).trim();
  const secret = password || pin;

  const existingUser = await User.findOne({ where: { email: normalizedEmail }, transaction });
  if (existingUser) {
    const err = new Error('Email already exists');
    err.status = 400;
    return next(err);
  }


  if (!roleId) {
    const err = new Error('Role is required');
    err.status = 400;
    return next(err);
  }

  const role = await Role.findByPk(roleId, { transaction });
  if (!role) {
    const err = new Error('Role not found');
    err.status = 404;
    return next(err);
  }

  if (!secret) {
    const err = new Error('PIN is required');
    err.status = 400;
    return next(err);
  }

  if (!/^\d{4}$/.test(String(secret))) {
    const err = new Error('PIN must be exactly 4 digits');
    err.status = 400;
    return next(err);
  }

  const existingStaffCode = await User.findOne({ where: { staffCode }, transaction });
  if (existingStaffCode) {
    const err = new Error('Staff code already exists');
    err.status = 400;
    return next(err);
  }

  const salt = await bcrypt.genSalt(10);
  const hashedPassword = await bcrypt.hash(String(secret), salt);

  const newUser = await User.create({ fullName, email: normalizedEmail, password: hashedPassword, staffCode, roleId: role.id, isActive: true }, { transaction });

  res.status(201).json({
    success: true,
    message: 'Create Staff successfully!',
    user: { id: newUser.id, email: newUser.email, staffCode: newUser.staffCode, roleId: newUser.roleId }
  });
};

// HTTP handler: loads get next staff code data. It reads req data, uses models/services, and sends JSON with res.
const getNextStaffCode = async (req, res) => {
  res.status(200).json({
    success: true,
    data: { staffCode: await generateNextStaffCode() }
  });
};

// HTTP handler: loads get me data. It reads req data, uses models/services, and sends JSON with res.
const getMe = async (req, res, next) => {
  const user = await User.findByPk(req.user.id, {
    attributes: { exclude: ['password', 'totpSecret'] },
    include: [{ model: Role, as: 'role', attributes: ['id', 'name', 'label'] }]
  });
  if (!user) return next(Object.assign(new Error('User not found'), { status: 404 }));
  res.json({ success: true, data: user });
};

// HTTP handler: changes and saves change my pin. It reads req data, uses models/services, and sends JSON with res.
const changeMyPin = async (req, res, next) => {
  const currentPin = String(req.body?.currentPin || '');
  const newPin = String(req.body?.newPin || '');
  if (!/^\d{4}$/.test(currentPin) || !/^\d{4}$/.test(newPin)) {
    return next(Object.assign(new Error('Current and new PIN must be exactly 4 digits'), { status: 400 }));
  }
  const user = await User.findByPk(req.user.id, { transaction: req.authorizationTransaction });
  if (!user || !(await bcrypt.compare(currentPin, user.password))) {
    return next(Object.assign(new Error('Current PIN is incorrect'), { status: 403 }));
  }
  user.password = await bcrypt.hash(newPin, 10);
  await user.save({ fields: ['password'], transaction: req.authorizationTransaction });
  res.json({ success: true, message: 'PIN changed successfully' });
};

// HTTP handler: runs the impersonate user step. It reads req data, uses models/services, and sends JSON with res.
const impersonateUser = async (req, res, next) => {
  let authorization;
  try {
    authorization = await authorizeImpersonationIssuance(req.authContext, req.params.id);
  } catch (error) { return next(error); }
  const { user, originalActorId, roleId } = authorization;
  let token;
  try {
    token = jwt.sign({
      id: user.id,
      roleId,
      role: user.role,
      permissions: user.permissions,
      impersonatedBy: originalActorId,
      type: TYPE,
      impersonationTokenVersion: VERSION
    }, process.env.JWT_SECRET, { expiresIn: TTL_SECONDS });
  } catch {
    return next(Object.assign(new Error('Authorization transaction unavailable'), { status: 503 }));
  }
  console.info(`Admin ${originalActorId} impersonated user ${user.id}`);
  res.json({
    success: true,
    message: `Logged in as ${user.fullName}`,
    token,
    user,
    impersonatedBy: originalActorId
  });
};

// HTTP handler: loads get all user data. It reads req data, uses models/services, and sends JSON with res.
const getAllUser = async (req, res, next) => {
  const users = await User.findAll({
    attributes: { exclude: ['password'] },
    include: [
      { model: Role, as: 'role', attributes: ['id', 'name', 'label'] },
      {
        model: ShiftRecord,
        as: 'shifts',
        where: { status: 'open' },
        required: false,
        attributes: ['id', 'shiftName', 'position', 'area', 'openedAt', 'status']
      }
    ]
  });

  res.status(200).json({
    success: true,
    message: 'Get all users successfully',
    data: users
  });
};

// HTTP handler: changes and saves update user. It reads req data, uses models/services, and sends JSON with res.
const updateUser = async (req, res, next) => {
  validateUserBody(req.body);
  const { id } = req.params;
  const { fullName, email, password, pin, isActive, staffCode, roleId } = req.body;
  const normalizedEmail = email === undefined ? undefined : String(email).trim().toLowerCase();

  const transaction = req.authorizationTransaction;
  const user = await User.findByPk(id, { ...targetAccess, transaction });
  if (!user) {
    const err = new Error('User not found');
    err.status = 404;
    return next(err);
  }

  assertCanManageUser(req.user, user);
  if (roleId !== undefined && Number(roleId) !== Number(user.roleId)) assertCanAssignRole(req.user);

  if (normalizedEmail && normalizedEmail !== user.email) {
    const exist = await User.findOne({ where: { email: normalizedEmail }, transaction });
    if (exist) {
      const err = new Error('Email already in use');
      err.status = 400;
      return next(err);
    }
  }

  if (staffCode && staffCode !== user.staffCode) {
    const exist = await User.findOne({ where: { staffCode }, transaction });
    if (exist) {
      const err = new Error('Staff code already in use');
      err.status = 400;
      return next(err);
    }
  }

  if (roleId !== undefined) {
    const role = await Role.findByPk(roleId, { transaction });
    if (!role) {
      const err = new Error('Role not found');
      err.status = 404;
      return next(err);
    }
    user.roleId = role.id;
  }

  const secret = password || pin;
  if (secret) {
    if (!/^\d{4}$/.test(String(secret))) {
      const err = new Error('PIN must be exactly 4 digits');
      err.status = 400;
      return next(err);
    }
    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(String(secret), salt);
  }

  if (fullName !== undefined) user.fullName = fullName;
  if (normalizedEmail !== undefined) user.email = normalizedEmail;
  if (staffCode !== undefined) user.staffCode = staffCode;
  if (isActive !== undefined) user.isActive = isActive;

  await user.save({ transaction });

  res.status(200).json({
    success: true,
    message: 'User updated',
    user: { id: user.id, fullName: user.fullName, email: user.email, roleId: user.roleId, isActive: user.isActive }
  });
};

// HTTP handler: changes and saves update user status. It reads req data, uses models/services, and sends JSON with res.
const updateUserStatus = async (req, res, next) => {
  validateUserBody(req.body, { statusOnly: true });
  const { id } = req.params;
  if (typeof req.body?.isActive !== 'boolean') {
    const err = new Error('Active status must be true or false');
    err.status = 400;
    return next(err);
  }

  const transaction = req.authorizationTransaction;
  const user = await User.findByPk(id, { ...targetAccess, transaction });
  if (!user) {
    const err = new Error('User not found');
    err.status = 404;
    return next(err);
  }

  assertCanManageUser(req.user, user);
  user.isActive = req.body.isActive;
  await user.save({ fields: ['isActive'], transaction });

  res.status(200).json({
    success: true,
    message: user.isActive ? 'Staff account activated' : 'Staff account deactivated',
    data: { id: user.id, isActive: Boolean(user.isActive) }
  });
};

// HTTP handler: removes, closes, or resets delete user. It reads req data, uses models/services, and sends JSON with res.
const deleteUser = async (req, res, next) => {
  const { id } = req.params;
  const transaction = req.authorizationTransaction;
  const user = await User.findByPk(id, { ...targetAccess, transaction });
  if (!user) {
    const err = new Error('User not found');
    err.status = 404;
    return next(err);
  }

  assertCanManageUser(req.user, user);
  // Deleting someone who has worked would blank their name on receipts, shifts and logs.
  const archived = await hasStaffHistory(user.id, transaction);
  if (archived) {
    user.isActive = false;
    await user.save({ transaction });
  } else await user.destroy({ transaction });
  res.status(200).json({
    success: true,
    archived,
    message: archived
      ? 'This person has work history, so the account was deactivated instead of deleted'
      : 'User deleted'
  });
};

module.exports = {
  createUser: authorizationWrite('manage_users', createUser),
  updateUser: authorizationWrite('manage_users', updateUser),
  updateUserStatus: authorizationWrite('manage_users', updateUserStatus),
  deleteUser: authorizationWrite('manage_users', deleteUser),
  changeMyPin: authorizationWrite(null, changeMyPin),
  getNextStaffCode, getMe, impersonateUser, getAllUser
};
