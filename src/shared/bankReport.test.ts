import { describe, expect, it } from 'vitest';
import {
  bankReportFileName,
  bankReportXlsx,
  buildBankReport,
  REPORT_PARTS,
  validateBankReportOptions,
  type BankReportOptions,
  type ReportPart,
} from './bankReport';
import { computeProject, zoneBreakdown } from './calc';
import type { ChangeOrder, Dataset, Expense, Payment, Quote, Settings, WorkArea } from './types';
import { crc32, escapeXml, excelDate, readStoredZip } from './xlsx';

const TODAY = '2026-12-13';
const audit = { createdAt: '2026-10-01T09:00:00.000Z', createdBy: '', updatedAt: '', updatedBy: '' };
const ils = (shekels: number) => shekels * 100;

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    projectName: 'שיפוץ החנות',
    totalBudget: ils(500_000),
    budgetVat: 'excl',
    reserveAmount: ils(50_000),
    vatRate: 18,
    displayBasis: 'excl',
    updatedAt: '',
    updatedBy: '',
    ...overrides,
  };
}

function area(id: string, overrides: Partial<WorkArea> = {}): WorkArea {
  return {
    ...audit,
    id,
    name: id,
    zone: 'store',
    status: 'not_started',
    progress: 0,
    estimateAmount: null,
    estimateVat: 'excl',
    selectedQuoteId: null,
    notes: null,
    sortOrder: 0,
    ...overrides,
  };
}

function quote(id: string, workAreaId: string, shekels: number, overrides: Partial<Quote> = {}): Quote {
  return {
    ...audit,
    id,
    workAreaId,
    supplierId: 's1',
    amount: ils(shekels),
    vatMode: 'excl',
    receivedDate: '2026-09-20',
    validUntil: null,
    description: null,
    status: 'open',
    ...overrides,
  };
}

function change(id: string, workAreaId: string, shekels: number, status: ChangeOrder['status']): ChangeOrder {
  return { ...audit, id, workAreaId, description: `תוספת ${id}`, amount: ils(shekels), vatMode: 'excl', date: '2026-10-15', status };
}

function payment(id: string, target: { workAreaId?: string; expenseId?: string }, shekels: number, overrides: Partial<Payment> = {}): Payment {
  return {
    ...audit,
    id,
    workAreaId: target.workAreaId ?? null,
    expenseId: target.expenseId ?? null,
    amount: ils(shekels),
    vatMode: 'excl',
    date: '2026-10-01',
    status: 'paid',
    method: 'transfer',
    reference: null,
    notes: null,
    ...overrides,
  };
}

function expense(id: string, overrides: Partial<Expense> = {}): Expense {
  return {
    ...audit,
    id,
    category: 'fee',
    description: id,
    payee: null,
    estimateAmount: null,
    estimateVat: 'exempt',
    actualAmount: null,
    actualVat: 'exempt',
    notes: null,
    ...overrides,
  };
}

/**
 * A project with each kind of figure:
 * - store: "חשמל" with a selected quote of 100,000 + an approved change of 10,000 (and a pending one),
 *   40,000 paid and 20,000 planned; "ריצוף" with an estimate of 50,000.
 * - office/warehouse: an open quote of 30,000 incl. VAT, 10,000 (11,800 incl.) paid in November.
 * - exterior: an area with no estimate.
 * - general: a permit with a final amount of 8,000, fully paid; insurance estimated at 5,000.
 */
