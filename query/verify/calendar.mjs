// The NYSE sessions of the bench, checked first without the network: a stand-in serves a `market_sessions/1` file
// as Hugging Face serves a dataset file at a revision, and the table the Query server builds must be those sessions
// rewritten for the engine and nothing more, be refused when the bytes are not the pinned file or a record does not
// read as a session in coverage, and be what the engine answers session conditions with, pinned in the run's
// manifest. Then the pinned published file itself is read, and the pinned recording is asked with it.
// The stand-in's sessions are invented in the published shape, for twelve days in 2030 that cross New York's change
// to summer time: a fixture of the rewriting, never a calendar. The bench's sessions are only ever the published ones.
// Run from the repository root, after study/prepare_recording.py and bindings/build.py: node query/verify/calendar.mjs
// To see the table the pinned file gives:  node query/verify/calendar.mjs --print
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishedCalendar, calendarTable, nyseTable, CalendarError } from '../calendar.mjs';
import { ROOT, engineDir, install } from './site.mjs';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const ok = (what) => console.log(`ok  ${what}`);
const PIN = JSON.parse(await readFile(join(ROOT, 'study/market-calendar.json'), 'utf8'));

if (process.argv[2] === '--print') {
  const answer = await publishedCalendar({ pin: PIN }).nyse();
  console.log(JSON.stringify({ table: answer.table, provenance: answer.provenance }, null, 1));
  process.stdout.write(answer.tsv);
  process.exit(0);
}

// ---------------------------------------------------------------- the stand-in's sessions

const z = (iso) => Date.parse(iso);
// Wednesday 6 March is not a session and Friday 8 March closes early; New York moves to summer time on Sunday 10 March.
const SESSIONS = [
  ['2030-03-04', 'mon', '14:30', '21:00'], ['2030-03-05', 'tue', '14:30', '21:00'], ['2030-03-07', 'thu', '14:30', '21:00'],
  ['2030-03-08', 'fri', '14:30', '18:00', 'early_close'], ['2030-03-11', 'mon', '13:30', '20:00'], ['2030-03-12', 'tue', '13:30', '20:00'],
  ['2030-03-13', 'wed', '13:30', '20:00'], ['2030-03-14', 'thu', '13:30', '20:00'], ['2030-03-15', 'fri', '13:30', '20:00'],
].map(([date, weekday, open, close, kind = 'regular']) => ({ date, weekday, open_at: `${date}T${open}:00Z`, close_at: `${date}T${close}:00Z`, kind,
  ...(kind === 'early_close' ? { provenance: { url: 'https://example.invalid/fixture' } } : {}) }));
const REVISION = 'c'.repeat(64);
const META = { exchange: 'XNYS', timezone: 'America/New_York', coverage: { start: '2030-03-04', end: '2030-03-16' }, revision_id: REVISION,
  regular_hours: { open: '09:30', close: '16:00' }, closures: [{ date: '2030-03-06', reason: 'fixture', provenance: { url: 'https://example.invalid/fixture' } }] };

// ---------------------------------------------------------------- the rewriting

const built = nyseTable(SESSIONS, META);
const lines = built.tsv.trimEnd().split('\n');
assert.equal(lines[0], `${z('2030-03-04T05:00:00Z')}\t${z('2030-03-16T04:00:00Z')}`);
assert.deepEqual(lines.slice(1), SESSIONS.map((s) => `${z(`${s.date}T${s.date < '2030-03-10' ? '05' : '04'}:00:00Z`)}\t${z(s.close_at)}\t${s.weekday}`));
assert.equal(built.sessions, 9); assert.equal(built.earlyCloses, 1); assert.equal(built.closures, 1);
assert.equal(built.tsvSha256, sha(built.tsv));
ok('each published session becomes one row at its New York midnight with its own close, in either offset; nothing is added');

