import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vitest/config';
import { viteSingleFile } from 'vite-plugin-singlefile';

import pkg from './package.json' with { type: 'json' };

/**
 * Two editions from one source:
 *   standard  (vite build)             → dist/index.html       — no OCR, CSP unchanged
 *   OCR       (vite build --mode ocr)  → dist-ocr/index.html   — Tesseract.js inlined; the CSP additionally allows
 *                                                                 WebAssembly ('wasm-unsafe-eval'); connect-src stays 'none'
 */
function ocrEditionHtml(): Plugin {
  return {
    name: 'eraser-panda-ocr-edition',
    transformIndexHtml(html) {
      const out = html.replace("script-src 'unsafe-inline' blob:;", "script-src 'unsafe-inline' blob: 'wasm-unsafe-eval';").replace('<title>Eraser Panda</title>', '<title>Eraser Panda OCR</title>');
      if (out === html) throw new Error('OCR edition: CSP or title not found in index.html');
      return out;
    },
  };
}

export default defineConfig(({ mode }) => {
  const ocr = mode === 'ocr';
  return {
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
    },
    resolve: {
      alias: { '@ocr-impl': fileURLToPath(new URL(ocr ? './src/ocr/impl.ts' : './src/ocr/none.ts', import.meta.url)) },
    },
    plugins: [...(ocr ? [ocrEditionHtml()] : []), viteSingleFile({ removeViteModuleLoader: true })],
    oxc: {
      jsx: { runtime: 'automatic', importSource: 'preact' },
    },
    build: {
      target: 'es2022',
      outDir: ocr ? 'dist-ocr' : 'dist',
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      chunkSizeWarningLimit: 20_000,
      reportCompressedSize: false,
    },
    test: {
      environment: 'jsdom',
      include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
      testTimeout: 30_000,
    },
  };
});
