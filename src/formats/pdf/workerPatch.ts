/**
 * pdf.js decodes CCITT G4 / JBIG2 (black-and-white scans) and JPEG 2000 with separate modules that it normally
 * loads from a URL at run time. A page opened via file:// with `connect-src 'none'` cannot load anything, so those
 * images came out blank — in the preview, and (worse) as input for pixel erasure. The JavaScript versions of both
 * decoders are inlined in the app and handed to the worker as blob: URLs (allowed by the CSP's `script-src blob:`;
 * still no network, and no WebAssembly needed).
 */
const FALLBACK_IMPORT = /`\$\{WasmImage\.#\w+\}\$\{this\._noWasmFilename\}`/g;

/** The worker source with its decoder loader pointed at our inlined decoders. Throws if pdf.js changed shape. */
export function workerSource(code: string, decoders: Record<string, string>): string {
  const hits = code.match(FALLBACK_IMPORT)?.length ?? 0;
  if (hits !== 1) throw new Error(`pdf.js worker: expected one decoder loader, found ${hits} (pdfjs-dist changed?)`);
  return `globalThis.__epDecoders = ${JSON.stringify(decoders)};\n${code.replace(FALLBACK_IMPORT, 'globalThis.__epDecoders[this._noWasmFilename]')}`;
}
