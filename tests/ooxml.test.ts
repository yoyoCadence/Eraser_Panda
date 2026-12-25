import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { compileRules } from '../src/core/matcher';
import { DEFAULT_RULES, userRule } from '../src/core/rules';
import { rawScan } from '../src/verify/raw';
import type { FormatHandler, ScanContext } from '../src/core/types';
import { docxHandler, pptxHandler, xlsxHandler } from '../src/formats/ooxml/handler';
import { tokenizeFormula, tokenizeHeaderFooter } from '../src/formats/ooxml/xlsx';

const ctx: ScanContext = { rules: [...DEFAULT_RULES] };
const load = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/${name}`));
const parts = (bytes: Uint8Array) => unzipSync(bytes);
const part = (bytes: Uint8Array, path: string) => {
  const p = parts(bytes)[path];
  return p ? strFromU8(p) : undefined;
};

/** Apply every removable finding. */
async function cleanAll(h: FormatHandler, bytes: Uint8Array) {
  const scan = await h.scan(bytes, ctx);
  const ids = new Set(scan.findings.filter((f) => f.removable).map((f) => f.id));
  const out = await h.apply(bytes, ctx, ids);
  return { scan, out, rescan: await h.scan(out, ctx) };
}

let python = false;
beforeAll(() => {
  try {
    execFileSync('python3', ['-c', 'import docx, openpyxl, pptx'], { stdio: 'ignore' });
    python = true;
  } catch {
    python = false;
  }
  mkdirSync('tests/output', { recursive: true });
});

/** Open the file with the reference Python library — proves the package is still a valid document. */
function assertOpens(bytes: Uint8Array, ext: 'docx' | 'xlsx' | 'pptx') {
  if (!python) return;
  const file = `tests/output/opens.${ext}`;
  writeFileSync(file, bytes);
  const code = {
    docx: 'import docx,sys; d=docx.Document(sys.argv[1]); [s.header.paragraphs for s in d.sections]',
    xlsx: 'import openpyxl,sys; openpyxl.load_workbook(sys.argv[1])',
    pptx: 'import pptx,sys; [s.shapes for s in pptx.Presentation(sys.argv[1]).slides]',
  }[ext];
  execFileSync('python3', ['-c', code, file], { stdio: 'pipe' });
}

describe.each([
  ['sample.docx', docxHandler, 'docx'],
  ['sample.xlsx', xlsxHandler, 'xlsx'],
  ['sample.pptx', pptxHandler, 'pptx'],
  // same documents re-saved by LibreOffice: a second producer (shared strings, other run splitting, …)
  ['sample_lo.docx', docxHandler, 'docx'],
  ['sample_lo.xlsx', xlsxHandler, 'xlsx'],
  ['sample_lo.pptx', pptxHandler, 'pptx'],
] as const)('%s', (name, handler, ext) => {
  it('finding ids are unique and stable across scans', async () => {
    const a = await handler.scan(load(name), ctx);
    const b = await handler.scan(load(name), ctx);
    const ids = a.findings.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(b.findings.map((f) => f.id)).toEqual(ids);
  });

  it('leaves nothing removable behind after cleaning everything', async () => {
    const { rescan, out } = await cleanAll(handler, load(name));
    expect(rescan.findings.filter((f) => f.removable)).toEqual([]);
    assertOpens(out, ext);
    writeFileSync(`tests/output/clean.${ext}`, out);
  });

  it('keeps every untouched part byte-identical when nothing is selected', async () => {
    const input = load(name);
    const out = await handler.apply(input, ctx, new Set());
    const a = parts(input);
    const b = parts(out);
    expect(Object.keys(b)).toEqual(Object.keys(a));
    for (const k of Object.keys(a)) expect(b[k], k).toEqual(a[k]);
  });

  it('removes Purview labels, LabelInfo.xml and the thumbnail together with their references', async () => {
    const { out } = await cleanAll(handler, load(name));
    const p = parts(out);
    expect(Object.keys(p).some((k) => /LabelInfo|thumbnail/i.test(k))).toBe(false);
    const ct = strFromU8(p['[Content_Types].xml']!);
    const rels = strFromU8(p['_rels/.rels']!);
    expect(ct).not.toMatch(/LabelInfo/);
    expect(rels).not.toMatch(/classificationlabels|thumbnail/);
    const custom = strFromU8(p['docProps/custom.xml']!);
    expect(custom).not.toMatch(/MSIP_Label|Classification|Restricted/);
    expect(custom).toMatch(/name="Project"/); // unrelated custom properties survive
    expect(custom).toMatch(/Apollo/);
    expect(strFromU8(p['docProps/app.xml']!)).not.toMatch(/ACME Corp/);
    expect(strFromU8(p['docProps/core.xml']!)).not.toMatch(/Jane Doe/);
  });
});

describe('docx specifics', () => {
  it('finds labels in every hiding place', async () => {
    const { findings } = await docxHandler.scan(load('sample.docx'), ctx);
    const by = (loc: string) => findings.filter((f) => f.location === loc && f.kind !== 'image').map((f) => f.matchText);
    expect(by('header')).toEqual(['Confidential']); // split across runs "Confi" + "dential"
    expect(by('watermark')).toEqual(['CONFIDENTIAL']);
    expect(by('footer')).toEqual(['Restricted', 'Internal Use Only']);
    expect(by('textbox')).toEqual(['Internal Only']);
    expect(by('comment')).toEqual(['Do not distribute']);
    expect(findings.find((f) => f.matchText === 'Sensitive')?.note).toMatch(/追蹤修訂/);
    expect(findings.find((f) => f.matchText === 'STRICTLY CONFIDENTIAL')?.confidence).toBe('high');
    expect(findings.find((f) => f.matchText === 'confidential')?.note).toMatch(/改變語意/);
    expect(findings.some((f) => /Secretary/.test(f.matchText))).toBe(false);
  });

  it('cuts text, unlinks fields that would re-populate, keeps unrelated fields and text', async () => {
    const { out } = await cleanAll(docxHandler, load('sample.docx'));
    const header = part(out, 'word/header1.xml')!;
    expect(header).not.toMatch(/Confi|PowerPlusWaterMarkObject/);
    expect(header).toMatch(/ACME/);
    const footer = part(out, 'word/footer1.xml')!;
    expect(footer).not.toMatch(/DOCPROPERTY|Restricted|Internal Use Only/);
    expect(footer).toMatch(/ PAGE /); // the PAGE field is untouched
    const body = part(out, 'word/document.xml')!;
    expect(body).toMatch(/The Secretary approved the budget\./);
    expect(body).not.toMatch(/DOCPROPERTY Status|Top Secret|Sensitive|公司機密/);
    expect(body).toMatch(/本文件為。/);
    expect(body).toMatch(/<w:t xml:space="preserve">This document contains information about the plan\.<\/w:t>/);
  });

  it('keeps HYPERLINK fields (static) while still unlinking data fields', async () => {
    const p = parts(load('sample.docx'));
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    p['word/document.xml'] = strToU8(
      strFromU8(p['word/document.xml']!).replace(
        '<w:sectPr',
        `<w:p><w:fldSimple ${W} w:instr=" HYPERLINK &quot;https://example.com/report&quot; "><w:r><w:t>Confidential report</w:t></w:r></w:fldSimple></w:p>` +
          `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> HYPERLINK "https://example.com/x" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Secret plan</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p><w:sectPr`,
      ),
    );
    const input = zipSync(p);
    const { findings } = await docxHandler.scan(input, ctx);
    const out = await docxHandler.apply(input, ctx, new Set(findings.filter((f) => f.removable && f.kind === 'text').map((f) => f.id)));
    const body = part(out, 'word/document.xml')!;
    expect(body).toMatch(/w:instr=" HYPERLINK &quot;https:\/\/example\.com\/report&quot; "><w:r><w:t xml:space="preserve">report<\/w:t>/);
    expect(body).toMatch(/HYPERLINK "https:\/\/example\.com\/x"/); // complex hyperlink field kept
    expect(body).not.toMatch(/DOCPROPERTY Status/); // the data field is still unlinked
    assertOpens(out, 'docx');
  });

  it('honours exceptions', async () => {
    const input = load('sample.docx');
    const { findings } = await docxHandler.scan(input, ctx);
    const keep = findings.find((f) => f.location === 'header')!;
    const ids = new Set(findings.filter((f) => f.removable && f.id !== keep.id).map((f) => f.id));
    const out = await docxHandler.apply(input, ctx, ids);
    expect(part(out, 'word/header1.xml')).toMatch(/Confi/);
    const rescan = await docxHandler.scan(out, ctx);
    expect(rescan.findings.map((f) => f.id)).toEqual([keep.id]);
  });
});

describe('comment / revision authors', () => {
  it.each([
    ['sample.docx', docxHandler, ['Jane Doe', 'Reviewer']],
    ['sample.xlsx', xlsxHandler, ['Reviewer']],
  ] as const)('%s: names are found and replaced with "Author"', async (name, handler, expected) => {
    const input = load(name);
    const { findings } = await handler.scan(input, ctx);
    const f = findings.find((x) => x.id === 'authors#people')!;
    for (const n of expected) expect(f.matchText).toContain(n);
    const out = await handler.apply(input, ctx, new Set([f.id]));
    const xml = Object.entries(parts(out))
      .filter(([k]) => k.endsWith('.xml') && !k.startsWith('docProps/'))
      .map(([, v]) => strFromU8(v))
      .join('');
    for (const n of expected) expect(xml).not.toContain(n);
    expect(xml).toContain('Author');
    assertOpens(out, name.slice(-4) as 'docx' | 'xlsx');
  });
});

describe('account ids next to author names', () => {
  it('docx people.xml: presenceInfo (Office account e-mail) is removed, the part stays valid', async () => {
    const p = parts(load('sample.docx'));
    p['word/people.xml'] = strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">' +
        '<w15:person w15:author="Jane Doe"><w15:presenceInfo w15:providerId="AD" w15:userId="S::jane.doe@acme.example::1234"/></w15:person></w15:people>',
    );
    p['[Content_Types].xml'] = strToU8(
      strFromU8(p['[Content_Types].xml']!).replace('</Types>', '<Override PartName="/word/people.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.people+xml"/></Types>'),
    );
    const input = zipSync(p);
    const { findings } = await docxHandler.scan(input, ctx);
    const f = findings.find((x) => x.id === 'authors#people')!;
    const out = await docxHandler.apply(input, ctx, new Set([f.id]));
    const people = strFromU8(parts(out)['word/people.xml']!);
    expect(people).not.toMatch(/jane|Jane|acme|presenceInfo/);
    expect(people).toMatch(/w15:author="Author"/);
  });

  it('pptx authors.xml: userId / providerId get valid placeholder values, never empty', async () => {
    const p = parts(load('sample.pptx'));
    p['ppt/authors.xml'] = strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p188:authorLst xmlns:p188="http://schemas.microsoft.com/office/powerpoint/2018/8/main">' +
        '<p188:author id="{1}" name="Jane Doe" initials="JD" userId="jane.doe@acme.example" providerId="AD"/></p188:authorLst>',
    );
    p['[Content_Types].xml'] = strToU8(
      strFromU8(p['[Content_Types].xml']!).replace('</Types>', '<Override PartName="/ppt/authors.xml" ContentType="application/vnd.ms-powerpoint.authors+xml"/></Types>'),
    );
    const input = zipSync(p);
    const { findings } = await pptxHandler.scan(input, ctx);
    const f = findings.find((x) => x.id === 'authors#people')!;
    expect(f.matchText).toContain('Jane Doe');
    const out = await pptxHandler.apply(input, ctx, new Set([f.id]));
    const authors = strFromU8(parts(out)['ppt/authors.xml']!);
    expect(authors).not.toMatch(/jane|Jane|acme|""/);
    expect(authors).toMatch(/name="Author"/);
    expect(authors).toMatch(/providerId="None"/);
  });
});

describe('alt text and Excel validation / conditional formats', () => {
  it('docx / pptx picture alt text (descr / title) is cleaned', async () => {
    for (const [name, handler, partRe] of [
      ['sample.docx', docxHandler, /^word\/header1\.xml$/],
      ['sample.pptx', pptxHandler, /^ppt\/slides\/slide1\.xml$/],
    ] as const) {
      const p = parts(load(name));
      const part = Object.keys(p).find((k) => partRe.test(k))!;
      p[part] = strToU8(strFromU8(p[part]!).replace(/(<(?:wp|p):(?:docPr|cNvPr) [^>]*?)name="([^"]*)"/, '$1name="$2" descr="ACME Confidential stamp" title="Internal Use Only"'));
      const input = zipSync(p);
      const { findings } = await handler.scan(input, ctx);
      const alt = findings.filter((f) => f.where.includes('替代文字'));
      expect(alt.map((f) => f.matchText).sort(), name).toEqual(['Confidential', 'Internal Use Only']);
      const out = await handler.apply(input, ctx, new Set(alt.map((f) => f.id)));
      const xml = strFromU8(parts(out)[part]!);
      expect(xml, name).toMatch(/descr="ACME stamp"/);
      expect(xml, name).not.toMatch(/Internal Use Only/);
      assertOpens(out, name.slice(-4) as 'docx' | 'pptx');
    }
  });

  it('xlsx data-validation lists / prompts are cut; conditional-format rules on a label are removed whole', async () => {
    const p = parts(load('sample.xlsx'));
    const sheet = strFromU8(p['xl/worksheets/sheet1.xml']!).replace(
      '<pageMargins',
      '<conditionalFormatting sqref="A1:D9"><cfRule type="containsText" dxfId="0" priority="1" operator="containsText" text="Confidential"><formula>NOT(ISERROR(SEARCH("Confidential",A1)))</formula></cfRule></conditionalFormatting>' +
        '<dataValidations count="1"><dataValidation type="list" allowBlank="1" showInputMessage="1" promptTitle="Classification" prompt="Pick Confidential or Public" sqref="E1:E9"><formula1>"Confidential,Internal,Public"</formula1></dataValidation></dataValidations>' +
        '<pageMargins',
    );
    p['xl/worksheets/sheet1.xml'] = strToU8(sheet);
    const input = zipSync(p);
    const { findings } = await xlsxHandler.scan(input, ctx);
    const dv = findings.filter((f) => f.where.includes('資料驗證'));
    const cf = findings.filter((f) => f.where.includes('條件式格式'));
    expect(dv.length).toBeGreaterThanOrEqual(2);
    expect(cf).toHaveLength(1);
    const out = await xlsxHandler.apply(input, ctx, new Set([...dv, ...cf].map((f) => f.id)));
    const x = strFromU8(parts(out)['xl/worksheets/sheet1.xml']!);
    expect(x).toMatch(/<formula1>"Internal,Public"<\/formula1>/);
    expect(x).toMatch(/prompt="Pick or Public"|prompt="Pick Public"|prompt="Pick  or Public"/);
    expect(x).not.toMatch(/cfRule|conditionalFormatting/); // the rule (and its now-empty container) is gone
    expect(/<dataValidations[\s\S]*<\/dataValidations>/.exec(x)![0]).not.toMatch(/Confidential/);
    assertOpens(out, 'xlsx');
  });
});

describe('Excel tables', () => {
  it('table header names are report-only (cell text must keep matching tableColumn/@name and Tbl[...] refs); body cells are cleaned', async () => {
    const input = load('table.xlsx');
    const { findings } = await xlsxHandler.scan(input, ctx);
    const header = findings.filter((f) => f.matchText === 'Sensitive' && /B1|表格欄位/.test(f.where + (f.note ?? '')));
    expect(header.length).toBeGreaterThan(0);
    for (const f of header) expect(f).toMatchObject({ removable: false, defaultSelected: false });
    const body = findings.find((f) => f.where.includes('C2'))!;
    expect(body.removable).toBe(true);
    const out = await xlsxHandler.apply(input, ctx, new Set(findings.filter((f) => f.removable).map((f) => f.id)));
    const p = parts(out);
    expect(strFromU8(p['xl/tables/table1.xml']!)).toMatch(/name="Sensitive data"/);
    const sheet = strFromU8(p['xl/worksheets/sheet1.xml']!);
    expect(sheet).toMatch(/<c r="B1"[^>]*><is><t>Sensitive data<\/t>/);
    expect(sheet).toMatch(/Tbl\[Sensitive data\]/);
    expect(sheet).not.toMatch(/<c r="C2"[^>]*><is><t>Sensitive<\/t>/);
    assertOpens(out, 'xlsx');
  });
});

describe('names', () => {
  it('xlsx defined names are report-only, their constant strings are cut; pptx layout names are cleaned', async () => {
    const p = parts(load('sample.xlsx'));
    p['xl/workbook.xml'] = strToU8(
      strFromU8(p['xl/workbook.xml']!).replace('</workbook>', '<definedNames><definedName name="Confidential_Range">Data!$A$1:$B$2</definedName><definedName name="Label">"Internal Use Only"</definedName></definedNames></workbook>'),
    );
    const xin = zipSync(p);
    const xf = (await xlsxHandler.scan(xin, ctx)).findings.filter((f) => f.where.includes('定義名稱'));
    expect(xf.find((f) => f.where.includes('Confidential_Range'))).toMatchObject({ removable: false });
    const val = xf.find((f) => f.where.includes('「Label」的值'))!;
    const xout = await xlsxHandler.apply(xin, ctx, new Set([val.id]));
    const wbx = strFromU8(parts(xout)['xl/workbook.xml']!);
    expect(wbx).toMatch(/name="Confidential_Range"/);
    expect(wbx).toMatch(/<definedName name="Label">""<\/definedName>/);
    assertOpens(xout, 'xlsx');

    const q = parts(load('sample.pptx'));
    const layout = Object.keys(q).find((k) => /slideLayouts\/slideLayout1\.xml$/.test(k))!;
    q[layout] = strToU8(strFromU8(q[layout]!).replace(/<p:cSld name="[^"]*"/, '<p:cSld name="Title Slide - Confidential"'));
    const pin = zipSync(q);
    const lf = (await pptxHandler.scan(pin, ctx)).findings.find((f) => f.where.endsWith('・名稱'))!;
    const pout = await pptxHandler.apply(pin, ctx, new Set([lf.id]));
    expect(strFromU8(parts(pout)[layout]!)).toMatch(/<p:cSld name="Title Slide"/);
    assertOpens(pout, 'pptx');
  });
});

describe('Purview content markings (MSIPCM shapes)', () => {
  // company-defined marking text: no default keyword in it, so only the shape name tells what it is
  const TEXT = 'Handled per ACME policy 7.2';
  const descr = (placement: string) => `{&quot;HashCode&quot;:-1267603503,&quot;Placement&quot;:&quot;${placement}&quot;,&quot;Top&quot;:0.0,&quot;Left&quot;:0.0,&quot;SlideWidth&quot;:595,&quot;SlideHeight&quot;:842}`;

  it('Word: the header text box (with its VML fallback) is one finding and is removed whole', async () => {
    const p = parts(load('sample.docx'));
    const marking =
      '<w:p><w:r><w:rPr><w:noProof/></w:rPr><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>' +
      '<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="0" allowOverlap="1">' +
      '<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>190500</wp:posOffset></wp:positionV>' +
      `<wp:extent cx="7560310" cy="273050"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="7" name="MSIPCM3b1f8d1c7e0a4c2fb5d4e0a1c2b3d4e5" descr="${descr('Header')}"/>` +
      '<wp:cNvGraphicFramePr/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
      `<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr/><wps:txbx><w:txbxContent><w:p><w:r><w:t>${TEXT}</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>` +
      '</a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:pict>' +
      `<v:shape id="MSIPCM3b1f" o:spid="_x0000_s1025" type="#_x0000_t202" style="position:absolute"><v:textbox><w:txbxContent><w:p><w:r><w:t>${TEXT}</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape>` +
      '</w:pict></mc:Fallback></mc:AlternateContent></w:r><w:r><w:t xml:space="preserve"> kept</w:t></w:r></w:p>';
    p['word/header1.xml'] = strToU8(strFromU8(p['word/header1.xml']!).replace('</w:hdr>', `${marking}</w:hdr>`));
    const input = zipSync(p);
    const scan = await docxHandler.scan(input, ctx);
    const marks = scan.findings.filter((f) => f.id.includes('#msipcm'));
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ kind: 'watermark', location: 'header', matchText: TEXT, removable: true, defaultSelected: true, requiresReview: true, confidence: 'high' });
    expect(marks[0]!.where).toBe('頁首 1・Purview 內容標記（頁首）');
    const out = await docxHandler.apply(input, ctx, new Set([marks[0]!.id]));
    const h = part(out, 'word/header1.xml')!;
    expect(h).not.toMatch(/MSIPCM|ACME policy/);
    expect(h).toContain(' kept</w:t>'); // the other run of the paragraph stays
    expect(h).toMatch(/name="Picture 1"/); // other shapes are untouched
    expect((await docxHandler.scan(out, ctx)).findings.some((f) => f.id.includes('#msipcm'))).toBe(false);
    assertOpens(out, 'docx');
  });

  it('PowerPoint: the same marking on several slides is one finding; every copy is removed', async () => {
    const p = parts(load('sample.pptx'));
    const shape = `<p:sp><p:nvSpPr><p:cNvPr id="99" name="MSIPCMContentMarking" descr="${descr('Footer')}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${TEXT}</a:t></a:r></a:p></p:txBody></p:sp>`;
    for (const n of [1, 2]) p[`ppt/slides/slide${n}.xml`] = strToU8(strFromU8(p[`ppt/slides/slide${n}.xml`]!).replace('</p:spTree>', `${shape}</p:spTree>`));
    const input = zipSync(p);
    const scan = await pptxHandler.scan(input, ctx);
    const marks = scan.findings.filter((f) => f.id.includes('#msipcm'));
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ location: 'footer', matchText: TEXT, page: 1 });
    expect(marks[0]!.where).toBe('第 1–2 張投影片・Purview 內容標記（頁尾）');
    expect(marks[0]!.note).toMatch(/共 2 處/);
    const out = await pptxHandler.apply(input, ctx, new Set([marks[0]!.id]));
    for (const n of [1, 2]) {
      const xml = part(out, `ppt/slides/slide${n}.xml`)!;
      expect(xml).not.toMatch(/MSIPCM|ACME policy/);
      expect(xml).toMatch(/name="Title 1"/);
    }
    assertOpens(out, 'pptx');
  });

  it('never parses worksheets whole: a header picture with no keyword around it is still removed', async () => {
    const p = parts(load('sample.xlsx'));
    const sheet = strFromU8(p['xl/worksheets/sheet1.xml']!)
      .replace(/<oddHeader>[^<]*<\/oddHeader>/, '<oddHeader>&amp;L&amp;G</oddHeader>')
      .replace(/<oddFooter>[^<]*<\/oddFooter>/, '<oddFooter>&amp;LPage &amp;P</oddFooter>')
      .replace('</worksheet>', '<legacyDrawingHF xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rIdHF"/></worksheet>');
    p['xl/worksheets/sheet1.xml'] = strToU8(sheet);
    p['xl/worksheets/_rels/sheet1.xml.rels'] = strToU8(
      strFromU8(p['xl/worksheets/_rels/sheet1.xml.rels']!).replace(
        '</Relationships>',
        '<Relationship Id="rIdHF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" Target="../drawings/vmlDrawingHF1.vml"/></Relationships>',
      ),
    );
    p['xl/drawings/vmlDrawingHF1.vml'] = strToU8(
      '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"><v:shape id="LH" type="#_x0000_t75" style="position:absolute;width:60pt;height:30pt"><v:imagedata o:relid="rId1" o:title="logo"/></v:shape></xml>',
    );
    p['xl/drawings/_rels/vmlDrawingHF1.vml.rels'] = strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/hflogo.png"/></Relationships>',
    );
    p['xl/media/hflogo.png'] = new Uint8Array(readFileSync('tests/fixtures/logo.png'));
    const input = zipSync(p);
    const { findings } = await xlsxHandler.scan(input, ctx);
    const hf = findings.find((f) => f.id === 'xl/worksheets/sheet1.xml#hfimage')!;
    expect(hf).toBeDefined();
    const out = await xlsxHandler.apply(input, ctx, new Set([hf.id]));
    expect(part(out, 'xl/worksheets/sheet1.xml')).not.toMatch(/legacyDrawingHF|&amp;G/);
    assertOpens(out, 'xlsx');
  });

  it('ordinary shapes are not markings', async () => {
    for (const [name, h] of [
      ['sample.docx', docxHandler],
      ['sample.pptx', pptxHandler],
      ['sample.xlsx', xlsxHandler],
    ] as const) {
      expect((await h.scan(load(name), ctx)).findings.some((f) => f.id.includes('#msipcm'))).toBe(false);
    }
  });
});

