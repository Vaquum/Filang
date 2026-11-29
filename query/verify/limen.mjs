// The Single-File Decoder the bench hands Limen, checked on the engine and the pinned recording with the published
// NYSE sessions. Every question in the file must be one the engine reads with the candidates the plan names, a
// `group by` must become one question per group whose matches are that group's cases, `measure` horizons must become
// whole-bar holds, and the periods must end the day the window opens, after the last missing bar of Vaquum's klines.
// The file is checked by Limen in its own CI (`limen validate`, `limen run`); here it is checked as text.
// Run from the repository root, after study/prepare_recording.py and bindings/build.py: node query/verify/limen.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { publishedCalendar } from '../calendar.mjs';
import { FIRST_DAY, HandoffError, KLINES, groupWheres, limenSfd, splitDates } from '../shared/limen.js';
import { ROOT, engineDir, recordingFile } from './site.mjs';

const ok = (what) => console.log(`ok  ${what}`);
const { FilangEngine } = await import(join(engineDir(), 'index.mjs'));
const engine = await FilangEngine.create(await readFile(join(engineDir(), 'filang_engine.wasm')));
engine.loadCsv(await readFile(recordingFile(), 'utf8'), 900_000);
const calendar = await publishedCalendar({ pin: JSON.parse(await readFile(join(ROOT, 'study/market-calendar.json'), 'utf8')) }).nyse();
engine.setCalendar(calendar.tsv, { table: calendar.table });
const OPENS = Date.parse('2025-01-01T00:00:00Z');

const handoff = (text, windowStart = OPENS) => {
  const d = engine.describeStudy(text);
  const groupKeys = d.ast.group ? engine.studyRows(text, { candidate: 0, limit: 1 }).group_labels.map((g) => g.key) : [];
  return limenSfd({ ast: d.ast, candidatesOf: (question) => engine.describeStudy(question).candidates, groupKeys, windowStart });
};
// The questions of the file, read back from its `question:` list of block scalars.
const questionsOf = (yaml) => {
  const lines = yaml.split('\n'); const out = []; let i = lines.indexOf('    question:') + 1;
  while (lines[i] === '      - |-') { const body = []; i++; while (lines[i]?.startsWith('        ')) body.push(lines[i++].slice(8)); out.push(body.join('\n')); }
  return out;
};
// A key's value at a given indent: the sweep's parameters sit four spaces in, the manifest's settings deeper.
const field = (yaml, key, indent) => yaml.split('\n').find((line) => line.startsWith(`${' '.repeat(indent)}${key}: `))?.slice(indent + key.length + 2);

// ---------------------------------------------------------------- one question, its choices and its horizons

const plain = 'on BTCUSDT 15m\nlet span = {4h | 12h}\nfind wick_rejection(body_max: 35%, wick_min: 45%)\nwhere range_multiple(over: span, min: 1.5)\nmeasure close_return(after: [1h, 4h])';
const one = handoff(plain);
assert.deepEqual(one.plan.questions, [plain.split('\nmeasure')[0]]);
assert.deepEqual(questionsOf(one.yaml), one.plan.questions);
assert.equal(engine.check(one.plan.questions[0]).candidates, 2);
assert.equal(one.plan.runs, 2); assert.deepEqual(one.plan.labels, ['span=4h', 'span=12h']);
assert.deepEqual(one.plan.holds, [4, 16]); assert.equal(one.plan.rounds, 4);
assert.equal(field(one.yaml, 'candidate', 4), '[0, 1]'); assert.equal(field(one.yaml, 'hold_bars', 4), '[4, 16]');
assert.equal(field(one.yaml, 'n_permutations', 2), '4'); assert.equal(field(one.yaml, 'file_path_or_url', 8), KLINES[900]);
assert.equal(field(one.yaml, 'interval_seconds', 10), '900'); assert.equal(field(one.yaml, 'source_interval_seconds', 6), '900');
assert.equal(field(one.yaml, 'fee_bps', 6), '5'); assert.equal(field(one.yaml, 'slip_bps', 6), '5');
assert.match(one.yaml, /\n {10}definition: '\{question\}'\n {10}candidate: '\{candidate\}'\n {10}hold_bars: '\{hold_bars\}'\n/);
assert.ok(!one.yaml.includes('measure'), 'the outcome horizons become holds, not part of the question');
ok('a question goes in as written, its choices are the candidates Limen sweeps, and its horizons become 4- and 16-bar holds');

