/**
 * Tesseract.js 7 accepts language data as `{ code, data }` (so nothing has to be downloaded), but its worker then
 * initialises the engine with the DATA bytes as the language name (`worker-script/index.js`: `l.data` where `l.code`
 * is meant) and fails with "Tesseract couldn't load any languages". Patch that one expression in the bundled worker.
 */
const LANG_NAME = /"string"==typeof (\w)\?\1:\1\.data/g;

export function patchTesseractWorker(code: string): string {
  const hits = code.match(LANG_NAME)?.length ?? 0;
  if (hits !== 1) throw new Error(`tesseract.js worker: expected one language-name expression, found ${hits} (tesseract.js changed?)`);
  return code.replace(LANG_NAME, (_m, v: string) => `"string"==typeof ${v}?${v}:${v}.code`);
}