describe('logos', () => {
  const media = (bytes: Uint8Array) => Object.keys(parts(bytes)).filter((k) => /\/media\//.test(k)).sort();

  it.each([
    ['sample.docx', docxHandler, 'header'],
    ['sample.pptx', pptxHandler, 'body'],
    ['sample.xlsx', xlsxHandler, 'body'],
  ] as const)('%s: finds the logo, ignores ordinary pictures, removes the logo media', async (name, handler, location) => {
    const input = load(name);
    const { findings } = await handler.scan(input, ctx);
    const logos = findings.filter((f) => f.kind === 'image' && f.matchText.includes('Logo'));
    expect(logos).toHaveLength(1);
    expect(logos[0]).toMatchObject({ location, confidence: 'high', defaultSelected: true });
    expect(logos[0]!.thumbnail).toMatch(/^data:image\/png;base64,/);
    const before = media(input);
    const out = await handler.apply(input, ctx, new Set([logos[0]!.id]));
    const after = media(out);
    expect(after.length).toBeLessThan(before.length); // the logo file(s) are gone …
    expect(after.length).toBe(before.length - (name.endsWith('xlsx') ? 2 : 1)); // … (xlsx stores one copy per sheet), ordinary pictures stay
    expect((await handler.scan(out, ctx)).findings.some((f) => f.kind === 'image' && f.matchText.includes('Logo'))).toBe(false);
    assertOpens(out, name.slice(-4) as 'docx' | 'xlsx' | 'pptx');
  });

  it('xlsx header/footer picture (&G + legacyDrawingHF) is removed with its VML part and media', async () => {
    const p = parts(load('sample.xlsx'));
    const sheet = strFromU8(p['xl/worksheets/sheet1.xml']!)
      .replace('<oddHeader>', '<oddHeader>&amp;L&amp;G')
      .replace('</worksheet>', '<legacyDrawingHF xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rIdHF"/></worksheet>');
    p['xl/worksheets/sheet1.xml'] = strToU8(sheet);
    p['xl/worksheets/_rels/sheet1.xml.rels'] = strToU8(
      strFromU8(p['xl/worksheets/_rels/sheet1.xml.rels']!).replace(
        '</Relationships>',
        '<Relationship Id="rIdHF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" Target="../drawings/vmlDrawingHF1.vml"/></Relationships>',
      ),
    );
    p['xl/drawings/vmlDrawingHF1.vml'] = strToU8(
      '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"><v:shape id="LH" type="#_x0000_t75" style="position:absolute;width:60pt;height:30pt"><v:imagedata o:relid="rId1" o:title="logo"/></v:shape></xml>',
    );
    p['xl/drawings/_rels/vmlDrawingHF1.vml.rels'] = strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/hflogo.png"/></Relationships>',
    );
    p['xl/media/hflogo.png'] = new Uint8Array(readFileSync('tests/fixtures/logo.png'));
    const input = zipSync(p);
    const { findings } = await xlsxHandler.scan(input, ctx);
    const hf = findings.find((f) => f.id === 'xl/worksheets/sheet1.xml#hfimage')!;
    expect(hf).toMatchObject({ kind: 'image', confidence: 'high' });
    const out = await xlsxHandler.apply(input, ctx, new Set([hf.id]));
    const q = parts(out);
    const s1 = strFromU8(q['xl/worksheets/sheet1.xml']!);
    expect(s1).not.toMatch(/legacyDrawingHF|&amp;G/);
    expect(s1).toMatch(/<oddHeader>&amp;L&amp;C&amp;"Arial,Bold"Strictly Confidential<\/oddHeader>/); // the rest of the header is intact
    expect(Object.keys(q).some((k) => /vmlDrawingHF1|hflogo/.test(k))).toBe(false);
    expect(strFromU8(q['xl/worksheets/_rels/sheet1.xml.rels']!)).not.toMatch(/rIdHF/);
    assertOpens(out, 'xlsx');
  });

  it('compares a logo stored as an EMF metafile with the sample, shows its thumbnail and removes it', async () => {
    const { logoHash, pngDecode } = await import('../src/core/image');
    const photo = logoHash(pngDecode(new Uint8Array(readFileSync('tests/fixtures/photo.png')))!);
    const p = parts(load('sample.docx'));
    // the header picture, replaced by the photo as LibreOffice saves it to EMF
    delete p['word/media/image1.png'];
    p['word/media/image1.emf'] = load('photo.emf');
    p['word/_rels/header1.xml.rels'] = strToU8(strFromU8(p['word/_rels/header1.xml.rels']!).replace('media/image1.png', 'media/image1.emf'));
    p['[Content_Types].xml'] = strToU8(strFromU8(p['[Content_Types].xml']!).replace('</Types>', '<Default Extension="emf" ContentType="image/x-emf"/></Types>'));
    const input = zipSync(p);
    const { findings } = await docxHandler.scan(input, { ...ctx, logoHashes: [photo] });
    const logo = findings.find((f) => f.part === 'word/media/image1.emf')!;
    expect(logo.matchText).toBe('Logo（符合樣本）');
    expect(logo.thumbnail).toMatch(/^data:image\/png/);
    const out = await docxHandler.apply(input, ctx, new Set([logo.id]));
    expect(parts(out)['word/media/image1.emf']).toBeUndefined();
  });

  it('matches a logo sample even where heuristics would not flag it', async () => {
    const { logoHash, pngDecode } = await import('../src/core/image');
    const photo = logoHash(pngDecode(new Uint8Array(readFileSync('tests/fixtures/photo.png')))!);
    const { findings } = await docxHandler.scan(load('sample.docx'), { ...ctx, logoHashes: [photo] });
    expect(findings.filter((f) => f.matchText === 'Logo（符合樣本）')).toHaveLength(1);
  });
});

