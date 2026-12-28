// Runs on GitHub Actions. Scores finished predictions, then makes new ones for every setup.
// The model is read out of index.html, so the page and this job can never disagree.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const out = process.argv[2];
if (!out) throw new Error('Usage: node predict.mjs <predictions.json>');
const html = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const core = html.split('/*CORE*/')[1]?.split('/*ENDCORE*/')[0];
if (!core) throw new Error('Model not found in index.html');
const { walk, band, score, levels, outcome, reading, reach, calls } = new Function(core + ';return{walk,band,score,levels,outcome,reading,reach,calls}')();

const MS = { '5m': 3e5, '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5 };
const HS = [1, 4, 12], BARS = 9000, KEEP = 200, MAX_FILL = 600;
const REST = 'https://data-api.binance.vision/api/v3/klines?symbol=PAXGUSDT';
const r2 = x => Math.round(x * 100) / 100, r4 = x => Math.round(x * 1e4) / 1e4;

async function getJSON(url) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise(f => setTimeout(f, 1500 * 2 ** i));
    }
  }
}
async function candles(tf) {
  let all = [], end = '';
  while (all.length < BARS) {
    const a = (await getJSON(`${REST}&interval=${tf}&limit=1000${end}`)).map(k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4] }));
    all = a.concat(all);
    if (a.length < 1000) break;
    end = '&endTime=' + (a[0].t - 1);
  }
  const now = Date.now();
  return all.filter(b => b.t + MS[tf] <= now).slice(-BARS);
}
// Long history: one letter per candle, so 90 days of every setup stays small.
// Letters a to l combine right/wrong/flat, in/out of range and live/late. A dot means no result.
const DAYS = 90, SEED_DAYS = 8;
function note(S, e, ms) {
  const code = 'abcdefghijkl'[(e.r === 1 ? 0 : e.r === -1 ? 2 : 4) + (e.in ? 0 : 1) + (e.late ? 6 : 0)];
  const H = S.hist ??= { t0: e.t, s: '' };
  const i = Math.round((e.t - H.t0) / ms);
  if (i < 0) return;
  H.s = H.s.padEnd(i, '.');
  H.s = H.s.slice(0, i) + code + H.s.slice(i + 1);
  const extra = H.s.length - Math.ceil(DAYS * 864e5 / ms);
  if (extra > 0) { H.s = H.s.slice(extra); H.t0 += extra * ms; }
}
const zero = () => ({ n: 0, ok: 0, up: 0, rn: 0, rin: 0 });

// A damaged file stops the run here, so a good record is never overwritten.
const state = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : { version: 1, started: Date.now(), setups: {} };
let done = 0;
const problems = [];

for (const tf of Object.keys(MS)) {
  try {
    const b = await candles(tf), ms = MS[tf];
    if (b.length < 400) throw new Error('only ' + b.length + ' candles');
    const at = new Map(b.map((x, i) => [x.t, i])), last = b.length - 1;
    for (const h of HS) {
      const S = state.setups[`${tf}|${h}`] ??= { live: zero(), late: zero(), e: [] };
      const m = walk(b, h, tf), trend = reading(b, m.atr);
      m.call = calls(m, trend);
      // Once per setup: replay the last days so every period has something to show. Counted as late, never as live.
      if (!S.seeded) {
        const first = S.e.length ? S.e[0].t : Infinity, old = S.hist;
        S.hist = undefined;
        for (let i = Math.max(300, last - Math.ceil(SEED_DAYS * 864e5 / ms)); i + h <= last && b[i].t < first; i++) {
          if (!m.call[i]) continue;
          const side = m.call[i], L = levels(b[i].c, side, m.w80[i]), o = outcome(b, i, h, side, b[i].c, L.sl, L.tp), q = band(b[i].c, m.w80[i], m.p[i]), z = b[i + h].c;
          const x = { t: b[i].t, r: o.r, in: z >= q.lo && z <= q.hi ? 1 : 0, late: 1 };
          note(S, x, ms);
          S.late.rn++; S.late.rin += x.in;
          if (o.r) { S.late.n++; if (o.r === 1) S.late.ok++; if ((o.r === 1) === (side > 0)) S.late.up++; }
        }
        if (old) {
          if (!S.hist) S.hist = old;
          else for (let i = 0; i < old.s.length; i++) if (old.s[i] !== '.') {
            const j = Math.round((old.t0 - S.hist.t0) / ms) + i;
            S.hist.s = S.hist.s.padEnd(j, '.');
            S.hist.s = S.hist.s.slice(0, j) + old.s[i] + S.hist.s.slice(j + 1);
          }
        }
        S.seeded = 1;
      }
      // New predictions. Candles skipped by a delayed run are added too, and flagged if the result was already known.
      const prev = S.e.length ? at.get(S.e.at(-1).t) : undefined;
      const from = prev === undefined ? last : Math.max(prev + 1, last - MAX_FILL);
      for (let i = from; i <= last; i++) {
        const q = band(b[i].c, m.w80[i], m.p[i]), L = levels(b[i].c, m.p[i] >= .5 ? 1 : -1, m.w80[i]), made = Date.now();
        const e = { t: b[i].t, made, p: r4(m.p[i]), c: b[i].c, sl: r2(L.sl), tp: r2(L.tp), tr: trend[i].st, lo: r2(q.lo), hi: r2(q.hi), r: m.call[i] ? null : 'wait' };
        if (made >= b[i].t + ms * (h + 1)) e.late = 1;
        S.e.push(e);
      }
      for (const e of S.e) {
        if (e.r !== null) continue;
        const i = at.get(e.t);
        if (i === undefined) { if (e.t < b[0].t) e.r = 'lost'; continue; }
        const side = e.p >= .5 ? 1 : -1;
        if (!e.why) {
          const o = outcome(b, i, h, side, e.c, e.sl, e.tp);
          if (o) { e.why = o.why; e.x = r2(o.x); e.f = o.r; }
        }
        const o2 = outcome(b, i, h, side, e.c, e.sl, e.tp), span = reach(b, i, o2 ? o2.j : last);
        if (span) { e.mn = r2(span[0]); e.mx = r2(span[1]); }
        const z = b[i + h];
        if (!z) continue;
        const T = e.late ? S.late : S.live;
        e.z = z.c; e.in = z.c >= e.lo && z.c <= e.hi ? 1 : 0;
        e.r = e.f; delete e.f;
        note(S, e, ms);
        T.rn++; T.rin += e.in;
        if (e.r) { T.n++; if (e.r === 1) T.ok++; const buy = side > 0 ? e.r : outcome(b, i, h, 1, e.c, e.tp, e.sl).r; if (buy === 1) T.up++; }
      }
      while (S.e.length > KEEP && S.e[0].r !== null) S.e.shift();
      const s = score(b, m, h);
      S.test = s && { n: s.n, acc: r4(s.acc), base: r4(s.base), cov: r4(s.cov), from: b[300].t };
    }
    done++;
    console.log(tf, 'ok,', b.length, 'candles, newest', new Date(b[last].t).toISOString());
  } catch (e) {
    problems.push(tf + ': ' + e.message);
    console.error(tf, 'failed:', e.message);
  }
}
if (!done) throw new Error('No timeframe could be updated');
state.updated = Date.now();
state.problems = problems;
writeFileSync(out, JSON.stringify(state));
