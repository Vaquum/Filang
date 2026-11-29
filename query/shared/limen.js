// What the bench hands Limen for a question: a rule-based Single-File Decoder in Limen's YAML, for `limen run`.
// The question goes in as written. Its choices are Filang's candidates, and Limen sweeps the candidate index.
// A `measure` horizon becomes how many bars a position is held after each match, and a `group by` becomes one question
// per group, swept as a choice. Limen's train, validation and test periods all end before the bench's window opens,
// so the question is tested on bars the bench never showed it.

/** Vaquum's BTCUSDT klines on Hugging Face, by bar length in seconds: the bars Limen reads. */
export const KLINES = Object.freeze({
  60: 'vaquum/binance_btcusdt_1m_klines', 900: 'vaquum/binance_btcusdt_15m_klines', 1800: 'vaquum/binance_btcusdt_30m_klines',
  3600: 'vaquum/binance_btcusdt_1h_klines', 7200: 'vaquum/binance_btcusdt_2h_klines', 14400: 'vaquum/binance_btcusdt_4h_klines',
});
/**
 * The first day Limen's periods start on, by bar length: the first day after the last missing bar in Vaquum's klines
 * (Binance's outage of 2023-03-24; checked 2026-11-29), and never before the published NYSE sessions begin. Limen's
 * backtest refuses a source with missing bars.
 */
export const FIRST_DAY = Object.freeze({ 60: '2023-03-25', 900: '2023-03-25', 1800: '2023-03-25', 3600: '2023-03-25', 7200: '2023-03-25', 14400: '2021-01-01' });
/** Per fill, in basis points: 5 fee and 5 slippage, so 20 a round trip. */
export const FEE_BPS = 5;
export const SLIP_BPS = 5;
const DAY = 86_400_000;
const SHORTEST_SPAN_DAYS = 180;

export class HandoffError extends Error {}

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The clause each group of a `group by` becomes: `E = key` for a category, `E` and `not E` for true and false. */
export function groupWheres(groupText, keys) {
  const known = keys.filter((key) => key !== 'unknown');
  if (known.length === 2 && known.includes('true') && known.includes('false')) return [groupText, `not ${groupText}`];
  return known.map((key) => `${groupText} = ${key}`);
}

/** Train, validation and test as whole UTC dates, 60/20/20 from `first` to the day the window opens. */
export function splitDates(first, windowStart) {
  const start = Date.parse(`${first}T00:00:00Z`);
  const end = Date.parse(`${day(windowStart)}T00:00:00Z`);
  const days = Math.round((end - start) / DAY);
  if (!(days >= SHORTEST_SPAN_DAYS)) {
    throw new HandoffError(`the window opens ${day(windowStart)}, leaving ${Math.max(0, days)} days from ${first} for Limen; at least ${SHORTEST_SPAN_DAYS} are needed`);
  }
  const at = (share) => day(start + Math.round(days * share) * DAY);
  return { train_start: first, train_end: at(0.6), val_start: at(0.6), val_end: at(0.8), test_start: at(0.8), test_end: day(end) };
}

// The horizons a `measure` argument names: a duration, a list or choice of them, or a `let` binding of one.
const durations = (value, lets) => (value?.k === 'dur' ? [value.ms]
  : ['vec', 'choices'].includes(value?.k) ? value.items.flatMap((item) => durations(item, lets))
    : value?.k === 'id' && lets.has(value.name) ? durations(lets.get(value.name), new Map()) : []);
const uses = (text, name) => new RegExp(`(^|[^\\w])${name}([^\\w]|$)`).test(text);

