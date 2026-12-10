// Copies the single HTML release and writes its SHA-256 in the format used by sha256sum -c.
const fs = require('fs');
const crypto = require('crypto');
fs.mkdirSync('release', { recursive: true });
const name = 'EraserPanda.html';
const html = fs.readFileSync('dist/index.html');
const hash = crypto.createHash('sha256').update(html).digest('hex');
fs.writeFileSync(`release/${name}`, html);
fs.writeFileSync(`release/${name}.sha256`, `${hash}  ${name}\n`);
console.log(`release/${name}  ${(html.length / 1e6).toFixed(1)} MB  sha256 ${hash}`);
