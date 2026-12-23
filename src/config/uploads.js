// Uploaded images: one absolute folder, stored in the database as a URL path.
const fs = require('fs');
const path = require('path');

const UPLOADS_DIR = path.resolve(__dirname, '../../uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const publicImagePath = filename => `uploads/${filename}`;

module.exports = { UPLOADS_DIR, publicImagePath };
