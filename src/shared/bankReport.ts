/**
 * Financial progress report for the lending bank: a summary and the detailed figures, exported
 * as an Excel file. Every number comes from the app's own calculations (computeProject and
 * zoneBreakdown) on the project's display basis, so the report always matches the screens.
 *
 * Three kinds of figures are kept apart, both in the model and in the file:
 *  - actual (בפועל): payments that were made;
 *  - commitment (התחייבות): selected quotes, approved change orders and final expense amounts
 *    that are not yet paid;
 *  - forecast (תחזית): estimates for work that is not yet contracted, and planned payments.
 */
import { formatDate, weightedProgress, zoneBreakdown, type AreaCalc, type ExpenseCalc, type ProjectSummary } from './calc';
import {
  AREA_FORECAST_SOURCE_LABELS,
  AREA_STATUS_LABELS,
  EXPENSE_CATEGORY_LABELS,
  EXPENSE_FORECAST_SOURCE_LABELS,
  PAYMENT_METHOD_LABELS,
  PAYMENT_STATUS_LABELS,
  VAT_BASIS_LABELS,
  ZONE_LABELS,
  ZONE_ORDER,
  areaDisplayNames,
} from './labels';
import { formatILS as formatILSWithMarks } from './money';
import type { Dataset, Payment, PaymentStatus, VatBasis, Zone } from './types';
import { toBasis } from './vat';
import { buildXlsx, cellRef, excelDate, type Cell, type CellStyle, type SheetSpec } from './xlsx';

// ---------- Options ----------

/** A part of the report: one of the zones, or the project-wide general expenses. */
export type ReportPart = Zone | 'general';

export const REPORT_PARTS: ReportPart[] = [...ZONE_ORDER, 'general'];

export const REPORT_PART_LABELS: Record<ReportPart, string> = { ...ZONE_LABELS, general: 'הוצאות כלליות' };

export interface BankReportOptions {
  /** Zones (and general expenses) to include. All four: the whole project. */
  parts: ReportPart[];
  /** Period of the payments listed, YYYY-MM-DD, inclusive. null: no limit. */
  from: string | null;
  to: string | null;
  /** Free text shown in the report. */
  notes: string;
  /** Short explanation of the request for additional financing. */
  fundingRequest: string;
  /** The day the report is produced, YYYY-MM-DD. */
  generatedOn: string;
}

/** Returns a message for invalid options, or null. */
export function validateBankReportOptions(o: Pick<BankReportOptions, 'parts' | 'from' | 'to'>): string | null {
  if (!o.parts.length) return 'יש לבחור לפחות אזור אחד או את ההוצאות הכלליות';
  if (o.from && o.to && o.from > o.to) return 'תאריך ההתחלה של התקופה מאוחר מתאריך הסיום';
  return null;
}

// ---------- Model ----------

export type DataKind = 'actual' | 'commitment' | 'forecast';

export const DATA_KIND_LABELS: Record<DataKind, string> = {
  actual: 'בפועל',
  commitment: 'התחייבות',
  forecast: 'תחזית',
};

/** Money of a group of items, agorot on the display basis. */
export interface ReportTotals {
  /** Paid so far (actual). */
  paid: number;
  /** Committed (selected quotes, approved changes, final expense amounts) and not yet paid. */
  committedUnpaid: number;
  /** Expected cost of what is not yet committed (estimates). */
  uncommitted: number;
  /** Final expected cost. */
  forecast: number;
  /** Paid beyond the forecast (kept apart so it never hides a balance elsewhere). */
  overpaid: number;
  /** Paid within the report's period. */
  paidInPeriod: number;
}

export interface ReportPartLine extends ReportTotals {
  part: ReportPart;
  label: string;
  /** Work areas, or general expense items. */
  count: number;
  /** Weighted progress 0–100; null for general expenses or a zone without areas. */
  progress: number | null;
  /** Share of the whole project's forecast, 0–100. */
  shareOfProject: number;
}

export interface ReportAreaLine extends ReportTotals {
  part: ReportPart;
  partLabel: string;
  name: string;
  supplier: string;
  status: string;
  /** 0–100; null for general expenses. */
  progress: number | null;
  forecastSource: string;
}

export interface ReportPaymentLine {
  date: string;
  partLabel: string;
  target: string;
  payee: string;
  method: string;
  reference: string;
  notes: string;
  amount: number;
  status: PaymentStatus;
  statusLabel: string;
  kind: DataKind;
}

export interface ReportContractLine {
  date: string | null;
  partLabel: string;
  area: string;
  supplier: string;
  description: string;
  amount: number;
  areaStatus: string;
}

export interface ReportChangeLine {
  date: string | null;
  partLabel: string;
  area: string;
  supplier: string;
  description: string;
  amount: number;
}

export interface ReportExpenseLine {
  category: string;
  description: string;
  payee: string;
  amount: number;
  source: string;
  kind: DataKind;
  paid: number;
  notes: string;
}

