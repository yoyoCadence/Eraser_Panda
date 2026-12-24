import type { FormatHandler, FormatId } from '../core/types';
import { docxHandler, pptxHandler, xlsxHandler } from './ooxml/handler';
import { odpHandler, odsHandler, odtHandler } from './odf/handler';
import { pdfHandler } from './pdf/handler';
import { textHandler } from './text/handler';

const HANDLERS: Partial<Record<FormatId, FormatHandler>> = {
  docx: docxHandler,
  xlsx: xlsxHandler,
  pptx: pptxHandler,
  odt: odtHandler,
  ods: odsHandler,
  odp: odpHandler,
  text: textHandler,
  pdf: pdfHandler,
};

export function handlerFor(format: FormatId): FormatHandler | undefined {
  return HANDLERS[format];
}