function dataset(overrides: Partial<Settings> = {}): Dataset {
  return {
    settings: settings(overrides),
    suppliers: [
      { ...audit, id: 's1', name: 'חשמל בע"מ', contactName: null, phone: null, email: null, taxId: null, notes: null },
      { ...audit, id: 's2', name: 'בינוי ושות׳', contactName: null, phone: null, email: null, taxId: null, notes: null },
    ],
    workAreas: [
      area('a1', { name: 'חשמל', status: 'in_progress', progress: 50, selectedQuoteId: 'q1', sortOrder: 1 }),
      area('a2', { name: 'ריצוף', status: 'collecting_quotes', estimateAmount: ils(50_000), sortOrder: 2 }),
      area('a3', { name: 'בינוי', zone: 'office_warehouse', status: 'collecting_quotes', progress: 10, sortOrder: 3 }),
      area('a4', { name: 'חיפוי', zone: 'exterior', sortOrder: 4 }),
    ],
    quotes: [quote('q1', 'a1', 100_000, { description: 'לוח חשמל' }), quote('q3', 'a3', 30_000, { supplierId: 's2', vatMode: 'incl' })],
    quoteFiles: [],
    changeOrders: [change('c1', 'a1', 10_000, 'approved'), change('c2', 'a1', 5_000, 'pending')],
    expenses: [
      expense('e1', { category: 'permit', description: 'היתר', payee: 'העירייה', actualAmount: ils(8_000) }),
      expense('e2', { category: 'insurance', description: 'ביטוח', estimateAmount: ils(5_000) }),
    ],
    payments: [
      payment('p1', { workAreaId: 'a1' }, 40_000, { date: '2026-10-01', reference: '1021' }),
      payment('p2', { workAreaId: 'a1' }, 20_000, { date: '2026-12-01', status: 'planned' }),
      payment('p3', { workAreaId: 'a3' }, 11_800, { date: '2026-11-15', vatMode: 'incl' }),
      payment('p4', { expenseId: 'e1' }, 8_000, { date: '2026-09-15', vatMode: 'exempt' }),
    ],
    user: { email: 'test@example.com', logoutUrl: null, isAdmin: false },
  };
}

function options(overrides: Partial<BankReportOptions> = {}): BankReportOptions {
  return { parts: [...REPORT_PARTS], from: null, to: null, notes: '', fundingRequest: '', generatedOn: TODAY, ...overrides };
}

function report(data = dataset(), opts: Partial<BankReportOptions> = {}) {
  const s = computeProject(data, TODAY);
  return { s, r: buildBankReport(data, s, options(opts)) };
}

// ---------- Reading the Excel file back ----------

interface ParsedCell {
  v: string | number | null;
  f: string | null;
}

/** Cells of one sheet by address (A1), with their saved value and formula. */
function cells(xml: string): Map<string, ParsedCell> {
  const out = new Map<string, ParsedCell>();
  for (const m of xml.matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>(.*?)<\/c>)/g)) {
    const [, ref, attrs, inner = ''] = m;
    const f = /<f>(.*?)<\/f>/.exec(inner)?.[1] ?? null;
    const v = /<v>(.*?)<\/v>/.exec(inner)?.[1];
    const text = /<t[^>]*>(.*?)<\/t>/.exec(inner)?.[1];
    let value: string | number | null = null;
    if (text !== undefined) value = unescape(text);
    else if (v !== undefined) value = attrs.includes('t="str"') ? unescape(v) : Number(v);
    out.set(ref, { v: value, f: f && unescape(f) });
  }
  return out;
}

