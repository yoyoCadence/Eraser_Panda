/**
 * pdf.js wrapper for on-screen previews and visual comparisons (rendering pages to canvas).
 * Removal happens in our own engine on top of pdf-lib.
 *
 * The worker source is inlined into the single HTML file and started from a blob: URL, because a page opened via
 * file:// cannot load a separate worker file, and the CSP forbids any network access.
 */
import * as pdfjs from 'pdfjs-dist';
import workerCode from 'pdfjs-dist/build/pdf.worker.min.mjs?raw';
import jbig2Fallback from 'pdfjs-dist/wasm/jbig2_nowasm_fallback.js?raw';
import openjpegFallback from 'pdfjs-dist/wasm/openjpeg_nowasm_fallback.js?raw';
import { workerSource } from './workerPatch';

let ready = false;

function setup(): void {
  if (ready) return;
  ready = true;
  const blobUrl = (code: string) => URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  const fallbacks = { 'jbig2_nowasm_fallback.js': blobUrl(jbig2Fallback), 'openjpeg_nowasm_fallback.js': blobUrl(openjpegFallback) };
  pdfjs.GlobalWorkerOptions.workerSrc = blobUrl(workerSource(workerCode, fallbacks));
}

export type PdfJsDoc = pdfjs.PDFDocumentProxy;

export interface OpenedPdf {
  doc: PdfJsDoc;
  /** Tear down the loading task and its worker-side document. */
  destroy: () => Promise<void>;
}

export async function openForPreview(bytes: Uint8Array): Promise<OpenedPdf> {
  setup();
  const task = pdfjs.getDocument({
    data: bytes.slice(), // pdf.js transfers the buffer to its worker — never hand it the original
    useSystemFonts: true,
    useWasm: false,
    enableXfa: false,
    isOffscreenCanvasSupported: false,
    verbosity: 0,
  });
  const doc = await task.promise;
  return { doc, destroy: () => task.destroy() };
}

/** Render one page into a canvas at a CSS width; returns the canvas and page size in PDF points. */
export async function renderPage(doc: PdfJsDoc, pageNo: number, cssWidth: number, dpr = Math.min(globalThis.devicePixelRatio || 1, 2), signal?: AbortSignal): Promise<{ canvas: HTMLCanvasElement; width: number; height: number }> {
  const page = await doc.getPage(pageNo);
  signal?.throwIfAborted();
  const base = page.getViewport({ scale: 1 });
  const scale = (cssWidth / base.width) * dpr;
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${(cssWidth * base.height) / base.width}px`;
  const task = page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport });
  const cancel = () => task.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await task.promise;
  } finally {
    signal?.removeEventListener('abort', cancel);
    page.cleanup();
  }
  return { canvas, width: base.width, height: base.height };
}