export interface BankReport {
  projectName: string;
  generatedOn: string;
  basis: VatBasis;
  vatRate: number;
  /** "כל הסכומים בדוח לפני מע"מ (שיעור מע"מ 18%)" */
  basisNote: string;
  parts: ReportPart[];
  isWholeProject: boolean;
  scopeLabel: string;
  from: string | null;
  to: string | null;
  periodLabel: string;
  hasPeriod: boolean;
  /** The whole project, as on the dashboard (budget and reserve are project-wide). */
  project: {
    budget: number;
    reserve: number;
    reserveUsed: number;
    reserveRemaining: number;
    paid: number;
    committedUnpaid: number;
    uncommitted: number;
    remaining: number;
    forecast: number;
    overpaid: number;
    variance: number;
    progress: number;
  };
  lines: ReportPartLine[];
  /** The selected parts together. Equals the project figures when the whole project is selected. */
  total: Omit<ReportPartLine, 'part'>;
  areas: ReportAreaLine[];
  payments: ReportPaymentLine[];
  contracts: ReportContractLine[];
  changes: ReportChangeLine[];
  expenses: ReportExpenseLine[];
  /** Change orders in the selected zones that wait for approval (not in the forecast). */
  pendingChanges: number;
  notes: string;
  fundingRequest: string;
}