/** sample.xlsx with three sheet-level custom properties on the first sheet (values stored as UTF-16LE, as Excel does). */
function withSheetCustomProperties(props: Array<[string, string]>): Uint8Array {
  const p = parts(load('sample.xlsx'));
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const utf16 = (t: string) => {
    const b = new Uint8Array(t.length * 2);
    for (let i = 0; i < t.length; i++) {
      b[i * 2] = t.charCodeAt(i) & 0xff;
      b[i * 2 + 1] = t.charCodeAt(i) >> 8;
    }
    return b;
  };
  let rels = strFromU8(p['xl/worksheets/_rels/sheet1.xml.rels']!);
  let ct = strFromU8(p['[Content_Types].xml']!);
  const items = props.map(([name, value], i) => {
    p[`xl/customProperty${i + 1}.bin`] = utf16(value);
    rels = rels.replace('</Relationships>', `<Relationship Type="${R}/customProperty" Target="/xl/customProperty${i + 1}.bin" Id="rIdCp${i + 1}"/></Relationships>`);
    return `<customPr name="${name}" r:id="rIdCp${i + 1}"/>`;
  });
  ct = ct.replace('</Types>', '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.customProperty"/></Types>');
  p['xl/worksheets/_rels/sheet1.xml.rels'] = strToU8(rels);
  p['[Content_Types].xml'] = strToU8(ct);
  p['xl/worksheets/sheet1.xml'] = strToU8(
    strFromU8(p['xl/worksheets/sheet1.xml']!).replace('<drawing ', `<customProperties xmlns:r="${R}">${items.join('')}</customProperties><drawing `),
  );
  return zipSync(p);
}