const refuses = (records, meta, pattern, what) => { assert.throws(() => nyseTable(records, meta), (e) => e instanceof CalendarError && pattern.test(e.message), what); };
const at = (i, over) => SESSIONS.map((s, j) => (j === i ? { ...s, ...over } : s));
refuses(SESSIONS, { ...META, exchange: 'XLON' }, /not XNYS/, 'another exchange');
refuses(SESSIONS, { ...META, coverage: null }, /declares no coverage/, 'no coverage');
refuses(SESSIONS, { ...META, coverage: { start: '2030-03-16', end: '2030-03-04' } }, /declares no coverage/, 'a reversed coverage');
refuses(at(8, { date: '2030-03-18', weekday: 'mon', open_at: '2030-03-18T13:30:00Z', close_at: '2030-03-18T20:00:00Z' }), META, /outside the declared coverage/, 'a session outside coverage');
refuses(at(1, { date: '2030-03-04' }), META, /one per date in order/, 'two sessions on one date');
refuses(at(0, { weekday: 'tue' }), META, /names weekday tue/, 'a weekday that is not the date’s');
refuses(at(2, { date: '2030-03-09', weekday: 'sat', open_at: '2030-03-09T14:30:00Z', close_at: '2030-03-09T21:00:00Z' }), META, /names weekday sat/, 'a Saturday');
refuses(at(0, { close_at: '2030-03-05T06:00:00Z' }), META, /outside its New York day/, 'a close on the next New York day');
refuses(at(0, { open_at: '2030-03-04T21:00:00Z' }), META, /outside its New York day/, 'an open after the close');
refuses(at(0, { close_at: '2030-03-04 21:00' }), META, /outside its New York day/, 'a close with no zone');
refuses(at(0, { kind: 'half_day' }), META, /of kind half_day/, 'an unknown kind');
ok('records that do not read as one session in the declared coverage are refused, not repaired');

// ---------------------------------------------------------------- the published file

const fileOf = (body) => Buffer.from(JSON.stringify(body));
const FILE = fileOf({ projection_version: 'market_sessions/1', meta: META, records: SESSIONS });
const STAND_IN = { dataset: 'vaquum/market_calendar', revision: 'c'.repeat(40), file: 'nyse_sessions.json', sha256: sha(FILE), bytes: FILE.length };
const hub = { bytes: FILE, status: 200, asks: [] };
const standIn = createServer((req, res) => {
  hub.asks.push(req.url);
  if (req.url !== `/datasets/${STAND_IN.dataset}/resolve/${STAND_IN.revision}/${STAND_IN.file}`) { res.writeHead(404); return res.end(); }
  res.writeHead(hub.status, { 'Content-Type': 'application/json' }); res.end(hub.bytes);
});
await new Promise((done) => standIn.listen(0, '127.0.0.1', done));
const BASE = `http://127.0.0.1:${standIn.address().port}`;

const reader = publishedCalendar({ pin: STAND_IN, base: BASE });
const first = await reader.nyse();
assert.equal(first.table, `vaquum.market_calendar.${'c'.repeat(40)}`); assert.equal(first.table, calendarTable(STAND_IN));
assert.equal(first.tsv, built.tsv);
assert.deepEqual(Object.keys(first), ['table', 'provenance', 'tsv'], 'the text comes last, after the id and provenance');
assert.equal(first.provenance.source, 'vaquum/market_calendar'); assert.equal(first.provenance.revision, STAND_IN.revision);
assert.equal(first.provenance.file_sha256, STAND_IN.sha256); assert.equal(first.provenance.revision_id, REVISION);
assert.deepEqual(first.provenance.coverage, { start: '2030-03-04', end: '2030-03-16' }); assert.equal(first.provenance.tsv_sha256, sha(first.tsv));
assert.equal(await reader.nyse(), first); assert.equal(hub.asks.length, 1, 'a pinned revision is read once');
ok('the pinned file is read once and becomes the table named by its dataset and full revision');