/** "60,000 ₪" for text inside the file, without the direction marks the screen format adds. */
function formatILS(agorot: number): string {
  return formatILSWithMarks(agorot).replace(/[\u200e\u200f]/g, '').replace(/\u00a0/g, ' ');
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

function inPeriod(date: string, from: string | null, to: string | null): boolean {
  return (!from || date >= from) && (!to || date <= to);
}

export function periodLabel(from: string | null, to: string | null): string {
  if (from && to) return `${formatDate(from)} – ${formatDate(to)}`;
  if (from) return `מ־${formatDate(from)}`;
  if (to) return `עד ${formatDate(to)}`;
  return 'כל התקופה';
}

/** Builds the report from the data and the project summary the app already computed. */
export function buildBankReport(data: Dataset, s: ProjectSummary, options: BankReportOptions): BankReport {
  const { settings } = data;
  const norm = (p: Pick<Payment, 'amount' | 'vatMode'>) => toBasis(p.amount, p.vatMode, settings.displayBasis, settings.vatRate);
  const parts = REPORT_PARTS.filter((p) => options.parts.includes(p));
  const isWholeProject = parts.length === REPORT_PARTS.length;
  const zones = new Set(parts.filter((p): p is Zone => p !== 'general'));
  const withGeneral = parts.includes('general');
  const { from, to } = options;
  const hasPeriod = Boolean(from || to);

  const names = areaDisplayNames(data.workAreas);
  const suppliers = new Map(data.suppliers.map((x) => [x.id, x.name]));
  const areaById = new Map(s.areas.map((a) => [a.area.id, a]));
  const expenseById = new Map(s.expenses.map((e) => [e.expense.id, e]));
  const supplierOf = (a: AreaCalc) => (a.selectedQuote ? (suppliers.get(a.selectedQuote.supplierId) ?? '') : '');
  const partOf = (p: Payment): ReportPart | null => {
    if (p.workAreaId) return areaById.get(p.workAreaId)?.area.zone ?? null;
    return p.expenseId ? 'general' : null;
  };

  /** Paid within the period, for the work areas and expenses with these ids. */
  const periodPaid = (ids: Set<string>) => {
    return sum(
      data.payments
        .filter((p) => p.status === 'paid' && inPeriod(p.date, from, to) && ids.has((p.workAreaId ?? p.expenseId) as string))
        .map(norm),
    );
  };

  const totalsOf = (items: (AreaCalc | ExpenseCalc)[]): ReportTotals => ({
    paid: sum(items.map((i) => i.paid)),
    committedUnpaid: sum(items.map((i) => i.remainingCommitted)),
    uncommitted: sum(items.map((i) => i.remainingUncommitted)),
    forecast: sum(items.map((i) => i.forecast)),
    overpaid: sum(items.map((i) => i.overpaid)),
    paidInPeriod: periodPaid(new Set(items.map((i) => ('area' in i ? i.area.id : i.expense.id)))),
  });

  // Per part, from the same zone breakdown the dashboard shows.
  const breakdown = zoneBreakdown(s);
  const lines: ReportPartLine[] = parts.map((part) => {
    if (part === 'general') {
      return {
        part,
        label: REPORT_PART_LABELS.general,
        count: breakdown.general.count,
        progress: null,
        shareOfProject: breakdown.general.shareOfProject,
        ...totalsOf(s.expenses),
      };
    }
    const z = breakdown.zones.find((x) => x.zone === part)!;
    return {
      part,
      label: ZONE_LABELS[part],
      count: z.areaCount,
      progress: z.areaCount ? z.progress : null,
      shareOfProject: z.shareOfProject,
      ...totalsOf(s.areas.filter((a) => a.area.zone === part)),
    };
  });

  const scopeAreas = s.areas.filter((a) => zones.has(a.area.zone));
  const scopeItems: (AreaCalc | ExpenseCalc)[] = [...scopeAreas, ...(withGeneral ? s.expenses : [])];
  const scopeTotals = totalsOf(scopeItems);
  const total: Omit<ReportPartLine, 'part'> = {
    label: isWholeProject ? 'כל הפרויקט' : lines.length === 1 ? `סה"כ ${lines[0].label}` : 'סה"כ החלקים שנבחרו',
    count: sum(lines.map((l) => l.count)),
    progress: isWholeProject ? s.progress : scopeAreas.length ? weightedProgress(scopeAreas) : null,
    shareOfProject: s.forecast > 0 ? (scopeTotals.forecast / s.forecast) * 100 : 0,
    ...scopeTotals,
  };

  const areas: ReportAreaLine[] = [
    ...ZONE_ORDER.filter((z) => zones.has(z)).flatMap((z) =>
      s.areas
        .filter((a) => a.area.zone === z)
        .map((a) => ({
          part: z as ReportPart,
          partLabel: ZONE_LABELS[z],
          name: names.get(a.area.id) ?? a.area.name,
          supplier: supplierOf(a),
          status: AREA_STATUS_LABELS[a.area.status],
          progress: a.area.progress,
          forecastSource: AREA_FORECAST_SOURCE_LABELS[a.forecastSource],
          ...totalsOf([a]),
        })),
    ),
    ...(withGeneral
      ? s.expenses.map((e) => ({
          part: 'general' as ReportPart,
          partLabel: REPORT_PART_LABELS.general,
          name: `${EXPENSE_CATEGORY_LABELS[e.expense.category]}: ${e.expense.description}`,
          supplier: e.expense.payee ?? '',
          status: '',
          progress: null,
          forecastSource: EXPENSE_FORECAST_SOURCE_LABELS[e.forecastSource],
          ...totalsOf([e]),
        }))
      : []),
  ];

  const payments: ReportPaymentLine[] = data.payments
    .filter((p) => {
      const part = partOf(p);
      return part !== null && parts.includes(part) && inPeriod(p.date, from, to);
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt))
    .map((p) => {
      const area = p.workAreaId ? areaById.get(p.workAreaId) : undefined;
      const expense = p.expenseId ? expenseById.get(p.expenseId) : undefined;
      return {
        date: p.date,
        partLabel: REPORT_PART_LABELS[partOf(p) as ReportPart],
        target: area ? (names.get(area.area.id) ?? area.area.name) : (expense?.expense.description ?? ''),
        payee: area ? supplierOf(area) : (expense?.expense.payee ?? ''),
        method: p.method ? PAYMENT_METHOD_LABELS[p.method] : '',
        reference: p.reference ?? '',
        notes: p.notes ?? '',
        amount: norm(p),
        status: p.status,
        statusLabel: PAYMENT_STATUS_LABELS[p.status],
        kind: p.status === 'paid' ? 'actual' : 'forecast',
      };
    });

  const contracts: ReportContractLine[] = scopeAreas
    .filter((a) => a.selectedQuote)
    .map((a) => ({
      date: a.selectedQuote!.receivedDate,
      partLabel: ZONE_LABELS[a.area.zone],
      area: names.get(a.area.id) ?? a.area.name,
      supplier: supplierOf(a),
      description: a.selectedQuote!.description ?? '',
      amount: norm(a.selectedQuote!),
      areaStatus: AREA_STATUS_LABELS[a.area.status],
    }));

  const scopeAreaIds = new Set(scopeAreas.map((a) => a.area.id));
  const changes: ReportChangeLine[] = data.changeOrders
    .filter((c) => c.status === 'approved' && scopeAreaIds.has(c.workAreaId))
    .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''))
    .map((c) => {
      const a = areaById.get(c.workAreaId)!;
      return {
        date: c.date,
        partLabel: ZONE_LABELS[a.area.zone],
        area: names.get(a.area.id) ?? a.area.name,
        supplier: supplierOf(a),
        description: c.description,
        amount: norm(c),
      };
    });

  const expenses: ReportExpenseLine[] = withGeneral
    ? s.expenses.map((e) => ({
        category: EXPENSE_CATEGORY_LABELS[e.expense.category],
        description: e.expense.description,
        payee: e.expense.payee ?? '',
        amount: e.forecast,
        source: EXPENSE_FORECAST_SOURCE_LABELS[e.forecastSource],
        kind: e.forecastSource === 'actual' ? 'commitment' : 'forecast',
        paid: e.paid,
        notes: e.expense.notes ?? '',
      }))
    : [];

  return {
    projectName: settings.projectName,
    generatedOn: options.generatedOn,
    basis: settings.displayBasis,
    vatRate: settings.vatRate,
    basisNote: `כל הסכומים בדוח ${VAT_BASIS_LABELS[settings.displayBasis]} (שיעור מע"מ ${settings.vatRate}%), לפי הגדרת הפרויקט`,
    parts,
    isWholeProject,
    scopeLabel: isWholeProject ? 'כל הפרויקט' : parts.map((p) => REPORT_PART_LABELS[p]).join(', '),
    from,
    to,
    periodLabel: periodLabel(from, to),
    hasPeriod,
    project: {
      budget: s.budget,
      reserve: s.reserve,
      reserveUsed: s.reserveUsed,
      reserveRemaining: s.reserveRemaining,
      paid: s.paid,
      committedUnpaid: s.remainingCommitted,
      uncommitted: s.remainingUncommitted,
      remaining: s.remaining,
      forecast: s.forecast,
      overpaid: sum([...s.areas, ...s.expenses].map((i) => i.overpaid)),
      variance: s.variance,
      progress: s.progress,
    },
    lines,
    total,
    areas,
    payments,
    contracts,
    changes,
    expenses,
    pendingChanges: sum(scopeAreas.map((a) => a.pendingChanges)),
    notes: options.notes.trim(),
    fundingRequest: options.fundingRequest.trim(),
  };
}

