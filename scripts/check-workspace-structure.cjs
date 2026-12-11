// Workspace architecture checks. Built-in Node modules only; no environment or DB loading.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const repos = ['restaurant-system-backend', 'restaurant-system-fe-pos', 'restaurant-system-fe-csweb', 'restaurant-system-fe-backoffice'];
const violations = [];
let count = 0;
function files(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? files(full) : /\.(?:js|jsx|cjs|mjs|ts|tsx)$/.test(entry.name) ? [full] : [];
    });
}
function resolveLocal(from, name) {
    const base = path.resolve(path.dirname(from), name);
    return ['', '.js', '.jsx', '.ts', '.tsx', '.cjs', '.mjs', '/index.js', '/index.ts', '/index.tsx'].map(ext => base + ext).find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}
for (const repo of repos) {
    const directory = path.join(root, repo);
    assert(fs.existsSync(directory), `Missing workspace repository: ${repo}`);
    const sourceRoots = repo.endsWith('backend') ? ['src'] : repo.endsWith('pos') ? ['src', 'electron'] : ['app', 'features', 'components', 'config'];
    for (const file of sourceRoots.flatMap(name => files(path.join(directory, name)))) {
        count++;
        const source = fs.readFileSync(file, 'utf8');
        const relative = path.relative(directory, file).replaceAll('\\', '/');
        const imports = [...source.matchAll(/(?:\bfrom\s*|\brequire\(\s*|\bimport\s*)['"]([^'"]+)['"]/g)].map(match => match[1]);
        for (const name of imports) {
            if (!name.startsWith('.')) continue;
            const resolved = resolveLocal(file, name);
            if (!resolved) { violations.push(`${repo}/${relative}: unresolved import ${name}`); continue; }
            const target = path.relative(directory, resolved).replaceAll('\\', '/');
            if (repo.endsWith('backend') && relative.startsWith('src/services/') && /^src\/(routes|controllers)\//.test(target)) violations.push(`${relative}: service depends on HTTP layer ${name}`);
            if (repo.endsWith('backend') && relative.startsWith('src/models/') && /^src\/(routes|controllers|services)\//.test(target)) violations.push(`${relative}: model depends on application layer ${name}`);
            if (relative.startsWith('features/') && target.startsWith('app/')) violations.push(`${relative}: feature depends on Next route module ${name}`);
            if (relative.startsWith('components/theme/') && target.startsWith('features/')) violations.push(`${relative}: shared theme depends on feature ${name}`);
            if (repo.endsWith('pos') && /^src\/(pages|components|features|layouts)\//.test(relative) && /axiosClient$/.test(name)) violations.push(`${relative}: UI bypasses domain API client`);
        }
        if (repo.endsWith('backend') && relative.startsWith('src/services/') && /\b(?:req|res)\s*\./.test(source)) violations.push(`${relative}: service contains Express request/response access`);
        if (repo.endsWith('backend') && relative.startsWith('src/routes/') && imports.some(name => /models/.test(name))) violations.push(`${relative}: route imports persistence`);
        if (repo.endsWith('pos') && relative.startsWith('src/api/') && /^offline(?:Sync|Policy|Mutations)\.js$/.test(path.basename(relative))) violations.push(`${relative}: offline domain belongs in services/offline`);
        if (relative.startsWith('features/') && /\bfetch\(/.test(source) && !relative.endsWith('/api.ts')) violations.push(`${relative}: feature bypasses API transport module`);
    }
}
assert.equal(violations.length, 0, violations.join('\n'));
console.log(`PASS: ${count} source files; local imports and architecture boundaries across ${repos.length} applications.`);