const failsWith = async (pin, pattern, what, base = BASE) => {
  await assert.rejects(publishedCalendar({ pin, base }).nyse(), (e) => e instanceof CalendarError && pattern.test(e.message), what);
};
await failsWith({ ...STAND_IN, sha256: 'e'.repeat(64) }, /is not the pinned file/, 'bytes that are not the pinned SHA-256');
await failsWith({ ...STAND_IN, bytes: FILE.length + 1 }, /is not the pinned file/, 'bytes that are not the pinned size');
await failsWith({ ...STAND_IN, revision: 'd'.repeat(40) }, /answered 404/, 'another revision');
const other = fileOf({ projection_version: 'calendar/1', meta: META, records: SESSIONS });
hub.bytes = other;
await failsWith({ ...STAND_IN, sha256: sha(other), bytes: other.length }, /is not market_sessions\/1/, 'another projection');
hub.bytes = FILE; hub.status = 503;
const retried = publishedCalendar({ pin: STAND_IN, base: BASE });
await assert.rejects(retried.nyse(), /answered 503/);
hub.status = 200;
assert.equal((await retried.nyse()).tsv, built.tsv, 'a failed read is not kept');
await failsWith(STAND_IN, /did not answer/, 'a silent host', 'http://127.0.0.1:9');
assert.throws(() => publishedCalendar({ pin: { ...STAND_IN, revision: 'main' } }), /does not pin/);
ok('bytes other than the pinned file, other projections and silent hosts are refused, and a failed read is asked again');

// ---------------------------------------------------------------- the server