// A choice only a horizon reads is a hold Limen sweeps, not a candidate: the file's candidates are those of the text
// Limen gets, and a binding only `measure` read leaves with it.
const sweeps = [
  ['on BTCUSDT 15m\nfind hammer\nmeasure close_return(after: {1h | 4h})', 2, [0], [4, 16], 'on BTCUSDT 15m\nfind hammer'],
  ['on BTCUSDT 15m\nlet h = {1h | 4h}\nfind hammer\nmeasure close_return(after: h)', 2, [0], [4, 16], 'on BTCUSDT 15m\nfind hammer'],
  ['on BTCUSDT 15m\nlet h = 4h\nfind hammer\nmeasure close_return(after: h)', 1, [0], [16], 'on BTCUSDT 15m\nfind hammer'],
  ['on BTCUSDT 15m\nlet w = {4h | 12h}\nfind hammer\nwhere range_multiple(over: w, min: 1.5)\nmeasure close_return(after: w)', 2, [0, 1], [16, 48],
    'on BTCUSDT 15m\nlet w = {4h | 12h}\nfind hammer\nwhere range_multiple(over: w, min: 1.5)'],
];
for (const [text, asked, candidates, holds, question] of sweeps) {
  assert.equal(engine.describeStudy(text).candidates.length, asked, text);
  const sfd = handoff(text);
  assert.deepEqual(sfd.plan.questions, [question], text);
  assert.equal(field(sfd.yaml, 'candidate', 4), `[${candidates.join(', ')}]`, text);
  assert.deepEqual(sfd.plan.holds, holds, text);
  assert.equal(sfd.plan.rounds, candidates.length * holds.length, text);
  assert.equal(engine.describeStudy(question).candidates.length, candidates.length, text);
}
ok('a horizon choice or a horizon bound by let becomes holds, and the candidates are those of the question Limen gets');

// ---------------------------------------------------------------- group by becomes one question per group

// The closes a question matches, and for a grouped question each match's group.
const matched = (text) => engine.study(text, { candidate: 0 }).results[0];
for (const [group, keys] of [['completed_trend(frame: 4h)', ['up', 'down', 'flat']], ['weekday(nyse_regular)', ['mon', 'tue', 'wed', 'thu', 'fri', 'closed']],
  ['session_tail(nyse_regular, last: 1h)', ['true', 'false']]]) {
  const grouped = `on BTCUSDT 15m\nfind wick_rejection(body_max: 35%, wick_min: 45%)\ngroup by ${group}\nmeasure close_return(after: 1h)`;
  const sfd = handoff(grouped);
  assert.equal(sfd.plan.questions.length, keys.length, group);
  assert.deepEqual(questionsOf(sfd.yaml), sfd.plan.questions);
  const byGroup = new Map();
  for (const r of matched(grouped).rows) if (r.group !== 'unknown') byGroup.set(r.group, [...(byGroup.get(r.group) ?? []), r.t]);
  sfd.plan.questions.forEach((question, k) => {
    assert.equal(engine.check(question).candidates, 1);
    assert.deepEqual(matched(question).anchors, byGroup.get(keys[k]) ?? [], `${group} = ${keys[k]}`);
  });
  assert.equal(sfd.plan.rounds, keys.length); assert.deepEqual(sfd.plan.holds, [4]);
}
assert.deepEqual(groupWheres('held(quiet_range(width_max: 2.5%), for: 48h)', ['true', 'false', 'unknown']),
  ['held(quiet_range(width_max: 2.5%), for: 48h)', 'not held(quiet_range(width_max: 2.5%), for: 48h)']);
ok('a group by becomes one question per group, and each question matches exactly that group\'s cases; unknown is not a group');

// ---------------------------------------------------------------- periods

assert.deepEqual(one.plan.splits, { train_start: '2023-03-25', train_end: '2024-04-17', val_start: '2024-04-17', val_end: '2024-08-24', test_start: '2024-08-24', test_end: '2025-01-01' });
assert.equal(FIRST_DAY[14400], '2021-01-01');
assert.deepEqual(splitDates(FIRST_DAY[14400], Date.parse('2026-11-01T06:00:00Z')), { train_start: '2021-01-01', train_end: '2024-07-02', val_start: '2024-07-02', val_end: '2025-09-01', test_start: '2025-09-01', test_end: '2026-11-01' });
assert.throws(() => splitDates(FIRST_DAY[900], Date.parse('2023-06-01T00:00:00Z')), (e) => e instanceof HandoffError && /68 days from 2023-03-25/.test(e.message));
ok('train, validation and test are 60/20/20 from the first regular day to the day the window opens, and too short a span is refused');

// ---------------------------------------------------------------- refusals

// The engine already refuses a horizon off its own grid; the hand-off is checked on the description it would get.
const described = engine.describeStudy(plain).ast;
const on = (text, ms) => ({ ...described, on: { instrument: { name: 'BTCUSDT' }, bar: { text, ms } } });
assert.throws(() => limenSfd({ ast: on('4h', 14_400_000), candidates: [{ index: 0, label: '' }], windowStart: OPENS }), (e) => e instanceof HandoffError && /60m is not a whole number of 4h bars/.test(e.message));
assert.throws(() => limenSfd({ ast: on('5m', 300_000), candidates: [{ index: 0, label: '' }], windowStart: OPENS }), (e) => e instanceof HandoffError && /no BTCUSDT klines at 5m/.test(e.message));
ok('a horizon that is not whole bars, a bar size Limen has no klines for, and a window too close to the first regular day are refused');

console.log('limen: all checks passed');
