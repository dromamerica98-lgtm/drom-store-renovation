/**
 * A small writer for Excel (.xlsx) files, with no dependencies, so it runs in the browser, in the
 * Worker and in tests. It covers what the reports need: several sheets, right-to-left layout,
 * text, numbers, dates, formulas (saved together with their value, so viewers that do not
 * recalculate — phones, previews — still show the numbers), styles, merged cells, column widths,
 * frozen rows and a print layout. The parts of the file are stored in a zip without compression.
 */

export interface CellStyle {
  bold?: boolean;
  italic?: boolean;
  /** Points. Default 11. */
  size?: number;
  /** Text color, RRGGBB. */
  color?: string;
  /** Background color, RRGGBB. */
  fill?: string;
  /** Excel number format, e.g. '#,##0' or 'dd/mm/yyyy'. */
  numFmt?: string;
  border?: 'thin' | 'total';
  wrap?: boolean;
  align?: 'right' | 'center' | 'left';
  valign?: 'top' | 'center';
  /**
   * The text reads right to left (Excel's reading order). Set on every text cell of a
   * right-to-left sheet, so a viewer does not guess the direction from the text and move
   * a trailing "₪" or number to the other end of a Hebrew sentence.
   */
  rtl?: boolean;
}

export interface Cell {
  /** Text or number. Dates are numbers (see excelDate) with a date numFmt. */
  v?: string | number | null;
  /** A formula without the leading "=". `v` is saved as its current value. */
  f?: string;
  s?: CellStyle;
}

export interface SheetSpec {
  name: string;
  /** Rows from the top; null or a missing cell leaves the cell empty. */
  rows: (Cell | null | undefined)[][];
  /** Column widths in characters, from column A. */
  cols?: number[];
  /** Ranges such as "A1:H1". */
  merges?: string[];
  /** Row heights in points, by 0-based row index. */
  rowHeights?: Record<number, number>;
  rightToLeft?: boolean;
  /** Rows kept visible when scrolling. */
  freezeRows?: number;
  landscape?: boolean;
  /** Rows repeated at the top of each printed page, e.g. "4:5". */
  printTitleRows?: string;
}

export interface WorkbookProps {
  title?: string;
  creator?: string;
  /** ISO timestamp. */
  created?: string;
}

/** Days since 1899-12-30, as Excel stores dates. `iso` is YYYY-MM-DD. */
export function excelDate(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000);
}

