// NYSE's regular sessions for the bench, read from the published market calendar: nyse_sessions.json in the public
// Hugging Face dataset vaquum/market_calendar, curated and published by Vaquum/field-data-api. Every part of Filang,
// like Limen, reads it at the one revision pinned in study/market-calendar.json, and names the engine's table by that
// revision. The bench keeps no calendar and no calendar rule of its own.
//
// The file is a `market_sessions/1` projection: one record per session day with its New York date, weekday, open and
// close, complete over a declared coverage of New York dates. A date in coverage with no record is not a session; a
// date outside coverage the file says nothing about, so the engine answers "unknown" there, with its own reason. This
// file only checks the bytes against the pinned SHA-256 and rewrites the records into the engine's calendar text
// (`setCalendar(tsv, {table})`): a coverage line, then one row per session (New York midnight, close, weekday), all in
// UTC milliseconds. The engine pins the table's id and the SHA-256 of that text in each run's manifest.
import { createHash } from 'node:crypto';

export class CalendarError extends Error {}

const PROJECTION = 'market_sessions/1';
const ZONE = 'America/New_York';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'];

const parts = new Intl.DateTimeFormat('en-US', {
  timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
/** The New York civil date and time of day at a UTC instant. */
function newYork(ms) {
  const p = Object.fromEntries(parts.formatToParts(ms).map(({ type, value }) => [type, value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute), second: Number(p.second) };
}
/** The UTC instant at which a New York civil date begins. */
function newYorkMidnight(date) {
  const [y, m, d] = date.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d);
  let t = wall;
  for (let i = 0; i < 2; i++) {
    const seen = newYork(t);
    const [sy, sm, sd] = seen.date.split('-').map(Number);
    t -= Date.UTC(sy, sm - 1, sd, 0, seen.minute, seen.second) - wall;
  }
  const back = newYork(t);
  if (back.date !== date || back.minute !== 0 || back.second !== 0) throw new CalendarError(`New York has no midnight on ${date}`);
  return t;
}
const civilWeekday = (date) => { const [y, m, d] = date.split('-').map(Number); return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; };
const instant = (text) => (typeof text === 'string' && /Z$|[+-]\d{2}:\d{2}$/.test(text) ? Date.parse(text) : NaN);

/**
 * The engine's nyse_regular table from one pinned `nyse_sessions` dataset: its records and the meta of its pages.
 * Nothing is inferred: a record that does not read as one session inside the declared coverage is refused.
 */
export function nyseTable(records, meta) {
  const start = meta?.coverage?.start; const end = meta?.coverage?.end;
  if (meta?.exchange !== 'XNYS' || meta?.timezone !== ZONE) throw new CalendarError('the published nyse_sessions is not XNYS on New York time');
  if (!DATE.test(start ?? '') || !DATE.test(end ?? '') || !(start < end)) throw new CalendarError('the published nyse_sessions declares no coverage');
  const from = newYorkMidnight(start); const to = newYorkMidnight(end);
  const lines = [`${from}\t${to}`];
  let previous = ''; let early = 0;
  for (const r of records) {
    const date = r?.date;
    if (!DATE.test(date ?? '') || date < start || date >= end) throw new CalendarError(`session ${date} is outside the declared coverage ${start} … ${end}`);
    if (date <= previous) throw new CalendarError(`sessions are not one per date in order at ${date}`);
    previous = date;
    const wd = WEEKDAYS.indexOf(r.weekday);
    if (wd < 0 || wd !== civilWeekday(date)) throw new CalendarError(`session ${date} names weekday ${r.weekday}`);
    const day = newYorkMidnight(date);
    const open = instant(r.open_at); const close = instant(r.close_at);
    if (!(day <= open && open < close && newYork(close).date === date && close - day < 86_400_000)) {
      throw new CalendarError(`session ${date} opens or closes outside its New York day`);
    }
    if (r.kind === 'early_close') early++;
    else if (r.kind !== 'regular') throw new CalendarError(`session ${date} is of kind ${r.kind}`);
    lines.push(`${day}\t${close}\t${WEEKDAYS[wd]}`);
  }
  const tsv = lines.join('\n') + '\n';
  return {
    tsv, from, to, coverage: { start, end }, sessions: records.length, earlyCloses: early,
    closures: Array.isArray(meta.closures) ? meta.closures.length : null, tsvSha256: createHash('sha256').update(tsv).digest('hex'),
  };
}

/** The table id the engine pins: the dataset and its full published revision. */
export const calendarTable = (pin) => `${pin.dataset.replace('/', '.')}.${pin.revision}`;

/**
 * A reader of the pinned published sessions. `pin` is study/market-calendar.json: dataset, revision, file, SHA-256 and
 * size. The revision never changes its content, so the table is read once and kept; a failed read is asked again.
 */
export function publishedCalendar({ pin, base = 'https://huggingface.co', fetch: get = fetch }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(pin?.dataset ?? '') || !/^[0-9a-f]{40}$/.test(pin?.revision ?? '') || !HEX64.test(pin?.sha256 ?? '')
      || !/^[\w.-]+\.json$/.test(pin?.file ?? '') || !Number.isInteger(pin?.bytes) || pin.bytes <= 0) {
    throw new CalendarError('study/market-calendar.json does not pin a dataset, revision, file, SHA-256 and size');
  }
  const url = `${String(base).replace(/\/+$/, '')}/datasets/${pin.dataset}/resolve/${pin.revision}/${pin.file}`;
  let held = null; let pending = null;

  async function read() {
    let res;
    try { res = await get(url, { headers: { 'User-Agent': 'filang-query/1' }, signal: AbortSignal.timeout(30_000) }); }
    catch (e) { throw new CalendarError(`${pin.dataset} did not answer: ${e.message}`); }
    if (!res.ok) throw new CalendarError(`${pin.dataset} answered ${res.status} for ${pin.file} at ${pin.revision}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length !== pin.bytes || createHash('sha256').update(bytes).digest('hex') !== pin.sha256) {
      throw new CalendarError(`${pin.dataset} ${pin.file} at ${pin.revision} is not the pinned file`);
    }
    let body;
    try { body = JSON.parse(bytes.toString('utf8')); } catch { throw new CalendarError(`${pin.dataset} ${pin.file} is not JSON`); }
    if (body?.projection_version !== PROJECTION || !Array.isArray(body.records)) throw new CalendarError(`${pin.dataset} ${pin.file} is not ${PROJECTION}`);
    const meta = body.meta ?? {};
    const table = nyseTable(body.records, meta);
    return {
      // The engine pins this id beside the SHA-256 of the text. The text comes last, so a reader of the first few
      // kilobytes (the deploy log) sees the id and provenance.
      table: calendarTable(pin),
      provenance: {
        source: pin.dataset, revision: pin.revision, file: pin.file, file_sha256: pin.sha256, projection: PROJECTION,
        revision_id: meta.revision_id ?? null, exchange: meta.exchange, coverage: table.coverage, sessions: table.sessions,
        early_closes: table.earlyCloses, closures: table.closures, tsv_sha256: table.tsvSha256,
      },
      tsv: table.tsv,
    };
  }

  /** The nyse_regular table, as { table, tsv, provenance }. */
  async function nyse() {
    if (held) return held;
    pending ??= read().then((answer) => { held = answer; return answer; }).finally(() => { pending = null; });
    return pending;
  }

  return { nyse };
}
