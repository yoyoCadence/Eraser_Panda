import { describe, expect, it, vi } from 'vitest';
import { applyCandidates, unitCandidates, type TextUnit } from '../src/core/candidates';
import { compileRules } from '../src/core/matcher';
import { DEFAULT_RULES } from '../src/core/rules';

const rules = compileRules(DEFAULT_RULES);

/** A unit whose writes are captured instead of going to a DOM. */
function unit(texts: string[], extra: Partial<TextUnit> = {}): TextUnit & { written: string[][] } {
  const written: string[][] = [];
  return {
    part: 'word/document.xml',
    key: 'p1',
    location: 'body',
    where: '內文',
    segments: texts.map((text) => ({ text })),
    refs: texts.map(() => null),
    write: (t) => written.push(t),
    written,
    ...extra,
  };
}

describe('unitCandidates', () => {
  it('skips units with no real text and units without hits', () => {
    const empty = unit(['']);
    const virtualOnly = { ...unit(['Confidential']), segments: [{ text: 'Confidential', virtual: true }] };
    const clean = unit(['Quarterly plan']);
    expect(unitCandidates([empty, virtualOnly, clean], rules)).toEqual([]);
  });

  it('marks a hit inside a body sentence as medium with a meaning-change note', () => {
    const [c] = unitCandidates([unit(['This plan is confidential and final.'])], rules);
    expect(c!.finding.confidence).toBe('medium');
    expect(c!.finding.note).toBeTruthy();
    expect(c!.finding.removable).toBe(true);
    expect(c!.finding.defaultSelected).toBe(true);
    expect(c!.finding.id).toMatch(/^word\/document\.xml#p1:\d+-\d+$/);
  });

  it('marks a whole-paragraph label and header text as high confidence', () => {
    const [whole] = unitCandidates([unit(['CONFIDENTIAL'])], rules);
    expect(whole!.finding.confidence).toBe('high');
    expect(whole!.finding.note).toBeUndefined();
    const [header] = unitCandidates([unit(['Draft, confidential copy'], { location: 'header' })], rules);
    expect(header!.finding.confidence).toBe('high');
  });

  it('uses the unit confidence override and id prefix', () => {
    const [c] = unitCandidates([unit(['a confidential memo'], { confidence: 'low' })], rules, 'zip1/');
    expect(c!.finding.confidence).toBe('low');
    expect(c!.finding.id.startsWith('zip1/word/document.xml#p1:')).toBe(true);
  });

  it('reports but does not cut report-only units', () => {
    const [c] = unitCandidates([unit(['Confidential'], { reportOnly: '公式內的文字無法安全刪除' })], rules);
    expect(c!.finding.removable).toBe(false);
    expect(c!.finding.defaultSelected).toBe(false);
    expect(c!.finding.note).toBe('公式內的文字無法安全刪除');
    expect(c!.cut).toBeUndefined();
  });

  it('turns a whole-object unit into one removal of the object', () => {
    const remove = vi.fn();
    const out = unitCandidates([unit(['CONFI', 'DENTIAL'], { location: 'watermark', wholeObject: { remove, label: '浮水印' } })], rules);
    expect(out).toHaveLength(1);
    expect(out[0]!.finding.id).toBe('word/document.xml#p1:obj');
    expect(out[0]!.finding.kind).toBe('watermark');
    expect(out[0]!.finding.matchText).toBe('CONFIDENTIAL');
    expect(out[0]!.cut).toBeUndefined();
    applyCandidates(out);
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe('applyCandidates', () => {
  it('cuts every selected hit in one unit with a single write', () => {
    const u = unit(['Confidential report, secret appendix']);
    const found = unitCandidates([u], rules);
    expect(found.length).toBe(2);
    applyCandidates(found);
    expect(u.written).toHaveLength(1);
    expect(u.written[0]![0]).not.toMatch(/confidential|secret/i);
    expect(u.written[0]![0]).toMatch(/report/);
  });

  it('leaves unselected hits in place', () => {
    const u = unit(['Confidential report, secret appendix']);
    const found = unitCandidates([u], rules);
    applyCandidates(found.filter((c) => /secret/i.test(c.finding.matchText)));
    expect(u.written[0]![0]).toMatch(/Confidential/);
    expect(u.written[0]![0]).not.toMatch(/secret/i);
  });

  it('writes nothing when no candidate has a cut', () => {
    const u = unit(['Confidential'], { reportOnly: 'x' });
    applyCandidates(unitCandidates([u], rules));
    expect(u.written).toEqual([]);
  });
});

describe('applyCandidates default writer', () => {
  it('writes changed text to its element, keeps spaces and reports the changed elements', () => {
    const doc = new DOMParser().parseFromString(
      '<w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:t>Plan </w:t><w:t>Confidential</w:t><w:t> v2</w:t></w:p>',
      'application/xml',
    );
    const els = Array.from(doc.getElementsByTagName('w:t'));
    const afterWrite = vi.fn();
    const u: TextUnit = {
      part: 'word/document.xml', key: 'p1', location: 'body', where: '內文',
      segments: els.map((el) => ({ text: el.textContent ?? '' })),
      refs: els.map((el) => ({ el })),
      afterWrite,
    };
    applyCandidates(unitCandidates([u], rules));
    expect(els[1]!.textContent).not.toMatch(/confidential/i);
    expect(els[0]!.textContent).toMatch(/^Plan/);
    const changed = afterWrite.mock.calls[0]![0] as Element[];
    expect(changed).toContain(els[1]);
    for (const el of changed) expect(el.getAttributeNS('http://www.w3.org/XML/1998/namespace', 'space')).toBe('preserve');
  });
});
