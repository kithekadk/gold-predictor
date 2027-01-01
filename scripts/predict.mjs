// Runs on GitHub Actions. Scores finished predictions, then makes new ones for every setup.
// The model is read out of index.html, so the page and this job can never disagree.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const out = process.argv[2];
if (!out) throw new Error('Usage: node predict.mjs <predictions.json>');
const html = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const core = html.split('/*CORE*/')[1]?.split('/*ENDCORE*/')[0];
if (!core) throw new Error('Model not found in index.html');
const { walk, band, score, levels, outcome, reading, reach, calls, marketOpen, closedWhy, nextOpen, barOpen } = new Function(core + ';return{walk,band,score,levels,outcome,reading,reach,calls,marketOpen,closedWhy,nextOpen,barOpen}')();

const MS = { '5m': 3e5, '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5 };
const HS = [1, 4, 12], BARS = 9000, KEEP = 200;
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
    all = a.filter(b => barOpen(b.t, tf)).concat(all);
    if (a.length < 1000) break;
    end = '&endTime=' + (a[0].t - 1);
  }
  const now = Date.now();
  return all.filter(b => b.t + MS[tf] <= now).slice(-BARS);
}
// Long history: one letter per candle, so 90 days of every setup stays small.
// Letters a to f combine right/wrong/flat and in/out of range. A dot means no result.
const DAYS = 90;
function note(S, e, ms) {
  const code = 'abcdef'[(e.r === 1 ? 0 : e.r === -1 ? 2 : 4) + (e.in ? 0 : 1)];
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
const open = marketOpen(Date.now());
console.log(open ? 'Gold is trading' : `Gold is closed (${closedWhy(Date.now())}). No new predictions until ${new Date(nextOpen(Date.now())).toISOString()}`);
let done = 0;
const problems = [];

for (const tf of Object.keys(MS)) {
  try {
    const b = await candles(tf), ms = MS[tf];
    if (b.length < 400) throw new Error('only ' + b.length + ' candles');
    const at = new Map(b.map((x, i) => [x.t, i])), last = b.length - 1;
    for (const h of HS) {
      const S = state.setups[`${tf}|${h}`] ??= { live: zero(), e: [], liveOnly: 1, tradingOnly: 1 };
      const m = walk(b, h, tf), trend = reading(b, m.atr);
      m.call = calls(m, trend);
      // One-time clean-up: keep only calls made while their candle was the newest one, then score them again.
      if (!S.liveOnly) {
        S.e = S.e.filter(e => !e.late && e.made < e.t + 2 * ms);
        for (const e of S.e) if (e.r !== 'wait') { e.r = null; for (const k of ['why', 'x', 'z', 'in', 'f', 'mn', 'mx']) delete e[k]; }
        S.live = zero();
        for (const k of ['late', 'hist', 'seeded', 'wt', 'at']) delete S[k];
        S.liveOnly = 1;
      }
      // One-time clean-up: drop predictions made while gold was closed and score the rest on trading candles only.
      if (!S.tradingOnly) {
        S.e = S.e.filter(e => barOpen(e.t, tf) && marketOpen(e.made));
        for (const e of S.e) if (e.r !== 'wait') { e.r = null; for (const k of ['why', 'x', 'z', 'in', 'f', 'mn', 'mx']) delete e[k]; }
        S.live = zero();
        delete S.hist;
        S.tradingOnly = 1;
      }
      // Live predictions only: one for the candle that has just closed. Candles missed between runs are never filled in.
      const made = Date.now(), x = b[last];
      if (open && made < x.t + 2 * ms && !S.e.some(e => e.t === x.t)) {
        const side = m.p[last] >= .5 ? 1 : -1, q = band(x.c, m.w80[last], m.p[last]), L = levels(x.c, side, m.w80[last]);
        S.e.push({ t: x.t, made, p: r4(m.p[last]), c: x.c, sl: r2(L.sl), tp: r2(L.tp), tr: trend[last].st, lo: r2(q.lo), hi: r2(q.hi), r: m.call[last] ? null : 'wait' });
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
        const T = S.live;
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