// ---------- Excel ----------

const GREEN = '1F4E3D';
const LIGHT = 'E7EDEA';
const MUTED = '5F6B66';
/** Fill of commitments (contracted, not yet paid). */
const COMMIT_FILL = 'DDEBF7';
/** Fill of forecasts (estimates that may change). */
const FORECAST_FILL = 'FFF2CC';
const MONEY = '#,##0 "₪";-#,##0 "₪";0 "₪"';
const DATE = 'dd/mm/yyyy';
const PCT = '0%';

const S = {
  title: { bold: true, size: 16, color: GREEN } satisfies CellStyle,
  project: { bold: true, size: 13 } satisfies CellStyle,
  meta: { color: '333333' } satisfies CellStyle,
  metaStrong: { bold: true, color: '333333' } satisfies CellStyle,
  section: { bold: true, size: 12, color: 'FFFFFF', fill: GREEN, valign: 'center' } satisfies CellStyle,
  header: { bold: true, fill: LIGHT, border: 'thin', wrap: true, align: 'center', valign: 'center' } satisfies CellStyle,
  text: { border: 'thin', valign: 'top' } satisfies CellStyle,
  textWrap: { border: 'thin', wrap: true, valign: 'top' } satisfies CellStyle,
  center: { border: 'thin', align: 'center', valign: 'top' } satisfies CellStyle,
  date: { border: 'thin', numFmt: DATE, align: 'center', valign: 'top' } satisfies CellStyle,
  pct: { border: 'thin', numFmt: PCT, align: 'center', valign: 'top' } satisfies CellStyle,
  totalLabel: { bold: true, fill: LIGHT, border: 'total' } satisfies CellStyle,
  totalPct: { bold: true, fill: LIGHT, border: 'total', numFmt: PCT, align: 'center' } satisfies CellStyle,
  totalText: { bold: true, fill: LIGHT, border: 'total', align: 'center' } satisfies CellStyle,
  note: { italic: true, color: MUTED, wrap: true, valign: 'top' } satisfies CellStyle,
  explain: { color: MUTED, border: 'thin', wrap: true, valign: 'top', size: 10 } satisfies CellStyle,
  freeText: { border: 'thin', wrap: true, valign: 'top' } satisfies CellStyle,
};

function kindFill(kind: DataKind): CellStyle {
  return kind === 'forecast' ? { fill: FORECAST_FILL, italic: true } : kind === 'commitment' ? { fill: COMMIT_FILL } : {};
}

function money(v: number, kind: DataKind, total = false, f?: string): Cell {
  const s: CellStyle = total
    ? { ...kindFill(kind), bold: true, border: 'total', numFmt: MONEY, fill: kindFill(kind).fill ?? LIGHT }
    : { ...kindFill(kind), border: 'thin', numFmt: MONEY, valign: 'top' };
  return { v: v / 100, f, s };
}

function kindCell(kind: DataKind): Cell {
  return { v: DATA_KIND_LABELS[kind], s: { ...kindFill(kind), border: 'thin', align: 'center', valign: 'top' } };
}

const t = (v: string | null | undefined, s: CellStyle = S.text): Cell => ({ v: v ?? '', s });
const d = (iso: string | null | undefined): Cell => (iso ? { v: excelDate(iso), s: S.date } : { v: '', s: S.center });
const pct = (value: number | null, s: CellStyle = S.pct): Cell => (value === null ? { v: '', s } : { v: value / 100, s });

/** Rough row height for wrapped text across `widthChars` characters of merged columns. */
function textHeight(text: string, widthChars: number): number {
  const lines = text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / (widthChars * 1.1))), 0);
  return Math.max(20, lines * 15 + 6);
}

/** Builds rows for one sheet, keeping track of row numbers for formulas and merges. */
class SheetBuilder {
  rows: (Cell | null)[][] = [];
  merges: string[] = [];
  heights: Record<number, number> = {};
  constructor(readonly width: number) {}

  get next(): number {
    return this.rows.length;
  }