function unescape(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function workbook(bytes: Uint8Array) {
  const files = readStoredZip(bytes);
  const sheet = (n: number) => cells(files.get(`xl/worksheets/sheet${n}.xml`) ?? '');
  return { files, summary: sheet(1), areas: sheet(2), expenses: sheet(3) };
}

/** The address of the first cell whose text is `text`. */
function find(sheet: Map<string, ParsedCell>, text: string): string {
  for (const [ref, c] of sheet) if (c.v === text) return ref;
  throw new Error(`"${text}" not found`);
}

const rowOf = (ref: string) => Number(ref.replace(/[A-Z]+/, ''));
const at = (sheet: Map<string, ParsedCell>, col: string, row: number) => sheet.get(`${col}${row}`);
const shekels = (agorot: number) => agorot / 100;

// ---------- The model ----------

describe('bank report: figures', () => {
  it('uses the project summary as is for the whole project', () => {
    const { s, r } = report();
    expect(r.isWholeProject).toBe(true);
    expect(r.project).toMatchObject({
      budget: s.budget,
      reserve: s.reserve,
      paid: s.paid,
      committedUnpaid: s.remainingCommitted,
      uncommitted: s.remainingUncommitted,
      remaining: s.remaining,
      forecast: s.forecast,
      variance: s.variance,
      progress: s.progress,
    });
    expect(r.total).toMatchObject({
      paid: s.paid,
      committedUnpaid: s.remainingCommitted,
      uncommitted: s.remainingUncommitted,
      forecast: s.forecast,
      progress: s.progress,
      shareOfProject: 100,
    });
  });

  it('splits paid, committed-but-unpaid and not yet committed', () => {
    const { r } = report();
    const store = r.lines.find((l) => l.part === 'store')!;
    // Selected quote 100,000 + approved change 10,000 = 110,000 committed; 40,000 paid.
    expect(store.paid).toBe(ils(40_000));
    expect(store.committedUnpaid).toBe(ils(70_000));
    // The flooring estimate is not committed yet; the pending change is not in the forecast.
    expect(store.uncommitted).toBe(ils(50_000));
    expect(store.forecast).toBe(ils(160_000));
    expect(r.pendingChanges).toBe(ils(5_000));
    // Every item: paid + committed unpaid + not committed = forecast (+ any overpayment).
    for (const l of [...r.lines, r.total]) {
      expect(l.paid + l.committedUnpaid + l.uncommitted).toBe(l.forecast + l.overpaid);
    }
  });

  it('matches the zone breakdown on the dashboard', () => {
    const { s, r } = report();
    const b = zoneBreakdown(s);
    for (const z of b.zones) {
      const line = r.lines.find((l) => l.part === z.zone)!;
      expect(line).toMatchObject({
        count: z.areaCount,
        paid: z.paid,
        committedUnpaid: z.remainingCommitted,
        uncommitted: z.remainingUncommitted,
        forecast: z.forecast,
        shareOfProject: z.shareOfProject,
      });
      expect(line.progress).toBe(z.areaCount ? z.progress : null);
    }
    const general = r.lines.find((l) => l.part === 'general')!;
    expect(general).toMatchObject({ count: b.general.count, paid: b.general.paid, forecast: b.general.forecast, progress: null });
  });

  it('limits the zone figures and the details to the selected parts', () => {
    const { s, r } = report(undefined, { parts: ['store', 'general'] });
    expect(r.isWholeProject).toBe(false);
    expect(r.scopeLabel).toBe('חנות, הוצאות כלליות');
    expect(r.lines.map((l) => l.part)).toEqual(['store', 'general']);
    const store = s.areas.filter((a) => a.area.zone === 'store');
    expect(r.total.forecast).toBe(store.reduce((n, a) => n + a.forecast, 0) + s.expenses.reduce((n, e) => n + e.forecast, 0));
    // Progress of the store's areas only (general expenses have none).
    expect(r.total.progress).toBeCloseTo((50 * ils(110_000)) / ils(160_000));
    expect(r.areas.every((a) => a.part === 'store' || a.part === 'general')).toBe(true);
    expect(r.payments.map((p) => p.target)).toEqual(['היתר', 'חשמל', 'חשמל']);
    // The project block (budget, reserve) stays project-wide.
    expect(r.project.forecast).toBe(s.forecast);
  });

  it('applies the period to the payments only', () => {
    const { s, r } = report(undefined, { from: '2026-11-01', to: '2026-11-30' });
    expect(r.periodLabel).toBe('01/11/2026 – 30/11/2026');
    expect(r.payments.map((p) => p.date)).toEqual(['2026-11-15']);
    expect(r.lines.find((l) => l.part === 'office_warehouse')!.paidInPeriod).toBe(ils(10_000));
    expect(r.total.paidInPeriod).toBe(ils(10_000));
    // The state of the project is as of the report date.
    expect(r.total.paid).toBe(s.paid);
  });

  it('marks what is actual, what is committed and what is a forecast', () => {
    const { r } = report();
    expect(r.payments.map((p) => [p.statusLabel, p.kind])).toEqual([
      ['שולם', 'actual'],
      ['שולם', 'actual'],
      ['שולם', 'actual'],
      ['מתוכנן', 'forecast'],
    ]);
    expect(r.expenses.map((e) => [e.description, e.kind])).toEqual([
      ['היתר', 'commitment'],
      ['ביטוח', 'forecast'],
    ]);
    expect(r.contracts).toEqual([
      expect.objectContaining({ area: 'חשמל', supplier: 'חשמל בע"מ', amount: ils(100_000), description: 'לוח חשמל' }),
    ]);
    expect(r.changes).toEqual([expect.objectContaining({ description: 'תוספת c1', amount: ils(10_000) })]);
  });

  it('shows every amount on the project VAT basis', () => {
    const excl = report().r;
    const { s, r } = report(dataset({ displayBasis: 'incl' }));
    expect(r.basisNote).toBe('כל הסכומים בדוח כולל מע"מ (שיעור מע"מ 18%), לפי הגדרת הפרויקט');
    expect(excl.basisNote).toContain('לפני מע"מ');
    expect(r.total.forecast).toBe(s.forecast);
    expect(r.total.paid).toBe(s.paid);
    // A payment entered before VAT is shown with VAT; one entered with VAT is shown as is.
    expect(r.payments.find((p) => p.date === '2026-10-01')!.amount).toBe(ils(47_200));
    expect(r.payments.find((p) => p.date === '2026-11-15')!.amount).toBe(ils(11_800));
    expect(excl.payments.find((p) => p.date === '2026-11-15')!.amount).toBe(ils(10_000));
    // Exempt amounts are the same on both bases.
    expect(r.expenses[0].amount).toBe(excl.expenses[0].amount);
  });

  it('checks the options', () => {
    expect(validateBankReportOptions({ parts: [], from: null, to: null })).toMatch(/לבחור/);
    expect(validateBankReportOptions({ parts: ['store'], from: '2026-12-01', to: '2026-11-01' })).toMatch(/מאוחר/);
    expect(validateBankReportOptions({ parts: ['store'], from: '2026-11-01', to: '2026-11-01' })).toBeNull();
  });

  it('names the file after the project and the date', () => {
    const { r } = report(dataset({ projectName: 'שיפוץ "החנות" / בית דגן' }));
    expect(bankReportFileName(r)).toBe('דוח לבנק - שיפוץ החנות בית דגן - 13-12-2026.xlsx');
  });
});

// ---------- The Excel file ----------

describe('bank report: Excel file', () => {
  it('is a right-to-left workbook with a summary and detail sheets', () => {
    const { r } = report();
    const { files } = workbook(bankReportXlsx(r));
    expect(files.get('xl/workbook.xml')).toContain('<sheet name="סיכום"');
    expect(files.get('xl/workbook.xml')).toContain('<sheet name="פירוט לפי תחום"');
    expect(files.get('xl/workbook.xml')).toContain('<sheet name="פירוט הוצאות"');
    for (const n of [1, 2, 3]) expect(files.get(`xl/worksheets/sheet${n}.xml`)).toContain('rightToLeft="1"');
    expect(files.get('xl/styles.xml')).toContain('formatCode="#,##0 &quot;₪&quot;');
    expect(files.get('xl/styles.xml')).toContain('formatCode="dd/mm/yyyy"');
  });

  it('states the VAT basis and explains actual vs. forecast', () => {
    const { r } = report(dataset({ displayBasis: 'incl' }));
    const { summary, expenses } = workbook(bankReportXlsx(r));
    const texts = [...summary.values()].map((c) => c.v);
    expect(texts).toContain('כל הסכומים בדוח כולל מע"מ (שיעור מע"מ 18%), לפי הגדרת הפרויקט');
    expect(texts).toContain('בפועל: תשלומים שבוצעו');
    expect(texts).toContain('תחזית: הערכה שעשויה להשתנות');
    expect([...expenses.values()].map((c) => c.v)).toContain('כל הסכומים בדוח כולל מע"מ (שיעור מע"מ 18%), לפי הגדרת הפרויקט');
  });

  it('has the same totals as the app, as values and as formulas', () => {
    for (const parts of [[...REPORT_PARTS], ['store', 'exterior']] as ReportPart[][]) {
      const { r } = report(undefined, { parts, from: '2026-10-01', to: '2026-12-31' });
      const { summary } = workbook(bankReportXlsx(r));

      // Project block.
      const kv = (label: string) => at(summary, 'D', rowOf(find(summary, label)))!;
      expect(kv('תקציב כולל').v).toBe(shekels(r.project.budget));
      expect(kv('שולם עד היום').v).toBe(shekels(r.project.paid));
      expect(kv('התחייבויות שאושרו וטרם שולמו').v).toBe(shekels(r.project.committedUnpaid));
      expect(kv('עבודות שטרם נסגרו (הערכה)').v).toBe(shekels(r.project.uncommitted));
      expect(kv('סה"כ נותר לתשלום עד סיום השיפוץ').v).toBe(shekels(r.project.remaining));
      expect(kv('תחזית עלות סופית').v).toBe(shekels(r.project.forecast));
      expect(kv('אחוז התקדמות כולל').v).toBeCloseTo(r.project.progress / 100);

      // Zone table: one row per part, then a total row whose formulas add them up.
      const totalRow = rowOf(find(summary, r.total.label));
      const firstRow = totalRow - r.lines.length;
      r.lines.forEach((l, i) => {
        const row = firstRow + i;
        expect(at(summary, 'A', row)!.v).toBe(l.label);
        expect(at(summary, 'D', row)!.v).toBe(shekels(l.paid));
        expect(at(summary, 'E', row)!.v).toBe(shekels(l.committedUnpaid));
        expect(at(summary, 'F', row)!.v).toBe(shekels(l.uncommitted));
        expect(at(summary, 'G', row)!.v).toBe(shekels(l.forecast));
        expect(at(summary, 'I', row)!.v).toBe(shekels(l.paidInPeriod));
      });
      const cols = { D: 'paid', E: 'committedUnpaid', F: 'uncommitted', G: 'forecast', I: 'paidInPeriod' } as const;
      for (const [col, key] of Object.entries(cols)) {
        const cell = at(summary, col, totalRow)!;
        expect(cell.f).toBe(`SUM(${col}${firstRow}:${col}${totalRow - 1})`);
        expect(cell.v).toBeCloseTo(shekels(r.total[key]), 6);
        // The formula's saved value is the sum of the rows above it.
        const rows = r.lines.map((_, i) => Number(at(summary, col, firstRow + i)!.v));
        expect(rows.reduce((a, b) => a + b, 0)).toBeCloseTo(Number(cell.v), 6);
      }
    }
  });

  it('adds up the detail sheets to the same totals', () => {
    const { r } = report();
    const { areas, expenses } = workbook(bankReportXlsx(r));
    const grand = rowOf(find(areas, 'כל הפרויקט'));
    expect(at(areas, 'F', grand)!.v).toBeCloseTo(shekels(r.total.paid), 6);
    expect(at(areas, 'G', grand)!.v).toBeCloseTo(shekels(r.total.committedUnpaid), 6);
    expect(at(areas, 'H', grand)!.v).toBeCloseTo(shekels(r.total.uncommitted), 6);
    expect(at(areas, 'I', grand)!.v).toBeCloseTo(shekels(r.total.forecast), 6);
    expect(at(areas, 'I', grand)!.f).toMatch(/^I\d+\+I\d+\+I\d+\+I\d+$/);

    const paidRow = rowOf(find(expenses, 'סה"כ שולם'));
    expect(at(expenses, 'F', paidRow)!.v).toBe(shekels(r.total.paid));
    expect(at(expenses, 'F', paidRow)!.f).toMatch(/^SUMIF\(G\d+:G\d+,"שולם",F\d+:F\d+\)$/);
    const plannedRow = rowOf(find(expenses, 'סה"כ תשלומים מתוכננים'));
    expect(at(expenses, 'F', plannedRow)!.v).toBe(20_000);
    expect(at(expenses, 'F', rowOf(find(expenses, 'סה"כ הצעות שנבחרו')))!.v).toBe(100_000);
    expect(at(expenses, 'F', rowOf(find(expenses, 'סה"כ תוספות שאושרו')))!.v).toBe(10_000);
    // Dates are real dates (Excel serial numbers), shown as dd/mm/yyyy.
    expect(at(expenses, 'A', paidRow - 4)!.v).toBe(excelDate('2026-09-15'));
  });

  it('includes the notes and the explanation of the request', () => {
    const { r } = report(undefined, { notes: 'שלב ב׳ יסתיים בינואר', fundingRequest: 'מבוקשת הלוואה של 150,000 ₪ <להשלמה>' });
    const texts = [...workbook(bankReportXlsx(r)).summary.values()].map((c) => c.v);
    expect(texts).toContain('שלב ב׳ יסתיים בינואר');
    expect(texts).toContain('מבוקשת הלוואה של 150,000 ₪ <להשלמה>');
  });
});

describe('xlsx writer', () => {
  it('computes the zip checksum', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('stores dates as Excel serial numbers', () => {
    expect(excelDate('1900-03-01')).toBe(61);
    expect(excelDate('2026-12-13')).toBe(46369);
  });

  it('escapes text and drops characters XML does not allow', () => {
    expect(escapeXml('a & b <c> "d"\u0001')).toBe('a &amp; b &lt;c&gt; &quot;d&quot;');
  });
});