/** A Windows DEVMODE as Excel stores it in printerSettings1.bin: the device name, then the rest of the structure. */
function devmode(name: string): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(220);
  for (let i = 0; i < Math.min(name.length, 31); i++) {
    b[i * 2] = name.charCodeAt(i) & 0xff;
    b[i * 2 + 1] = name.charCodeAt(i) >> 8;
  }
  new DataView(b.buffer).setUint16(64, 0x0401, true); // dmSpecVersion
  new DataView(b.buffer).setUint16(68, 220, true); // dmSize
  return b;
}

function withPrinterSettings(name: string): Uint8Array {
  const p = parts(load('sample.xlsx'));
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  p['xl/printerSettings/printerSettings1.bin'] = devmode(name);
  p['xl/worksheets/_rels/sheet1.xml.rels'] = strToU8(
    strFromU8(p['xl/worksheets/_rels/sheet1.xml.rels']!).replace('</Relationships>', `<Relationship Type="${R}/printerSettings" Target="/xl/printerSettings/printerSettings1.bin" Id="rIdPs"/></Relationships>`),
  );
  p['[Content_Types].xml'] = strToU8(
    strFromU8(p['[Content_Types].xml']!).replace('</Types>', '<Override PartName="/xl/printerSettings/printerSettings1.bin" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings"/></Types>'),
  );
  p['xl/worksheets/sheet1.xml'] = strToU8(
    strFromU8(p['xl/worksheets/sheet1.xml']!).replace(/(<pageMargins[^>]*\/>)/, `$1<pageSetup xmlns:r="${R}" orientation="landscape" r:id="rIdPs"/>`),
  );
  return zipSync(p);
}