  add(cells: (Cell | null)[], height?: number): number {
    const r = this.rows.push(cells) - 1;
    if (height) this.heights[r] = height;
    return r;
  }

  blank() {
    this.rows.push([]);
  }

  /** One cell across the whole width. */
  wide(cell: Cell, height?: number, fromCol = 0, toCol = this.width - 1): number {
    const row: (Cell | null)[] = Array(toCol + 1).fill(null);
    row[fromCol] = cell;
    // Repeat the style so borders and fills cover the merged area.
    for (let c = fromCol + 1; c <= toCol; c++) row[c] = { s: cell.s };
    const r = this.add(row, height);
    if (toCol > fromCol) this.merges.push(`${cellRef(r, fromCol)}:${cellRef(r, toCol)}`);
    return r;
  }

  merge(r: number, fromCol: number, toCol: number) {
    const row = this.rows[r];
    const s = row[fromCol]?.s;
    for (let c = fromCol + 1; c <= toCol; c++) row[c] = row[c] ?? { s };
    this.merges.push(`${cellRef(r, fromCol)}:${cellRef(r, toCol)}`);
  }

  section(title: string) {
    this.blank();
    this.wide(t(title, S.section), 22);
  }
}

const sumRange = (col: number, first: number, last: number) => `SUM(${cellRef(first, col)}:${cellRef(last, col)})`;

function header(b: SheetBuilder, r: BankReport, title: string) {
  b.wide(t('דוח התקדמות כספי לבנק המלווה', S.title), 26);
  b.wide(t(r.projectName, S.project), 20);
  b.wide(t(`תאריך הפקה: ${formatDate(r.generatedOn)} · היקף: ${r.scopeLabel}`, S.meta));
  b.wide(t(r.basisNote, S.metaStrong));
  b.wide(t(`${title} · תקופה: ${r.periodLabel}`, S.meta));
}

function legend(b: SheetBuilder) {
  const row: (Cell | null)[] = [
    t('מקרא:', { bold: true }),
    { v: 'בפועל: תשלומים שבוצעו', s: { border: 'thin', align: 'center' } },
    null,
    { v: 'התחייבות: הצעה שנבחרה, תוספת שאושרה או סכום סופי, שטרם שולמו', s: { ...kindFill('commitment'), border: 'thin', align: 'center', wrap: true } },
    null,
    null,
    { v: 'תחזית: הערכה שעשויה להשתנות', s: { ...kindFill('forecast'), border: 'thin', align: 'center' } },
    null,
  ];
  const r = b.add(row, 30);
  b.merge(r, 1, 2);
  b.merge(r, 3, 5);
  b.merge(r, 6, Math.min(7, b.width - 1));
}

