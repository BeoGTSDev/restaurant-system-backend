// Maintenance endpoint is unavailable unless explicitly enabled in development.
module.exports = (req, res, next) => {
    if (process.env.NODE_ENV !== 'development' || process.env.ENABLE_TEST_RESET !== 'true') {
        return res.status(404).json({ success: false, message: 'Not found' });
    }
    next();
};