describe('external targets', () => {
  function withTemplateAndLink(): Uint8Array {
    const p = parts(load('sample.docx'));
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    p['word/_rels/settings.xml.rels'] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rIdT" Type="${R}/attachedTemplate" Target="file:///C:\\Users\\jdoe\\AppData\\Roaming\\Microsoft\\Templates\\ACME%20Report.dotm" TargetMode="External"/></Relationships>`,
    );
    p['word/settings.xml'] = strToU8(
      strFromU8(p['word/settings.xml']!).replace(/(<w:settings\b[^>]*>)/, `$1<w:attachedTemplate xmlns:r="${R}" r:id="rIdT"/>`),
    );
    p['word/_rels/document.xml.rels'] = strToU8(
      strFromU8(p['word/_rels/document.xml.rels']!).replace('</Relationships>', `<Relationship Id="rIdL" Type="${R}/hyperlink" Target="https://intranet.example.com/Confidential/q3" TargetMode="External"/></Relationships>`),
    );
    return zipSync(p);
  }

  it('removes the attached template path with its relationship', async () => {
    const input = withTemplateAndLink();
    const scan = await docxHandler.scan(input, ctx);
    const t = scan.findings.find((f) => f.id.startsWith('word/settings.xml#template:'))!;
    expect(t.matchText).toBe('file:///C:\\Users\\jdoe\\AppData\\Roaming\\Microsoft\\Templates\\ACME Report.dotm');
    expect([t.removable, t.defaultSelected]).toEqual([true, true]);
    const out = await docxHandler.apply(input, ctx, new Set([t.id]));
    const q = parts(out);
    expect(strFromU8(q['word/settings.xml']!)).not.toMatch(/attachedTemplate/);
    expect(strFromU8(q['word/_rels/settings.xml.rels']!)).not.toMatch(/jdoe/);
    assertOpens(out, 'docx');
  });

  it('reports a keyword in a link address without changing the link', async () => {
    const input = withTemplateAndLink();
    const scan = await docxHandler.scan(input, ctx);
    const l = scan.findings.find((f) => f.id === 'word/_rels/document.xml.rels#external:rIdL')!;
    expect([l.matchText, l.removable]).toEqual(['Confidential', false]);
    const { out } = await cleanAll(docxHandler, input);
    expect(strFromU8(parts(out)['word/_rels/document.xml.rels']!)).toMatch(/intranet\.example\.com\/Confidential/);
  });
});

