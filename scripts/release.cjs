// Copies both built editions to release/ and writes each one's SHA-256 next to it (format of `sha256sum -c`).
const fs = require('fs');
const crypto = require('crypto');
fs.mkdirSync('release', { recursive: true });
for (const [from, name] of [
  ['dist/index.html', 'EraserPanda.html'],
  ['dist-ocr/index.html', 'EraserPanda-OCR.html'],
]) {
  fs.copyFileSync(from, `release/${name}`);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(`release/${name}`)).digest('hex');
  fs.writeFileSync(`release/${name}.sha256`, `${hash}  ${name}\n`);
  console.log(`release/${name}  ${(fs.statSync(`release/${name}`).size / 1e6).toFixed(1)} MB  sha256 ${hash}`);
}