function summarySheet(r: BankReport): SheetSpec {
  const width = r.hasPeriod ? 9 : 8;
  const b = new SheetBuilder(width);
  header(b, r, 'סיכום');
  b.blank();
  legend(b);

  // --- The whole project ---
  b.section('מצב הפרויקט כולו');
  const p = r.project;
  const kv = (label: string, value: Cell, kind: string, explain: string, kindStyle?: CellStyle) => {
    const row = b.add(
      [
        t(label, { ...S.text, bold: true }),
        null,
        null,
        value,
        t(kind, { ...(kindStyle ?? {}), border: 'thin', align: 'center', valign: 'top' }),
        t(explain, S.explain),
      ],
      explain.length > 70 ? 30 : undefined,
    );
    b.merge(row, 0, 2);
    b.merge(row, 5, width - 1);
    return row;
  };
  const budgetRow = kv('תקציב כולל', money(p.budget, 'actual'), 'תקציב', 'התקציב שהוגדר לפרויקט, כולל הרזרבה');
  kv('מתוכו רזרבה', money(p.reserve, 'actual'), 'תקציב', 'חלק מהתקציב הכולל, שמנוצל רק כשהעלויות מגיעות אליו');
  kv('שולם עד היום', money(p.paid, 'actual'), 'בפועל', 'סכום התשלומים שבוצעו');
  const cuRow = kv(
    'התחייבויות שאושרו וטרם שולמו',
    money(p.committedUnpaid, 'commitment'),
    'התחייבות',
    'הצעות מחיר שנבחרו ותוספות שאושרו, והוצאות כלליות עם סכום סופי, פחות מה ששולם עליהן',
    kindFill('commitment'),
  );
  const ucRow = kv(
    'עבודות שטרם נסגרו (הערכה)',
    money(p.uncommitted, 'forecast'),
    'תחזית',
    'תחומים שעוד לא נבחר בהם ספק: הערכה ידנית או ההצעה הזולה, והוצאות כלליות לפי הערכה',
    kindFill('forecast'),
  );
  kv(
    'סה"כ נותר לתשלום עד סיום השיפוץ',
    money(p.remaining, 'forecast', false, `${cellRef(cuRow, 3)}+${cellRef(ucRow, 3)}`),
    'התחייבות + תחזית',
    'ההתחייבויות שטרם שולמו ועוד העבודות שטרם נסגרו',
    kindFill('forecast'),
  );
  const forecastRow = kv(
    'תחזית עלות סופית',
    money(p.forecast, 'forecast'),
    'תחזית',
    p.overpaid > 0
      ? `שולם ועוד נותר לתשלום. בחלק מהפריטים שולם ${formatILS(p.overpaid)} יותר מהתחזית שלהם, והסכום הזה לא נוסף לתחזית`
      : 'שולם ועוד נותר לתשלום',
    kindFill('forecast'),
  );
  kv(
    p.variance >= 0 ? 'יתרה צפויה בתקציב' : 'חריגה צפויה מהתקציב',
    money(p.variance, 'forecast', false, `${cellRef(budgetRow, 3)}-${cellRef(forecastRow, 3)}`),
    'תחזית',
    'תקציב כולל פחות תחזית העלות. מספר שלילי הוא חריגה',
    kindFill('forecast'),
  );
  kv('רזרבה שנותרה', money(p.reserveRemaining, 'forecast'), 'תחזית', `נוצלו ${formatILS(p.reserveUsed)} מתוך ${formatILS(p.reserve)}`, kindFill('forecast'));
  kv('אחוז התקדמות כולל', pct(p.progress), 'דיווח ביצוע', 'ממוצע ההתקדמות של תחומי העבודה, משוקלל לפי העלות הצפויה של כל תחום');

  // --- By zone ---
  b.section(r.isWholeProject ? 'פירוט לפי אזור' : `פירוט לפי אזור: ${r.scopeLabel}`);
  const head = [
    'אזור',
    'תחומים / פריטים',
    'התקדמות',
    'שולם',
    'התחייבויות שטרם שולמו',
    'טרם נסגר (הערכה)',
    'תחזית עלות סופית',
    'חלק מתחזית הפרויקט',
    ...(r.hasPeriod ? ['שולם בתקופה'] : []),
  ];
  b.add(head.map((h) => t(h, S.header)), 34);
  const first = b.next;
  for (const l of r.lines) {
    b.add([
      t(l.label, { ...S.text, bold: true }),
      { v: l.count, s: S.center },
      pct(l.progress),
      money(l.paid, 'actual'),
      money(l.committedUnpaid, 'commitment'),
      money(l.uncommitted, 'forecast'),
      money(l.forecast, 'forecast'),
      pct(l.shareOfProject),
      ...(r.hasPeriod ? [money(l.paidInPeriod, 'actual')] : []),
    ]);
  }
  const last = b.next - 1;
  const T = r.total;
  b.add([
    t(T.label, S.totalLabel),
    { v: T.count, f: sumRange(1, first, last), s: S.totalText },
    pct(T.progress, S.totalPct),
    money(T.paid, 'actual', true, sumRange(3, first, last)),
    money(T.committedUnpaid, 'commitment', true, sumRange(4, first, last)),
    money(T.uncommitted, 'forecast', true, sumRange(5, first, last)),
    money(T.forecast, 'forecast', true, sumRange(6, first, last)),
    { v: T.shareOfProject / 100, f: sumRange(7, first, last), s: S.totalPct },
    ...(r.hasPeriod ? [money(T.paidInPeriod, 'actual', true, sumRange(8, first, last))] : []),
  ]);

  const notes = [
    'התקציב והרזרבה מנוהלים ברמת כל הפרויקט ולא לפי אזור.',
    'הוצאות כלליות (אגרות, ביטוחים, היתרים, יועצים) שייכות לכל הפרויקט ולא לאזור מסוים.',
    'ההתקדמות היא אחוז הביצוע שמדווח בכל תחום, משוקלל לפי העלות הצפויה של התחום.',
  ];
  if (r.hasPeriod) notes.push(`התקופה (${r.periodLabel}) חלה על התשלומים בעמודה "שולם בתקופה" ובגיליון פירוט ההוצאות. שאר הנתונים נכונים ליום ההפקה.`);
  if (T.overpaid > 0) notes.push(`בחלק מהפריטים שולם ${formatILS(T.overpaid)} יותר מהתחזית שלהם. לכן שולם ועוד נותר לתשלום גבוה מתחזית העלות.`);
  if (r.pendingChanges !== 0) notes.push(`תוספות לחוזה בסך ${formatILS(r.pendingChanges)} ממתינות לאישור ואינן כלולות בתחזית.`);
  b.blank();
  for (const n of notes) b.wide(t(`• ${n}`, S.note), textHeight(n, 95));

  // --- Notes and the financing request ---
  b.section('הסבר לבקשת המימון');
  b.wide(t(r.fundingRequest || '—', S.freeText), textHeight(r.fundingRequest || '—', 95));
  b.section('הערות');
  b.wide(t(r.notes || '—', S.freeText), textHeight(r.notes || '—', 95));

  return {
    name: 'סיכום',
    rows: b.rows,
    merges: b.merges,
    rowHeights: b.heights,
    cols: [24, 11, 11, 15, 16, 16, 16, 12, ...(r.hasPeriod ? [15] : [])],
    rightToLeft: true,
    landscape: true,
  };
}