const children = new Set();
const work = await mkdtemp(join(tmpdir(), 'filang-calendar-'));
const standInPin = join(work, 'market-calendar.json');
await writeFile(standInPin, JSON.stringify(STAND_IN));
async function serve(env) {
  const child = spawn(process.execPath, [join(ROOT, 'query/serve.mjs')], { env: { ...process.env, HOST: '127.0.0.1', PORT: '0', FILANG_QUERY_ENGINE_DIR: engineDir(), CUBE_URL: '', ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  children.add(child); child.once('exit', () => children.delete(child));
  const line = await new Promise((resolve, reject) => { child.stdout.once('data', (d) => resolve(String(d))); child.once('exit', (c) => reject(Error(`server exited ${c}`))); });
  const port = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(line)?.[1];
  return { line, get: (path) => fetch(`http://127.0.0.1:${port}${path}`), stop: () => new Promise((done) => { child.once('exit', done); child.kill('SIGTERM'); }) };
}
try {
  const withHub = await serve({ FILANG_MARKET_CALENDAR_PIN: standInPin, FILANG_MARKET_CALENDAR_BASE: BASE });
  assert.match(withHub.line, new RegExp(`calendar vaquum/market_calendar@${STAND_IN.revision}`));
  const answer = await withHub.get('/calendar/nyse');
  assert.equal(answer.status, 200); assert.equal(answer.headers.get('cache-control'), 'no-store');
  const body = await answer.json();
  assert.equal(body.table, first.table); assert.equal(body.tsv, built.tsv); assert.equal(body.provenance.source, 'vaquum/market_calendar');
  assert.equal((await withHub.get('/calendar.mjs')).status, 404, 'the server’s own module is never served');
  await withHub.stop();
  const silent = await serve({ FILANG_MARKET_CALENDAR_PIN: standInPin, FILANG_MARKET_CALENDAR_BASE: 'http://127.0.0.1:9' });
  const refused = await silent.get('/calendar/nyse');
  assert.equal(refused.status, 502); assert.match((await refused.json()).error, /did not answer/);
  await silent.stop();
} finally { for (const c of children) c.kill('SIGKILL'); await rm(work, { recursive: true, force: true }); }
ok('the server hands out the table it built from the pinned file and says why when it cannot');

// The pinned file itself, read from Hugging Face.
const published = await publishedCalendar({ pin: PIN }).nyse();
assert.equal(published.table, `vaquum.market_calendar.${PIN.revision}`);
assert.deepEqual(published.provenance.coverage, { start: '2021-01-01', end: '2029-01-01' });
assert.equal(published.provenance.exchange, 'XNYS'); assert.equal(published.tsv.trimEnd().split('\n').length, published.provenance.sessions + 1);
ok(`the pinned file ${PIN.dataset}@${PIN.revision.slice(0, 12)} reads as ${published.provenance.sessions} sessions over ${published.provenance.coverage.start} … ${published.provenance.coverage.end}`);

// ---------------------------------------------------------------- the bench and the engine

// Bars for the fixture days, every 15 minutes from 00:00 UTC on 4 March to 12:00 UTC on 16 March 2030, all at one
// price: a fixture of close times, not market data.
const BAR = 900_000; const T0 = z('2030-03-04T00:00:00Z'); const T1 = z('2030-03-16T12:00:00Z');
const rows = ['open_ms,open,high,low,close,volume'];
for (let t = T0; t < T1; t += BAR) rows.push(`${t},100.00,100.00,100.00,100.00,1.0`);
const fixtureCsv = rows.join('\n') + '\n';
const fixtureProvenance = { instrument: 'Binance BTCUSDT spot', interval_ms: BAR, source: 'cube', window: '30d', window_name: 'Last 30 days', csv_sha256: sha(fixtureCsv), row_count: rows.length - 1 };

await install();
let calendarAnswer = () => Response.json({ table: first.table, tsv: first.tsv, provenance: first.provenance });
const site = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith('/bars?w=')) return Response.json({ csv: fixtureCsv, provenance: fixtureProvenance });
  if (url === '/calendar/nyse') return calendarAnswer();
  return site(input, init);
};
const bench = await import('/shared/filang.js');
const QUERY = (where) => `${bench.HEAD}\nfind ${bench.ANY_CLOSE}\nwhere ${where}`;
const stats = (where) => bench.engine.studyRows(QUERY(where), { limit: 1 }).clause_stats[0];

const window = await bench.load('30d');
assert.equal(window.calendar.table, first.table); assert.equal(window.calendar.error, undefined);
const pins = bench.engine.describeStudy(QUERY('weekday(nyse_regular) = fri')).manifest.pins.calendars;
assert.deepEqual(pins, [{ id: first.table, sha256: sha(first.tsv) }]);
ok('a cube window is asked with the published table, and the manifest pins its id and digest');

// What the table says, worked out here from the fixture's own days rather than read back from the engine.
const from = z('2030-03-04T05:00:00Z'); const to = z('2030-03-16T04:00:00Z');
const newYorkDate = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(t);
const closes = []; for (let t = T0 + BAR; t <= T1; t += BAR) closes.push(t);
const inside = closes.filter((t) => from <= t && t < to);
const fridays = inside.filter((t) => ['2030-03-08', '2030-03-15'].includes(newYorkDate(t))).length;
assert.deepEqual(stats('weekday(nyse_regular) = fri'), [fridays, inside.length - fridays, closes.length - inside.length]);
const sessionCloses = lines.slice(1).map((l) => Number(l.split('\t')[1]));
const tail = closes.filter((t) => sessionCloses.some((c) => c - 3_600_000 < t && t <= c)).length;
const tailKnown = closes.filter((t) => sessionCloses.some((c) => c - 3_600_000 < t && t <= c) || (from <= t && t + 3_600_000 <= to)).length;
assert.deepEqual(stats('session_tail(nyse_regular, last: 1h)'), [tail, tailKnown - tail, closes.length - tailKnown]);
assert.equal(tail, 9 * 4);
assert.equal(bench.nyText(z('2030-03-08T17:45:00Z')), 'FRI 12:45 EST');
assert.equal(bench.nyText(z('2030-03-06T15:00:00Z')), 'no session');
assert.equal(bench.nyText(z('2030-03-13T15:00:00Z')), 'WED 11:00 EDT');
assert.equal(bench.nyText(z('2030-03-04T03:00:00Z')), 'outside calendar');
ok('weekday and session_tail are known at every close the table covers, early close and closed day included');

calendarAnswer = () => Response.json({ table: published.table, tsv: published.tsv, provenance: published.provenance });
const recording = await bench.load('pinned');
assert.equal(recording.calendar.table, published.table);
// The recording's 14,496 closes all lie inside the published coverage, so no close is left undecided.
assert.deepEqual(stats('weekday(nyse_regular) = fri'), [2016, 12480, 0], 'the pinned recording asked with the published sessions');
ok('the pinned recording is asked with the published sessions, which decide every one of its closes');

calendarAnswer = () => Response.json({ error: 'vaquum/market_calendar answered 503' }, { status: 502 });
const failed = await bench.load('7d');
assert.equal(failed.calendar.table, undefined); assert.match(failed.calendar.error, /503/);
assert.throws(() => bench.engine.describeStudy(QUERY('weekday(nyse_regular) = fri')), /calendar/);
ok('without the published sessions the bench has no session table, says why, and the engine refuses session conditions');

standIn.close();
console.log('calendar: all checks passed');