function name(texts) {
  let hash = 0x811c9dc5;
  for (const ch of texts.join('\n')) { hash ^= ch.codePointAt(0); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return `query_${hash.toString(16).padStart(8, '0')}`;
}

const quoted = (text) => JSON.stringify(text);
const block = (text, indent) => '|-\n' + text.split('\n').map((line) => ' '.repeat(indent) + line).join('\n');

/**
 * The Single-File Decoder for a question, as { yaml, plan }.
 * `ast` is the engine's syntax tree of the question, `candidatesOf(text)` the engine's candidates for a question text,
 * `groupKeys` the keys of its `group by` groups, `windowStart` the open time of the bench window's first bar, and
 * `definitions` the texts of definitions it calls. Limen is given the question without its `group by` and `measure`,
 * so its candidates are counted again on the text Limen gets: a choice that only a horizon used is a hold, not a candidate.
 */
export function limenSfd({ ast, candidatesOf, groupKeys = [], windowStart, definitions = [] }) {
  const barMs = ast.on.bar.ms;
  const seconds = barMs / 1000;
  if (ast.on.instrument.name !== 'BTCUSDT') throw new HandoffError(`Limen reads BTCUSDT; the question is on ${ast.on.instrument.name}`);
  const data = KLINES[seconds];
  if (!data) throw new HandoffError(`Limen has no BTCUSDT klines at ${ast.on.bar.text}`);
  // A binding the question keeps reading stays; one that only a horizon read goes with the `measure` line.
  const kept = [ast.find.text, ...ast.wheres.map((w) => w.text), ast.group?.text ?? ''].join('\n');
  const lets = ast.lets.filter((l) => uses(kept, l.name));
  const head = [`on ${ast.on.instrument.name} ${ast.on.bar.text}`, ...lets.map((l) => `let ${l.name} = ${l.value.text}`),
    `find ${ast.find.text}`, ...ast.wheres.map((w) => `where ${w.text}`)];
  const questions = ast.group ? groupWheres(ast.group.text, groupKeys).map((w) => [...head, `where ${w}`].join('\n')) : [head.join('\n')];
  if (!questions.length) throw new HandoffError(`group by ${ast.group.text} has no groups to sweep`);
  const bound = new Map(ast.lets.map((l) => [l.name, l.value]));
  const horizons = [...new Set(ast.measures.flatMap((m) => m.args.flatMap((a) => durations(a.value, bound))))].sort((a, b) => a - b);
  if (ast.measures.length && !horizons.length) throw new HandoffError(`no horizon could be read from ${ast.measures.map((m) => m.text).join(', ')}`);
  const late = horizons.find((ms) => ms % barMs);
  if (late !== undefined) throw new HandoffError(`the horizon ${late / 60_000}m is not a whole number of ${ast.on.bar.text} bars`);
  const holds = horizons.length ? horizons.map((ms) => ms / barMs) : [1];
  const candidates = candidatesOf(questions[0]);
  const differing = questions.find((text) => candidatesOf(text).length !== candidates.length);
  if (differing !== undefined) throw new HandoffError('the groups of the question have different candidates');
  const splits = splitDates(FIRST_DAY[seconds], windowStart);
  const runs = candidates.length;
  const rounds = questions.length * runs * holds.length;
  const id = name(questions);
  const lines = [
    "schema_version: '1.0'",
    'metadata:',
    `  name: ${id}`,
    '  mode: development',
    `  description: ${quoted(`From Query: ${ast.find.text}`)}`,
    'sfd:',
    '  manifest:',
    '    type: rule_based',
    '    data_source:',
    '      method: limen.data.HistoricalData.get_any_file',
    '      params:',
    `        file_path_or_url: ${data}`,
    '    split_dates:',
    ...Object.entries(splits).map(([key, value]) => `      ${key}: '${value}'`),
    '    indicators:',
    '      - func: limen.features.filang_pattern',
    '        params:',
    "          definition: '{question}'",
    "          candidate: '{candidate}'",
    "          hold_bars: '{hold_bars}'",
    `          interval_seconds: ${seconds}`,
    ...(definitions.length ? ['          definitions:', ...definitions.map((text) => `            - ${block(text, 14)}`)] : []),
    '    strategy:',
    '      conditions:',
    '        - id: entry',
    '          name: The question holds',
    '          type: threshold',
    '          column: filang_position',
    "          operator: '>='",
    '          value: 1',
    '      entry: entry',
    '    objective:',
    '      metric: backtest_total_return',
    '      direction: maximize',
    '    reference_architecture: limen.sfd.reference_architecture.rule_based.rule_based',
    '    backtest:',
    '      product:',
    '        kind: cash_spot',
    '        instrument: BTCUSDT',
    '        base_currency: BTC',
    '        quote_currency: USDT',
    '        quantity_step: 1.0e-05',
    '        min_notional: 5',
    `      source_interval_seconds: ${seconds}`,
    `      fee_bps: ${FEE_BPS}`,
    `      slip_bps: ${SLIP_BPS}`,
    '  params:',
    '    question:',
    ...questions.map((text) => `      - ${block(text, 8)}`),
    `    candidate: [${candidates.map((c) => c.index).join(', ')}]`,
    `    hold_bars: [${holds.join(', ')}]`,
    'uel:',
    `  output_path: ${id.replace('_', '-')}`,
    `  n_permutations: ${rounds}`,
    '  search_strategy:',
    '    type: grid',
    '  output_format: csv',
    'assessment:',
    '  metric: val_backtest_total_return',
    '  direction: maximize',
    '  top_k: 1',
    '  predict: true',
  ];
  return {
    yaml: lines.join('\n') + '\n',
    plan: { name: id, file: `${id}.yaml`, data, splits, questions, runs, labels: candidates.map((c) => c.label), holds,
      holdText: holds.map((n) => `${n} bar${n === 1 ? '' : 's'}`), rounds, barText: ast.on.bar.text, feeBps: FEE_BPS, slipBps: SLIP_BPS },
  };
}