describe('printer settings', () => {
  it('lists the printer name and removes the part, its relationship and the pageSetup r:id', async () => {
    const input = withPrinterSettings('\\\\FINSRV01\\HP-Finance-3F');
    const { scan, out, rescan } = await cleanAll(xlsxHandler, input);
    const f = scan.findings.find((x) => x.id === 'printerSettings#identity')!;
    expect(f.matchText).toBe('\\\\FINSRV01\\HP-Finance-3F');
    expect([f.confidence, f.defaultSelected]).toEqual(['medium', true]);
    expect(rescan.findings.some((x) => x.id === 'printerSettings#identity')).toBe(false);
    const q = parts(out);
    expect(Object.keys(q).some((k) => /printerSettings/.test(k))).toBe(false);
    expect(strFromU8(q['[Content_Types].xml']!)).not.toMatch(/printerSettings/);
    expect(strFromU8(q['xl/worksheets/_rels/sheet1.xml.rels']!)).not.toMatch(/rIdPs/);
    const sheet = strFromU8(q['xl/worksheets/sheet1.xml']!);
    expect(sheet).toMatch(/<pageSetup[^>]*orientation="landscape"/); // the page setup itself stays
    expect(sheet).not.toMatch(/rIdPs/);
    assertOpens(out, 'xlsx');
  });

  it('removes the r:id from every pageSetup, custom views included', async () => {
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const p = parts(withPrinterSettings('\\\\FINSRV01\\HP-Finance-3F'));
    // a custom view keeps its own page setup, with its own printer settings part, ahead of the sheet's
    p['xl/printerSettings/printerSettings2.bin'] = devmode('\\\\FINSRV01\\HP-Finance-4F');
    p['xl/worksheets/_rels/sheet1.xml.rels'] = strToU8(
      strFromU8(p['xl/worksheets/_rels/sheet1.xml.rels']!).replace('</Relationships>', `<Relationship Type="${R}/printerSettings" Target="/xl/printerSettings/printerSettings2.bin" Id="rIdPs2"/></Relationships>`),
    );
    p['[Content_Types].xml'] = strToU8(
      strFromU8(p['[Content_Types].xml']!).replace('</Types>', '<Override PartName="/xl/printerSettings/printerSettings2.bin" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings"/></Types>'),
    );
    p['xl/worksheets/sheet1.xml'] = strToU8(
      strFromU8(p['xl/worksheets/sheet1.xml']!).replace(
        '</sheetData>',
        `</sheetData><customSheetViews><customSheetView guid="{11111111-2222-3333-4444-555555555555}"><pageSetup xmlns:r="${R}" orientation="portrait" r:id='rIdPs2'/></customSheetView></customSheetViews>`,
      ),
    );
    const { out } = await cleanAll(xlsxHandler, zipSync(p));
    const q = parts(out);
    expect(Object.keys(q).some((k) => /printerSettings/.test(k))).toBe(false);
    const sheet = strFromU8(q['xl/worksheets/sheet1.xml']!);
    expect(sheet).not.toMatch(/rIdPs/);
    expect(sheet).toMatch(/<customSheetView\b[^>]*><pageSetup[^>]*orientation="portrait"/);
    assertOpens(out, 'xlsx');
  });

  it('a keyword in the printer name is a high-confidence finding and the raw check sees it', async () => {
    const compiled = compileRules(ctx.rules);
    const input = withPrinterSettings('Confidential-Print');
    expect(rawScan('xlsx', input, compiled).some((h) => h.where.endsWith('printerSettings1.bin'))).toBe(true);
    const { scan, out } = await cleanAll(xlsxHandler, input);
    expect(scan.findings.find((x) => x.id === 'printerSettings#identity')?.confidence).toBe('high');
    expect(rawScan('xlsx', out, compiled).filter((h) => /printerSettings/.test(h.where))).toEqual([]);
  });

  it('offers, without selecting, a Mac printer settings plist that names no printer', async () => {
    const { findings } = await pptxHandler.scan(load('sample.pptx'), ctx);
    const f = findings.find((x) => x.id === 'printerSettings#identity')!;
    expect([f.matchText, f.defaultSelected, f.confidence]).toEqual(['印表機設定', false, 'low']);
  });

  it('reads the device name from a DEVMODE only', async () => {
    const { devmodePrinterName } = await import('../src/formats/ooxml/printer');
    expect(devmodePrinterName(devmode('HP LaserJet'))).toBe('HP LaserJet');
    expect(devmodePrinterName(strToU8('<?xml version="1.0"?><plist></plist>'.padEnd(200, ' ')))).toBe('');
    expect(devmodePrinterName(new Uint8Array(10))).toBe('');
  });
});