function areasSheet(r: BankReport): SheetSpec {
  const b = new SheetBuilder(10);
  header(b, r, 'פירוט לפי תחום');
  b.blank();
  legend(b);
  b.blank();
  const headRow = b.add(
    ['אזור', 'תחום / פריט', 'ספק נבחר / למי', 'סטטוס', 'התקדמות', 'שולם', 'התחייבות שטרם שולמה', 'טרם נסגר (הערכה)', 'תחזית עלות סופית', 'מקור התחזית'].map(
      (h) => t(h, S.header),
    ),
    34,
  );
  const subtotalRows: number[] = [];
  for (const line of r.lines) {
    const items = r.areas.filter((a) => a.part === line.part);
    const first = b.next;
    for (const a of items) {
      b.add([
        t(a.partLabel),
        t(a.name, S.textWrap),
        t(a.supplier, S.textWrap),
        t(a.status, S.center),
        pct(a.progress),
        money(a.paid, 'actual'),
        money(a.committedUnpaid, 'commitment'),
        money(a.uncommitted, 'forecast'),
        money(a.forecast, 'forecast'),
        t(a.forecastSource, S.center),
      ]);
    }
    const last = b.next - 1;
    const has = items.length > 0;
    const f = (col: number) => (has ? sumRange(col, first, last) : undefined);
    subtotalRows.push(
      b.add([
        t(`סה"כ ${line.label}`, S.totalLabel),
        t(has ? '' : 'אין פריטים', S.totalLabel),
        t('', S.totalLabel),
        t('', S.totalLabel),
        pct(line.progress, S.totalPct),
        money(line.paid, 'actual', true, f(5)),
        money(line.committedUnpaid, 'commitment', true, f(6)),
        money(line.uncommitted, 'forecast', true, f(7)),
        money(line.forecast, 'forecast', true, f(8)),
        t('', S.totalLabel),
      ]),
    );
  }
  const plus = (col: number) => subtotalRows.map((row) => cellRef(row, col)).join('+');
  const T = r.total;
  b.blank();
  b.add([
    t(T.label, S.totalLabel),
    t('', S.totalLabel),
    t('', S.totalLabel),
    t('', S.totalLabel),
    pct(T.progress, S.totalPct),
    money(T.paid, 'actual', true, plus(5)),
    money(T.committedUnpaid, 'commitment', true, plus(6)),
    money(T.uncommitted, 'forecast', true, plus(7)),
    money(T.forecast, 'forecast', true, plus(8)),
    t('', S.totalLabel),
  ]);
  return {
    name: 'פירוט לפי תחום',
    rows: b.rows,
    merges: b.merges,
    rowHeights: b.heights,
    cols: [13, 26, 22, 12, 10, 15, 16, 16, 16, 14],
    rightToLeft: true,
    landscape: true,
    freezeRows: headRow + 1,
    printTitleRows: `${headRow + 1}:${headRow + 1}`,
  };
}

