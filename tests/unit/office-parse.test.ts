// @vitest-environment jsdom
// File viewers: Office files are built here with fflate (zip of XML) and parsed back; notebooks and CSV as text.
import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { colIndex, parseDelimited, parseDocx, parseNotebook, parsePptx, parseXlsx, viewerKind } from '../../src/renderer/src/office-parse';

const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';

describe('viewer kinds', () => {
  it('maps extensions to viewers', () => {
    expect(viewerKind('a/b.PNG')).toBe('image');
    expect(viewerKind('data.csv')).toBe('excel');
    expect(viewerKind('r.docx')).toBe('word');
    expect(viewerKind('s.pptx')).toBe('powerpoint');
    expect(viewerKind('n.ipynb')).toBe('jupyter');
    expect(viewerKind('main.ts')).toBeNull();
  });
});

describe('spreadsheets', () => {
  it('parses CSV with quotes, commas and newlines inside cells', () => {
    expect(parseDelimited('a,b\n"x, y","say ""hi""\nthere"\r\n1,2')).toEqual([['a', 'b'], ['x, y', 'say "hi"\nthere'], ['1', '2']]);
    expect(colIndex('AA10')).toBe(26);
  });
  it('reads sheets, shared strings, inline strings and gaps from xlsx', () => {
    const bytes = zip({
      'xl/workbook.xml': `<workbook xmlns="${S}" xmlns:r="${R}"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      'xl/sharedStrings.xml': `<sst xmlns="${S}"><si><t>Name</t></si><si><r><t>To</t></r><r><t>tal</t></r></si></sst>`,
      'xl/worksheets/sheet1.xml': `<worksheet xmlns="${S}"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Pens</t></is></c><c r="C2"><v>42</v></c></row></sheetData></worksheet>`,
    });
    expect(parseXlsx(bytes)).toEqual([{ name: 'Sales', rows: [['Name', '', 'Total'], ['Pens', '', '42']], truncated: false }]);
  });
});

describe('documents', () => {
  it('reads headings, formatting and tables from docx', () => {
    const bytes = zip({
      'word/document.xml': `<w:document xmlns:w="${W}"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r><w:r><w:t xml:space="preserve"> text</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>b</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
    });
    expect(parseDocx(bytes)).toEqual([
      { type: 'p', level: 1, list: false, runs: [{ text: 'Title' }] },
      { type: 'p', level: 0, list: false, runs: [{ text: 'Bold', bold: true }, { text: ' text' }] },
      { type: 'table', rows: [['a', 'b']] },
    ]);
  });
  it('reads slide text in slide order from pptx', () => {
    const slide = (t: string) => `<p:sld xmlns:p="p" xmlns:a="${A}"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    const bytes = zip({ 'ppt/slides/slide10.xml': slide('Ten'), 'ppt/slides/slide2.xml': slide('Two') });
    expect(parsePptx(bytes).map((s) => [s.n, s.paragraphs])).toEqual([[2, ['Two']], [10, ['Ten']]]);
  });
  it('reads notebook cells and outputs, without ANSI codes', () => {
    const nb = JSON.stringify({ metadata: { language_info: { name: 'python' } }, cells: [{ cell_type: 'markdown', source: ['# Hi'] }, { cell_type: 'code', execution_count: 3, source: 'print(1)', outputs: [{ output_type: 'stream', text: ['1\n'] }, { output_type: 'error', traceback: ['\u001b[31mBoom\u001b[0m'] }, { output_type: 'display_data', data: { 'image/png': 'iVBO\n' } }] }] });
    const r = parseNotebook(nb);
    expect(r.language).toBe('python');
    expect(r.cells[1]).toEqual({ type: 'code', source: 'print(1)', count: 3, outputs: [{ kind: 'text', text: '1\n' }, { kind: 'error', text: 'Boom' }, { kind: 'image', mime: 'image/png', base64: 'iVBO' }] });
    expect(() => parseNotebook('{}')).toThrow();
  });
});
