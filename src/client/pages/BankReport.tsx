import { useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  bankReportFileName,
  bankReportXlsx,
  buildBankReport,
  REPORT_PART_LABELS,
  REPORT_PARTS,
  validateBankReportOptions,
  XLSX_MIME,
  type BankReport,
  type ReportPart,
} from '../../shared/bankReport';
import { addDays } from '../../shared/calc';
import { countOf, isZone } from '../../shared/labels';
import { formatILS, formatNumber, formatPct } from '../../shared/money';
import { Icon, PageHeader, Section, TextArea, TextInput } from '../components/ui';
import { todayISO, useData } from '../data';

type PeriodChoice = 'all' | 'month' | 'prev_month' | 'year' | 'custom';

const PERIODS: { value: PeriodChoice; label: string }[] = [
  { value: 'all', label: 'כל התקופה' },
  { value: 'month', label: 'החודש' },
  { value: 'prev_month', label: 'החודש הקודם' },
  { value: 'year', label: 'מתחילת השנה' },
  { value: 'custom', label: 'טווח תאריכים' },
];

/** The dates of a period choice, YYYY-MM-DD (inclusive); null means no limit. */
function periodRange(choice: PeriodChoice, today: string, from: string, to: string): { from: string | null; to: string | null } {
  const monthStart = `${today.slice(0, 7)}-01`;
  switch (choice) {
    case 'month':
      return { from: monthStart, to: today };
    case 'prev_month': {
      const end = addDays(monthStart, -1);
      return { from: `${end.slice(0, 7)}-01`, to: end };
    }
    case 'year':
      return { from: `${today.slice(0, 4)}-01-01`, to: today };
    case 'custom':
      return { from: from || null, to: to || null };
    default:
      return { from: null, to: null };
  }
}

/** Text kept on this device between visits, so the explanation does not have to be typed again. */
function useStoredText(key: string): [string, (v: string) => void] {
  const [value, setValue] = useState(() => {
    try {
      return localStorage.getItem(key) ?? '';
    } catch {
      return '';
    }
  });
  const set = (v: string) => {
    setValue(v);
    try {
      localStorage.setItem(key, v);
    } catch {
      // Storage may be unavailable (private browsing); the text still works for this visit.
    }
  };
  return [value, set];
}

export function BankReportPage() {
  const { data, summary } = useData();
  const today = todayISO();
  const [params] = useSearchParams();
  const zoneParam = params.get('zone');
  const [parts, setParts] = useState<ReportPart[]>(isZone(zoneParam) ? [zoneParam] : REPORT_PARTS);
  const [period, setPeriod] = useState<PeriodChoice>('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [notes, setNotes] = useStoredText('bank-report:notes');
  const [funding, setFunding] = useStoredText('bank-report:funding');
  const [status, setStatus] = useState<string | null>(null);

  const range = periodRange(period, today, from, to);
  const error = validateBankReportOptions({ parts, ...range });
  // The same data and summary the dashboard shows, so the numbers always match it.
  const report = error ? null : buildBankReport(data, summary, { parts, ...range, notes, fundingRequest: funding, generatedOn: today });

  const toggle = (part: ReportPart) =>
    setParts((prev) => (prev.includes(part) ? prev.filter((p) => p !== part) : REPORT_PARTS.filter((p) => p === part || prev.includes(p))));

  const file = () => {
    if (!report) return null;
    return new File([bankReportXlsx(report) as BlobPart], bankReportFileName(report), { type: XLSX_MIME });
  };

  const download = () => {
    const f = file();
    if (!f) return;
    const url = URL.createObjectURL(f);
    const a = document.createElement('a');
    a.href = url;
    a.download = f.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    setStatus(`הקובץ "${f.name}" נוצר.`);
  };

  const canShare = typeof navigator !== 'undefined' && typeof navigator.canShare === 'function';
  const share = async () => {
    const f = file();
    if (!f) return;
    if (!navigator.canShare({ files: [f] })) {
      download();
      return;
    }
    try {
      await navigator.share({ files: [f], title: f.name });
      setStatus(null);
    } catch (e) {
      // Closing the share sheet is not an error.
      if (!(e instanceof DOMException && e.name === 'AbortError')) setStatus('השיתוף לא הצליח. אפשר להוריד את הקובץ ולשלוח אותו.');
    }
  };

  return (
    <>
      <PageHeader title="דוח התקדמות לבנק" subtitle="קובץ Excel: סיכום, תחומים, הצעות מחיר, מה שולם ומה נותר לשלם" back="/" />

      <Section title="מה ייכלל בדוח">
        <div className="field">
          <span className="field-label" id="report-parts">
            אזורים
          </span>
          <div className="segmented wrap" role="group" aria-labelledby="report-parts">
            {REPORT_PARTS.map((p) => (
              <button key={p} type="button" aria-pressed={parts.includes(p)} className={parts.includes(p) ? 'active' : ''} onClick={() => toggle(p)}>
                <i className={`zone-dot zone-${p}`} aria-hidden="true" />
                {REPORT_PART_LABELS[p]}
              </button>
            ))}
          </div>
          <p className="hint">התקציב והרזרבה מוצגים תמיד לכל הפרויקט, כי הם מנוהלים ברמת הפרויקט.</p>
        </div>

        <div className="field">
          <span className="field-label" id="report-period">
            תקופה
          </span>
          <div className="segmented wrap" role="group" aria-labelledby="report-period">
            {PERIODS.map((p) => (
              <button key={p.value} type="button" aria-pressed={period === p.value} className={period === p.value ? 'active' : ''} onClick={() => setPeriod(p.value)}>
                {p.label}
              </button>
            ))}
          </div>
          <p className="hint">התקופה חלה על פירוט התשלומים ועל "שולם בתקופה". מצב הפרויקט מוצג נכון להיום.</p>
        </div>
        {period === 'custom' && (
          <div className="field-row">
            <TextInput label="מתאריך" type="date" value={from} onChange={setFrom} />
            <TextInput label="עד תאריך" type="date" value={to} onChange={setTo} />
          </div>
        )}

        <TextArea label="הסבר קצר לבקשת המימון" value={funding} onChange={setFunding} />
        <TextArea label="הערות" value={notes} onChange={setNotes} />
        <p className="hint">ההסבר וההערות נשמרים במכשיר הזה בלבד, לדוח הבא.</p>
      </Section>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : (
        report && <Preview r={report} />
      )}

      <div className="report-actions">
        <button type="button" className="btn primary" disabled={!report} onClick={download}>
          <Icon name="install" />
          הורדת קובץ Excel
        </button>
        {canShare && (
          <button type="button" className="btn" disabled={!report} onClick={() => void share()}>
            <Icon name="share" />
            שיתוף
          </button>
        )}
      </div>
      {status && (
        <p className="hint" role="status">
          {status}
        </p>
      )}
    </>
  );
}