/** Column letters for a 0-based index: 0 → A, 26 → AA. */
export function colName(index: number): string {
  let n = index + 1;
  let name = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    name = String.fromCharCode(65 + r) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/** Cell address for a 0-based row and column: (0, 0) → A1. */
export function cellRef(row: number, col: number): string {
  return `${colName(col)}${row + 1}`;
}

export function buildXlsx(sheets: SheetSpec[], props: WorkbookProps = {}): Uint8Array {
  if (!sheets.length) throw new Error('A workbook needs at least one sheet');
  const styles = new StyleTable();
  const sheetXml = sheets.map((sheet, i) => worksheetXml(sheet, i === 0, styles));
  const enc = new TextEncoder();
  const files: [string, string][] = [
    ['[Content_Types].xml', contentTypesXml(sheets.length)],
    ['_rels/.rels', ROOT_RELS],
    ['docProps/core.xml', coreXml(props)],
    ['docProps/app.xml', appXml(sheets)],
    ['xl/workbook.xml', workbookXml(sheets)],
    ['xl/_rels/workbook.xml.rels', workbookRelsXml(sheets.length)],
    ['xl/styles.xml', styles.xml()],
    ...sheetXml.map((xml, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, xml]),
  ];
  return zipStore(files.map(([name, xml]) => ({ name, data: enc.encode(xml) })));
}

// ---------- XML parts ----------

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** Escapes text for XML and drops control characters that XML does not allow. */
export function escapeXml(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sheetName(name: string): string {
  // Excel: at most 31 characters, none of : \ / ? * [ ].
  return name.replace(/[:\\/?*[\]]/g, ' ').slice(0, 31);
}

function worksheetXml(sheet: SheetSpec, selected: boolean, styles: StyleTable): string {
  const width = Math.max(1, ...sheet.rows.map((r) => r.length), sheet.cols?.length ?? 0);
  const height = Math.max(1, sheet.rows.length);
  const parts: string[] = [];
  parts.push(`${XML_HEAD}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`);
  parts.push('<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>');
  parts.push(`<dimension ref="A1:${cellRef(height - 1, width - 1)}"/>`);

  const view = [`<sheetView workbookViewId="0"`, sheet.rightToLeft ? ' rightToLeft="1"' : '', selected ? ' tabSelected="1"' : '', '>'];
  if (sheet.freezeRows) {
    const top = cellRef(sheet.freezeRows, 0);
    view.push(`<pane ySplit="${sheet.freezeRows}" topLeftCell="${top}" activePane="bottomLeft" state="frozen"/>`);
    view.push(`<selection pane="bottomLeft" activeCell="${top}" sqref="${top}"/>`);
  }
  view.push('</sheetView>');
  parts.push(`<sheetViews>${view.join('')}</sheetViews>`);
  parts.push('<sheetFormatPr defaultRowHeight="15"/>');

  if (sheet.cols?.length) {
    parts.push('<cols>');
    sheet.cols.forEach((w, i) => parts.push(`<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`));
    parts.push('</cols>');
  }

  parts.push('<sheetData>');
  sheet.rows.forEach((row, r) => {
    const ht = sheet.rowHeights?.[r];
    const cells: string[] = [];
    row.forEach((cell, c) => {
      if (!cell) return;
      const xml = cellXml(cell, cellRef(r, c), styles, Boolean(sheet.rightToLeft));
      if (xml) cells.push(xml);
    });
    if (!cells.length && ht === undefined) return;
    parts.push(`<row r="${r + 1}"${ht !== undefined ? ` ht="${ht}" customHeight="1"` : ''}>${cells.join('')}</row>`);
  });
  parts.push('</sheetData>');

  if (sheet.merges?.length) {
    parts.push(`<mergeCells count="${sheet.merges.length}">`);
    for (const m of sheet.merges) parts.push(`<mergeCell ref="${m}"/>`);
    parts.push('</mergeCells>');
  }
  parts.push('<printOptions horizontalCentered="1"/>');
  parts.push('<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.6" header="0.3" footer="0.3"/>');
  parts.push(`<pageSetup paperSize="9" orientation="${sheet.landscape ? 'landscape' : 'portrait'}" fitToWidth="1" fitToHeight="0"/>`);
  parts.push('<headerFooter><oddFooter>&amp;C&amp;P / &amp;N</oddFooter></headerFooter>');
  parts.push('</worksheet>');
  return parts.join('');
}

function cellXml(cell: Cell, ref: string, styles: StyleTable, rightToLeft: boolean): string | null {
  const style = rightToLeft && typeof cell.v === 'string' && cell.v !== '' ? { ...cell.s, rtl: true } : cell.s;
  const s = style ? styles.id(style) : 0;
  const sAttr = s ? ` s="${s}"` : '';
  const v = cell.v;
  if (cell.f) {
    const f = `<f>${escapeXml(cell.f)}</f>`;
    if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${sAttr}>${f}<v>${num(v)}</v></c>`;
    if (typeof v === 'string') return `<c r="${ref}"${sAttr} t="str">${f}<v>${escapeXml(v)}</v></c>`;
    return `<c r="${ref}"${sAttr}>${f}</c>`;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${sAttr}><v>${num(v)}</v></c>`;
  if (typeof v === 'string' && v !== '') {
    return `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${escapeXml(v)}</t></is></c>`;
  }
  // Empty but styled (borders, fills): keep the style.
  return s ? `<c r="${ref}"${sAttr}/>` : null;
}

/** Numbers as Excel expects them: no exponent for ordinary amounts, at most 10 decimals. */
function num(v: number): string {
  return String(Math.round(v * 1e10) / 1e10);
}

function workbookXml(sheets: SheetSpec[]): string {
  const names: string[] = [];
  const sheetEls = sheets.map((s, i) => {
    if (s.printTitleRows) {
      const [a, b] = s.printTitleRows.split(':');
      names.push(`<definedName name="_xlnm.Print_Titles" localSheetId="${i}">'${escapeXml(sheetName(s.name).replace(/'/g, "''"))}'!$${a}:$${b}</definedName>`);
    }
    return `<sheet name="${escapeXml(sheetName(s.name))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`;
  });
  return (
    `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
    '<workbookPr/>' +
    `<bookViews><workbookView activeTab="0"/></bookViews>` +
    `<sheets>${sheetEls.join('')}</sheets>` +
    (names.length ? `<definedNames>${names.join('')}</definedNames>` : '') +
    // Recalculate formulas when the file is opened in Excel; the saved values are already correct.
    '<calcPr calcId="191029" fullCalcOnLoad="1"/>' +
    '</workbook>'
  );
}

function workbookRelsXml(count: number): string {
  const rels = Array.from(
    { length: count },
    (_, i) =>
      `<Relationship Id="rId${i + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
  );
  rels.push(`<Relationship Id="rId${count + 1}" Type="${NS_REL}/styles" Target="styles.xml"/>`);
  return `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`;
}

function contentTypesXml(count: number): string {
  const sheets = Array.from(
    { length: count },
    (_, i) =>
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
  ).join('');
  return (
    `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    sheets +
    '</Types>'
  );
}

const ROOT_RELS =
  `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/>` +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
  `<Relationship Id="rId3" Type="${NS_REL}/extended-properties" Target="docProps/app.xml"/>` +
  '</Relationships>';

function coreXml(props: WorkbookProps): string {
  const created = props.created ?? new Date().toISOString();
  const when = created.replace(/\.\d+Z$/, 'Z');
  return (
    `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    (props.title ? `<dc:title>${escapeXml(props.title)}</dc:title>` : '') +
    (props.creator ? `<dc:creator>${escapeXml(props.creator)}</dc:creator>` : '') +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${when}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${when}</dcterms:modified>` +
    '</cp:coreProperties>'
  );
}

function appXml(sheets: SheetSpec[]): string {
  const names = sheets.map((s) => `<vt:lpstr>${escapeXml(sheetName(s.name))}</vt:lpstr>`).join('');
  return (
    `${XML_HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ` +
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
    '<Application>תקציב שיפוץ החנות</Application>' +
    `<HeadingPairs><vt:vector size="2" baseType="variant"><vt:variant><vt:lpstr>Worksheets</vt:lpstr></vt:variant><vt:variant><vt:i4>${sheets.length}</vt:i4></vt:variant></vt:vector></HeadingPairs>` +
    `<TitlesOfParts><vt:vector size="${sheets.length}" baseType="lpstr">${names}</vt:vector></TitlesOfParts>` +
    '</Properties>'
  );
}

// ---------- Styles ----------

/** Collects the distinct styles used by the cells and writes styles.xml. Index 0 is the default. */
class StyleTable {
  private fonts = ['<font><sz val="11"/><name val="Arial"/><family val="2"/></font>'];
  private fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
  private borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
  private numFmts: string[] = [];
  private xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
  private byKey = new Map<string, number>();

  id(style: CellStyle): number {
    const key = JSON.stringify([
      style.bold, style.italic, style.size, style.color, style.fill, style.numFmt, style.border, style.wrap, style.align, style.valign, style.rtl,
    ]);
    const known = this.byKey.get(key);
    if (known !== undefined) return known;

    const fontId = this.add(
      this.fonts,
      `<font>${style.bold ? '<b/>' : ''}${style.italic ? '<i/>' : ''}<sz val="${style.size ?? 11}"/>` +
        `${style.color ? `<color rgb="FF${style.color}"/>` : ''}<name val="Arial"/><family val="2"/></font>`,
    );
    const fillId = style.fill
      ? this.add(this.fills, `<fill><patternFill patternType="solid"><fgColor rgb="FF${style.fill}"/><bgColor indexed="64"/></patternFill></fill>`)
      : 0;
    const borderId = style.border
      ? this.add(
          this.borders,
          style.border === 'total'
            ? '<border><left style="thin"><color rgb="FFBFC8C4"/></left><right style="thin"><color rgb="FFBFC8C4"/></right>' +
                '<top style="medium"><color rgb="FF1F4E3D"/></top><bottom style="medium"><color rgb="FF1F4E3D"/></bottom><diagonal/></border>'
            : '<border><left style="thin"><color rgb="FFBFC8C4"/></left><right style="thin"><color rgb="FFBFC8C4"/></right>' +
                '<top style="thin"><color rgb="FFBFC8C4"/></top><bottom style="thin"><color rgb="FFBFC8C4"/></bottom><diagonal/></border>',
        )
      : 0;
    let numFmtId = 0;
    if (style.numFmt) {
      const i = this.numFmts.indexOf(style.numFmt);
      numFmtId = 164 + (i >= 0 ? i : this.numFmts.push(style.numFmt) - 1);
    }
    const align =
      style.wrap || style.align || style.valign || style.rtl
        ? `<alignment${style.align ? ` horizontal="${style.align}"` : ''}${style.valign ? ` vertical="${style.valign}"` : ''}` +
          `${style.wrap ? ' wrapText="1"' : ''}${style.rtl ? ' readingOrder="2"' : ''}/>`
        : '';
    const xf =
      `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"` +
      `${numFmtId ? ' applyNumberFormat="1"' : ''}${fontId ? ' applyFont="1"' : ''}${fillId ? ' applyFill="1"' : ''}` +
      `${borderId ? ' applyBorder="1"' : ''}${align ? ' applyAlignment="1">' + align + '</xf>' : '/>'}`;
    const id = this.xfs.push(xf) - 1;
    this.byKey.set(key, id);
    return id;
  }

  private add(list: string[], xml: string): number {
    const i = list.indexOf(xml);
    return i >= 0 ? i : list.push(xml) - 1;
  }

  xml(): string {
    const fmts = this.numFmts.length
      ? `<numFmts count="${this.numFmts.length}">${this.numFmts
          .map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${escapeXml(f)}"/>`)
          .join('')}</numFmts>`
      : '';
    return (
      `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">${fmts}` +
      `<fonts count="${this.fonts.length}">${this.fonts.join('')}</fonts>` +
      `<fills count="${this.fills.length}">${this.fills.join('')}</fills>` +
      `<borders count="${this.borders.length}">${this.borders.join('')}</borders>` +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      `<cellXfs count="${this.xfs.length}">${this.xfs.join('')}</cellXfs>` +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>'
    );
  }
}

// ---------- Zip (stored, no compression) ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipStore(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  // A fixed date (1 Jan 2026) keeps the output the same for the same input.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const file of files) {
    const name = enc.encode(file.name);
    const crc = crc32(file.data);
    const size = file.data.length;
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 0x0800, true); // names are UTF-8
    header.setUint16(8, 0, true); // stored
    header.setUint16(10, dosTime, true);
    header.setUint16(12, dosDate, true);
    header.setUint32(14, crc, true);
    header.setUint32(18, size, true);
    header.setUint32(22, size, true);
    header.setUint16(26, name.length, true);
    header.setUint16(28, 0, true);
    local.push(new Uint8Array(header.buffer), name, file.data);

    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint16(10, 0, true);
    dir.setUint16(12, dosTime, true);
    dir.setUint16(14, dosDate, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, size, true);
    dir.setUint32(24, size, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    central.push(new Uint8Array(dir.buffer), name);
    offset += 30 + name.length + size;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const parts = [...local, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Reads a zip written by this module (stored entries only). For tests. */
export function readStoredZip(bytes: Uint8Array): Map<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  const out = new Map<string, string>();
  let at = 0;
  while (at + 4 <= bytes.length && view.getUint32(at, true) === 0x04034b50) {
    const method = view.getUint16(at + 8, true);
    const size = view.getUint32(at + 18, true);
    const nameLen = view.getUint16(at + 26, true);
    const extraLen = view.getUint16(at + 28, true);
    const name = dec.decode(bytes.subarray(at + 30, at + 30 + nameLen));
    const start = at + 30 + nameLen + extraLen;
    if (method !== 0) throw new Error(`Compressed entry: ${name}`);
    out.set(name, dec.decode(bytes.subarray(start, start + size)));
    at = start + size;
  }
  return out;
}