describe('xlsx sheet-level custom properties', () => {
  it('finds labels and keywords in the binary values and removes only those properties', async () => {
    const input = withSheetCustomProperties([
      ['ClassificationLevel', 'C2'],
      ['Owner', 'Finance team'],
      ['Note', 'Strictly Confidential draft'],
    ]);
    const scan = await xlsxHandler.scan(input, ctx);
    const found = scan.findings.filter((f) => f.id.includes('#customPr:'));
    expect(found.map((f) => [f.location, f.matchText])).toEqual([
      ['label', 'ClassificationLevel = C2'],
      ['property', 'Strictly Confidential'],
    ]);
    expect(found[0]!.where).toBe('Data・工作表自訂屬性「ClassificationLevel」');
    const out = await xlsxHandler.apply(input, ctx, new Set(found.map((f) => f.id)));
    const q = parts(out);
    const sheet = strFromU8(q['xl/worksheets/sheet1.xml']!);
    expect(sheet).toMatch(/<customProperties[^>]*><customPr name="Owner" r:id="rIdCp2"\/><\/customProperties>/);
    expect(Object.keys(q).filter((k) => /customProperty/.test(k))).toEqual(['xl/customProperty2.bin']);
    const rels = strFromU8(q['xl/worksheets/_rels/sheet1.xml.rels']!);
    expect(rels).not.toMatch(/rIdCp1|rIdCp3/);
    expect(rels).toMatch(/rIdCp2/);
    expect((await xlsxHandler.scan(out, ctx)).findings.filter((f) => f.id.includes('#customPr:'))).toEqual([]);
    assertOpens(out, 'xlsx');
  });

  it('drops the whole block when every property goes, and the raw check reads the binary values', async () => {
    const compiled = compileRules(ctx.rules);
    const input = withSheetCustomProperties([['Note', 'Internal Use Only']]);
    expect(rawScan('xlsx', input, compiled).some((h) => h.where === 'xl/customProperty1.bin')).toBe(true);
    const { out } = await cleanAll(xlsxHandler, input);
    const sheet = strFromU8(parts(out)['xl/worksheets/sheet1.xml']!);
    expect(sheet).not.toMatch(/customPr/);
    expect(sheet).toMatch(/<drawing /);
    expect(rawScan('xlsx', out, compiled).filter((h) => /customProperty/.test(h.where))).toEqual([]);
    assertOpens(out, 'xlsx');
  });

  it('decodes UTF-16LE and UTF-8 values', async () => {
    const { decodeCustomProperty } = await import('../src/formats/ooxml/customPr');
    expect(decodeCustomProperty(new Uint8Array([0x43, 0, 0x32, 0]))).toBe('C2');
    expect(decodeCustomProperty(strToU8('機密'))).toBe('機密');
    expect(decodeCustomProperty(new Uint8Array([0x5f, 0x6a, 0xc6, 0x5b, 0, 0]))).toBe('機密');
    // 中 in UTF-16LE is 2D 4E, which is also valid UTF-8 ("-N"): Excel's UTF-16 wins
    expect(decodeCustomProperty(new Uint8Array([0x2d, 0x4e]))).toBe('中');
  });

  it('reads single-quoted attributes and finds a keyword in either reading of the value', async () => {
    const input = withSheetCustomProperties([['Level', '中']]);
    const p = parts(input);
    p['xl/worksheets/sheet1.xml'] = strToU8(strFromU8(p['xl/worksheets/sheet1.xml']!).replace('<customPr name="Level" r:id="rIdCp1"/>', "<customPr name='Level' r:id='rIdCp1'></customPr>"));
    const doc = zipSync(p);
    const c = { ...ctx, rules: [...ctx.rules, userRule('中')] };
    const f = (await xlsxHandler.scan(doc, c)).findings.find((x) => x.id.includes('#customPr:'))!;
    expect(f.matchText).toBe('中');
    const out = await xlsxHandler.apply(doc, c, new Set([f.id]));
    const q = parts(out);
    expect(strFromU8(q['xl/worksheets/sheet1.xml']!)).not.toMatch(/customPr/);
    expect(q['xl/customProperty1.bin']).toBeUndefined();
  });
});