/** The figures that go into the summary sheet, as they will appear in the file. */
function Preview({ r }: { r: BankReport }) {
  const p = r.project;
  const quoteLines = r.quotes.flatMap((g) => g.lines.filter((l) => l.type === 'quote'));
  const quoteCount = quoteLines.length;
  const selectedCount = quoteLines.filter((l) => l.status === 'selected').length;
  const paymentCount = r.payments.length;
  return (
    <Section title="תצוגה מקדימה">
      <p className="hint">
        {r.basisNote}. תקופה: {r.periodLabel}.
      </p>
      <ul className="kind-legend">
        <li>
          <i className="kind-actual" />
          בפועל
        </li>
        <li>
          <i className="kind-commitment" />
          התחייבות שטרם שולמה
        </li>
        <li>
          <i className="kind-forecast" />
          תחזית
        </li>
      </ul>

      <h3 className="report-subhead">כל הפרויקט</h3>
      <dl className="details report-figures">
        <dt>תקציב כולל</dt>
        <dd className="num">{formatILS(p.budget)}</dd>
        <dt>שולם עד היום</dt>
        <dd className="num">{formatILS(p.paid)}</dd>
        <dt>התחייבויות שטרם שולמו</dt>
        <dd className="num kind-commitment">{formatILS(p.committedUnpaid)}</dd>
        <dt>עבודות שטרם נסגרו (הערכה)</dt>
        <dd className="num kind-forecast">{formatILS(p.uncommitted)}</dd>
        <dt>
          <strong>סה"כ נותר לתשלום</strong>
        </dt>
        <dd className="num kind-forecast">
          <strong>{formatILS(p.remaining)}</strong>
        </dd>
        <dt>תחזית עלות סופית</dt>
        <dd className="num kind-forecast">{formatILS(p.forecast)}</dd>
        <dt>{p.variance >= 0 ? 'יתרה צפויה בתקציב' : 'חריגה צפויה מהתקציב'}</dt>
        <dd className="num kind-forecast">{formatILS(Math.abs(p.variance))}</dd>
        <dt>התקדמות כוללת</dt>
        <dd className="num">{formatPct(p.progress)}</dd>
      </dl>

      <h3 className="report-subhead">לפי אזור</h3>
      <div className="table-wrap">
        <table className="table report-table">
          <thead>
            <tr>
              <th>אזור</th>
              <th className="n">התקדמות</th>
              <th className="n">שולם ₪</th>
              <th className="n">נותר לתשלום ₪</th>
              <th className="n">תחזית ₪</th>
              {r.hasPeriod && <th className="n">שולם בתקופה ₪</th>}
            </tr>
          </thead>
          <tbody>
            {r.lines.map((l) => (
              <tr key={l.part}>
                <td>
                  <span className="cell-title">
                    <i className={`zone-dot zone-${l.part}`} aria-hidden="true" />
                    {l.label}
                  </span>
                </td>
                <td className="n num">{l.progress === null ? '—' : formatPct(l.progress)}</td>
                <td className="n num">{formatNumber(l.paid)}</td>
                <td className="n num kind-forecast">{formatNumber(l.remaining)}</td>
                <td className="n num kind-forecast">{formatNumber(l.forecast)}</td>
                {r.hasPeriod && <td className="n num">{formatNumber(l.paidInPeriod)}</td>}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>{r.total.label}</td>
              <td className="n num">{r.total.progress === null ? '—' : formatPct(r.total.progress)}</td>
              <td className="n num">{formatNumber(r.total.paid)}</td>
              <td className="n num">{formatNumber(r.total.remaining)}</td>
              <td className="n num">{formatNumber(r.total.forecast)}</td>
              {r.hasPeriod && <td className="n num">{formatNumber(r.total.paidInPeriod)}</td>}
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="hint">
        נותר לתשלום: התחייבויות שטרם שולמו ועוד עבודות שטרם נסגרו. הפירוט המלא בקובץ.
      </p>
      <p className="hint">
        בקובץ: {countOf(r.areas.filter((a) => a.part !== 'general').length, 'תחום', 'תחומים')} ·{' '}
        {quoteCount === 1 ? 'הצעת מחיר אחת' : `${quoteCount} הצעות מחיר`} (נבחרו {selectedCount}) ·{' '}
        {paymentCount === 1 ? 'תשלום אחד' : `${paymentCount} תשלומים`}
        {r.parts.includes('general') && ` · הוצאות כלליות ${r.expenses.length}`}
      </p>
    </Section>
  );
}
