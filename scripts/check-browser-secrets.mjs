import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const secrets = new Map();
const privateName = /(secret|password|passwd|private.?key|service.?role|api.?key|auth.?token|access.?key|proxy.?key)/i;
const publicKey = /SUPABASE_(ANON|PUBLISHABLE)_KEY$/i;
function collect(key, value) {
    if (!privateName.test(key) || publicKey.test(key) || typeof value !== 'string') return;
    try { const parsed = JSON.parse(value); if (Array.isArray(parsed)) { parsed.forEach(v => collect(key, v)); return; } } catch {}
    if (value.length < 16 || /^(your[-_ ]|example|test[-_ ]|fixture|placeholder|changeme)/i.test(value)) return;
    secrets.set(value, key);
}
for (const dir of ['', 'server', 'home-worker', 'arcod-player', 'arcod-player/server', 'sync-server']) {
    const base = path.join(root, dir);
    if (!fs.existsSync(base)) continue;
    for (const name of fs.readdirSync(base)) {
        if ((!name.startsWith('.env') && name !== 'env.txt') || name.endsWith('.example')) continue;
        const file = path.join(base, name);
        if (!fs.statSync(file).isFile()) continue;
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
            if (!match) continue;
            let value = match[2].trim();
            if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
            collect(match[1], value);
        }
    }
}
function collectConfig(value) {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
        collect(key, item);
        collectConfig(item);
    }
}
for (const name of ['ecosystem.config.json', 'server/ecosystem.config.json']) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) collectConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
}
for (const [key, value] of Object.entries(process.env)) collect(key, value);
const violations = [];
let checked = 0;
function scan(directory) {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) { violations.push(`${file}: symlink in public artifact`); continue; }
        if (entry.isDirectory()) {
            if (entry.name.startsWith('.')) violations.push(`${file}: hidden directory in public artifact`);
            scan(file); continue;
        }
        if (/^(\.env(?:\.|$)|env\.txt$|ecosystem\.config\.)|\.(pem|key|sqlite|db|log)(?:[.-]|$)/i.test(entry.name)) {
            violations.push(`${file}: private file type in public artifact`);
        }
        if (!/\.(js|mjs|json|map|html|css|txt)$/i.test(file)) continue;
        const content = fs.readFileSync(file, 'utf8'); checked++;
        for (const [value, key] of secrets) {
            if (content.includes(value)) violations.push(`${file}: contains private ${key} value`);
        }
        if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(content)) violations.push(`${file}: private key`);
    }
}
for (const directory of ['public', '.next/static', 'arcod-player/public', 'arcod-player/dist']) scan(path.join(root, directory));
if (violations.length) {
    console.error(violations.map(x => x.replace(root + '/', '')).join('\n'));
    process.exitCode = 1;
} else console.log(`Public artifact scan passed: ${checked} files, ${secrets.size} configured private values checked (values never printed).`);