describe('xlsx specifics', () => {
  it('handles header/footer codes, formula literals and sheet names', async () => {
    const { findings } = await xlsxHandler.scan(load('sample.xlsx'), ctx);
    const sheetName = findings.find((f) => f.location === 'sheetName')!;
    expect(sheetName).toMatchObject({ matchText: 'Secret Data', removable: false, defaultSelected: false });
    const { out } = await cleanAll(xlsxHandler, load('sample.xlsx'));
    const sheet1 = part(out, 'xl/worksheets/sheet1.xml')!;
    expect(sheet1).toMatch(/&amp;"Arial,Bold"/); // formatting codes kept
    expect(sheet1).toMatch(/R&amp;&amp;D/); // literal ampersand re-escaped
    expect(sheet1).toMatch(/Page &amp;P/);
    expect(sheet1).toMatch(/<f>IF\(A2&gt;0,"","OK"\)<\/f>/);
    expect(sheet1).toMatch(/Secretary/);
    expect(part(out, 'xl/workbook.xml')).toMatch(/name="Secret Data"/); // report-only, never renamed
  });

  it('tokenizes formulas without touching quoted sheet references', () => {
    const t = tokenizeFormula(`'Confidential Data'!A1&"Secret ""x"""`);
    expect(t.filter((x) => x.literal).map((x) => x.text)).toEqual(['Secret "x"']);
    expect(t.map((x) => x.raw).join('')).toBe(`'Confidential Data'!A1&"Secret ""x"""`);
  });

  it('tokenizes header/footer codes', () => {
    const t = tokenizeHeaderFooter('&L&"Arial,Bold"&12Confidential&C&P of &N&R&KFF0000R&&D&K01+000x');
    expect(t.filter((x) => !x.code).map((x) => x.text)).toEqual(['Confidential', ' of ', 'R&D', 'x']);
    expect(t.filter((x) => x.code).map((x) => x.raw)).toEqual(['&L', '&"Arial,Bold"', '&12', '&C', '&P', '&N', '&R', '&KFF0000', '&K01+000']);
  });
});

describe('pptx specifics', () => {
  it('cleans masters, notes, charts and the embedded chart workbook', async () => {
    const { scan, out } = await cleanAll(pptxHandler, load('sample.pptx'));
    expect(scan.findings.some((f) => f.location === 'footer' && /母片/.test(f.where))).toBe(true);
    expect(scan.findings.some((f) => f.id.startsWith('ppt/embeddings/'))).toBe(true);
    expect(part(out, 'ppt/slideMasters/slideMaster1.xml')).not.toMatch(/Confidential/);
    expect(part(out, 'ppt/charts/chart1.xml')).not.toMatch(/Confidential|Secret/);
    const embedded = parts(out)['ppt/embeddings/Microsoft_Excel_Sheet1.xlsx']!;
    expect(strFromU8(unzipSync(embedded)['xl/sharedStrings.xml']!)).not.toMatch(/Confidential/);
    expect(part(out, 'ppt/slides/slide2.xml')).toMatch(/Growth is 12%/);
  });
});