function expensesSheet(r: BankReport): SheetSpec {
  const b = new SheetBuilder(9);
  header(b, r, 'פירוט הוצאות');
  b.blank();
  legend(b);
  const empty = (text: string) => b.wide(t(text, { ...S.text, italic: true, color: MUTED }));
  const heads = (labels: string[]) => b.add(labels.map((h) => t(h, S.header)), 30);
  const totalRow = (label: string, value: number, kind: DataKind, f?: string) => {
    const row = b.add([t(label, S.totalLabel), null, null, null, null, money(value, kind, true, f), t('', S.totalLabel), t('', S.totalLabel), t('', S.totalLabel)]);
    b.merge(row, 0, 4);
  };

  // Payments
  b.section(r.hasPeriod ? `תשלומים בתקופה ${r.periodLabel}` : 'תשלומים');
  heads(['תאריך', 'אזור', 'תחום / הוצאה', 'ספק / למי', 'הערות', 'סכום', 'סטטוס', 'סוג נתון', 'אמצעי תשלום ואסמכתא']);
  if (!r.payments.length) empty('אין תשלומים בתקופה ובאזורים שנבחרו.');
  const pFirst = b.next;
  for (const p of r.payments) {
    b.add([
      d(p.date),
      t(p.partLabel),
      t(p.target, S.textWrap),
      t(p.payee, S.textWrap),
      t(p.notes, S.textWrap),
      money(p.amount, p.kind),
      t(p.statusLabel, S.center),
      kindCell(p.kind),
      t([p.method, p.reference && `אסמכתא ${p.reference}`].filter(Boolean).join(' · '), S.textWrap),
    ]);
  }
  const pLast = b.next - 1;
  const sumIf = (status: string) =>
    r.payments.length ? `SUMIF(${cellRef(pFirst, 6)}:${cellRef(pLast, 6)},"${status}",${cellRef(pFirst, 5)}:${cellRef(pLast, 5)})` : undefined;
  const paid = sum(r.payments.filter((p) => p.status === 'paid').map((p) => p.amount));
  const planned = sum(r.payments.filter((p) => p.status === 'planned').map((p) => p.amount));
  totalRow('סה"כ שולם', paid, 'actual', sumIf(PAYMENT_STATUS_LABELS.paid));
  totalRow('סה"כ תשלומים מתוכננים', planned, 'forecast', sumIf(PAYMENT_STATUS_LABELS.planned));

  const zonesSelected = r.parts.some((p) => p !== 'general');
  if (zonesSelected) {
    // Selected quotes
    b.section('הצעות מחיר שנבחרו (חוזים)');
    heads(['תאריך ההצעה', 'אזור', 'תחום', 'ספק', 'תיאור ההצעה', 'סכום', 'סטטוס התחום', 'סוג נתון', '']);
    if (!r.contracts.length) empty('עדיין לא נבחרו הצעות באזורים שנבחרו.');
    const cFirst = b.next;
    for (const c of r.contracts) {
      b.add([d(c.date), t(c.partLabel), t(c.area, S.textWrap), t(c.supplier, S.textWrap), t(c.description, S.textWrap), money(c.amount, 'commitment'), t(c.areaStatus, S.center), kindCell('commitment'), t('')]);
    }
    totalRow('סה"כ הצעות שנבחרו', sum(r.contracts.map((c) => c.amount)), 'commitment', r.contracts.length ? sumRange(5, cFirst, b.next - 1) : undefined);

    // Approved change orders
    b.section('תוספות לחוזה שאושרו');
    heads(['תאריך', 'אזור', 'תחום', 'ספק', 'תיאור התוספת', 'סכום', 'סטטוס', 'סוג נתון', '']);
    if (!r.changes.length) empty('אין תוספות שאושרו באזורים שנבחרו.');
    const chFirst = b.next;
    for (const c of r.changes) {
      b.add([d(c.date), t(c.partLabel), t(c.area, S.textWrap), t(c.supplier, S.textWrap), t(c.description, S.textWrap), money(c.amount, 'commitment'), t('אושרה', S.center), kindCell('commitment'), t('')]);
    }
    totalRow('סה"כ תוספות שאושרו', sum(r.changes.map((c) => c.amount)), 'commitment', r.changes.length ? sumRange(5, chFirst, b.next - 1) : undefined);
  }

  if (r.parts.includes('general')) {
    b.section('הוצאות כלליות');
    heads(['', 'קטגוריה', 'תיאור', 'למי משלמים', 'הערות', 'סכום', 'מקור הסכום', 'סוג נתון', 'שולם עד היום']);
    if (!r.expenses.length) empty('אין הוצאות כלליות.');
    const eFirst = b.next;
    for (const e of r.expenses) {
      b.add([
        t('', S.center),
        t(e.category),
        t(e.description, S.textWrap),
        t(e.payee, S.textWrap),
        t(e.notes, S.textWrap),
        money(e.amount, e.kind),
        t(e.source, S.center),
        kindCell(e.kind),
        money(e.paid, 'actual'),
      ]);
    }
    const eLast = b.next - 1;
    const row = b.add([
      t('סה"כ הוצאות כלליות', S.totalLabel),
      null,
      null,
      null,
      null,
      money(sum(r.expenses.map((e) => e.amount)), 'forecast', true, r.expenses.length ? sumRange(5, eFirst, eLast) : undefined),
      t('', S.totalLabel),
      t('', S.totalLabel),
      money(sum(r.expenses.map((e) => e.paid)), 'actual', true, r.expenses.length ? sumRange(8, eFirst, eLast) : undefined),
    ]);
    b.merge(row, 0, 4);
  }

  return {
    name: 'פירוט הוצאות',
    rows: b.rows,
    merges: b.merges,
    rowHeights: b.heights,
    cols: [12, 13, 22, 20, 26, 15, 13, 12, 22],
    rightToLeft: true,
    landscape: true,
  };
}

/** The report as Excel sheets: summary, by work area, and the detailed expenses. */
export function bankReportSheets(r: BankReport): SheetSpec[] {
  return [summarySheet(r), areasSheet(r), expensesSheet(r)];
}

export function bankReportXlsx(r: BankReport): Uint8Array {
  return buildXlsx(bankReportSheets(r), {
    title: `דוח התקדמות כספי – ${r.projectName}`,
    creator: 'תקציב שיפוץ החנות',
    created: `${r.generatedOn}T00:00:00Z`,
  });
}

/** "דוח לבנק - שיפוץ החנות - 13-12-2026.xlsx", without characters file systems reject. */
export function bankReportFileName(r: BankReport): string {
  const [y, m, dd] = r.generatedOn.split('-');
  const name = r.projectName.replace(/[\\/:*?"<>|#&']/g, ' ').replace(/\s+/g, ' ').trim();
  return `דוח לבנק - ${name} - ${dd}-${m}-${y}.xlsx`;
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
