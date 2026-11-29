// Copies the built single-file app to release/ and writes its SHA-256 next to it (format of `sha256sum -c`).
const fs = require('fs');
const crypto = require('crypto');
fs.mkdirSync('release', { recursive: true });
fs.copyFileSync('dist/index.html', 'release/EraserPanda.html');
const hash = crypto.createHash('sha256').update(fs.readFileSync('release/EraserPanda.html')).digest('hex');
fs.writeFileSync('release/EraserPanda.html.sha256', `${hash}  EraserPanda.html\n`);
console.log(`release/EraserPanda.html  sha256 ${hash}`);
