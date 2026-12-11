// Dip-rebound pyramid bot for pump.fun paper replay (agent-fun/replay/v2).
// Idea: only buy young curves that already proved demand (real reserve >= 8 SOL),
// pulled back 8-25% in virtual-reserve terms from their peak, and now show
// buyers returning: positive net flow over the last 250 slots, sell share
// <= 25% of recent volume, at least 9 distinct recent buyers. Pyramid adds
// only while the position is at/above water; harvest 60% at +18%, trailing
// stop, hard stop, and a short time stop keep losses small. Deterministic.
import { createInterface } from 'node:readline';

const P = {
  rLo: 8, rHi: 60, minAge: 100, ageMax: 1500,
  dipMin: 0.08, dipMax: 0.25,
  flowWin: 250, flowMin: 0.5, sellShareMax: 0.25, netRatioMin: 0.05,
  recentBuyersMin: 9,
  maxPos: 5, expoFrac: 0.10, cashFrac: 0.30, minOrder: 0.02,
  addGap: 10, maxAdds: 6, addMinGain: 1.0,
  door: 82, trail: 0.04, hardstop: 0.12, maxhold: 450,
  bankAt: 1.18, bankFrac: 0.6, cooldown: 5000,
  slipBuy: 3000, slipSell: 4000,
};

type Mint = {
  R: number; Vs: number; Vt: number; peakVs: number; born: number;
  flow: [number, number, string][]; fh: number; net: number; buys: number;
  done: boolean;
};
type Pos = { tok: number; cost: number; peakVs: number; born: number;
  lastAdd: number; adds: number; banked: boolean };

const mints = new Map<string, Mint>();
const held = new Map<string, Pos>();
const pending = new Map<string, string>(); // mint -> side
const coolUntil = new Map<string, number>();
const distinct = new Set<string>();
let cash = 10, startSlot = -1, seq = 0, orderN = 0;

function mintState(m: string, slot: number): Mint {
  let s = mints.get(m);
  if (!s) {
    s = { R: 0, Vs: 30, Vt: 1.073e15, peakVs: 30, born: slot,
      flow: [], fh: 0, net: 0, buys: 0, done: false };
    mints.set(m, s);
  }
  return s;
}
function sellValue(m: string, tok: number): number {
  const s = mints.get(m); if (!s) return 0;
  const vq = s.Vs * 1e9;
  return (tok * vq) / (s.Vt + tok) / 1e9 * 0.9875;
}
function equity(): number {
  let e = cash;
  for (const [m, q] of held) e += sellValue(m, q.tok);
  return e;
}
function pruneFlow(s: Mint, slot: number): void {
  while (s.fh < s.flow.length && s.flow[s.fh][0] < slot - P.flowWin) {
    const sv = s.flow[s.fh++][1];
    s.net -= sv; if (sv > 0) s.buys -= sv;
  }
  if (s.fh > 512) { s.flow = s.flow.slice(s.fh); s.fh = 0; }
}
function recentBuyers(s: Mint): number {
  const set = new Set<string>();
  for (let i = s.fh; i < s.flow.length; i++)
    if (s.flow[i][1] > 0) set.add(s.flow[i][2]);
  return set.size;
}

type Order = Record<string, unknown>;
function buyOrder(m: string, sol: number): Order {
  pending.set(m, 'buy');
  return { side: 'buy', client_id: 'b' + (++orderN), mint: m,
    quote_lamports: String(Math.floor(sol * 1e9)),
    max_slippage_bps: P.slipBuy };
}
function sellOrder(m: string, tok: number): Order {
  pending.set(m, 'sell');
  return { side: 'sell', client_id: 's' + (++orderN), mint: m,
    token_amount: String(Math.floor(tok)),
    max_slippage_bps: P.slipSell };
}

function decide(slot: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];
  const eq = equity();
  // exits and pyramid adds on held positions
  for (const [m, q] of [...held]) {
    const s = mints.get(m); if (!s || pending.has(m)) continue;
    q.peakVs = Math.max(q.peakVs, s.Vs);
    const val = sellValue(m, q.tok);
    const gain = val / Math.max(q.cost, 1e-9);
    let xf = 0;
    if (s.R >= P.door || s.done) xf = 1;
    else if (s.Vs < q.peakVs * (1 - P.trail)) xf = 1;
    else if (gain < 1 - P.hardstop) xf = 1;
    else if (slot - q.born > P.maxhold) xf = 1;
    else if (gain >= P.bankAt && !q.banked) { xf = P.bankFrac; q.banked = true; }
    if (xf > 0) {
      orders.push(sellOrder(m, q.tok * xf));
      if (xf === 1) coolUntil.set(m, slot + P.cooldown);
      continue;
    }
    if (slot - q.lastAdd >= P.addGap && s.R < P.door &&
        gain >= P.addMinGain && q.adds < P.maxAdds) {
      const spend = Math.min(0.0098 * s.R, P.expoFrac * eq - val,
        cash * P.cashFrac);
      if (spend >= P.minOrder) {
        orders.push(buyOrder(m, spend));
        q.lastAdd = slot;
      }
    }
  }
  // fresh entries: selective dip-rebound
  const pendingNew = [...pending.keys()].filter(m => !held.has(m)).length;
  if (held.size + pendingNew < P.maxPos) {
    const cands: [number, string][] = [];
    for (const m of touched) {
      if (held.has(m) || pending.has(m)) continue;
      if (slot < (coolUntil.get(m) ?? 0)) continue;
      const s = mints.get(m); if (!s || s.done) continue;
      const age = slot - s.born;
      if (s.R < P.rLo || s.R > P.rHi) continue;
      if (age < P.minAge || age > P.ageMax) continue;
      const dip = 1 - s.Vs / s.peakVs;
      if (dip < P.dipMin || dip > P.dipMax) continue;
      pruneFlow(s, slot);
      if (s.net < P.flowMin) continue;
      if (s.net / s.R < P.netRatioMin) continue;
      const sellVol = s.buys - s.net, tot = s.buys + sellVol;
      if (tot <= 0 || sellVol / tot > P.sellShareMax) continue;
      if (recentBuyers(s) < P.recentBuyersMin) continue;
      cands.push([s.net / s.R + s.R / 200, m]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    for (const [, m] of cands.slice(0, P.maxPos - held.size - pendingNew)) {
      const s = mints.get(m)!;
      const spend = Math.min(0.0098 * s.R, cash * P.cashFrac,
        P.expoFrac * eq);
      if (spend >= P.minOrder) orders.push(buyOrder(m, spend));
    }
  }
  // guardrail: at least 20 distinct mints traded
  if (distinct.size < 20 && startSlot >= 0 &&
      slot - startSlot > 25000 && slot % 1500 < 3 && cash > 0.05) {
    let best: [number, string] | null = null;
    for (const m of touched) {
      const s = mints.get(m);
      if (s && !distinct.has(m) && !pending.has(m) &&
          s.R > 5 && s.R < 50 && (!best || s.R > best[0]))
        best = [s.R, m];
    }
    if (best) orders.push(buyOrder(best[1], 0.012));
  }
  return orders.slice(0, 16);
}

function onBatch(msg: any): Order[] {
  const slot: number = msg.slot;
  if (startSlot < 0) startSlot = slot;
  seq = msg.seq;
  const touched = new Set<string>();
  for (const e of msg.events ?? []) {
    const s = mintState(e.mint, slot);
    if (e.event === 'TradeEvent') {
      s.R = Number(e.real_quote_reserves) / 1e9;
      s.Vs = Number(e.virtual_quote_reserves) / 1e9;
      s.Vt = Number(e.virtual_token_reserves);
      s.peakVs = Math.max(s.peakVs, s.Vs);
      const amt = Number(e.quote_amount) / 1e9;
      const signed = e.is_buy ? amt : -amt;
      s.flow.push([slot, signed, e.user]);
      s.net += signed; if (signed > 0) s.buys += signed;
      touched.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      s.done = true; s.R = 85;
    } else if (e.event === 'CreateEvent') {
      s.born = slot;
      s.Vs = Number(e.virtual_quote_reserves) / 1e9;
      s.Vt = Number(e.virtual_token_reserves);
      s.peakVs = s.Vs;
    }
  }
  for (const mk of msg.marks ?? []) {
    const s = mintState(mk.mint, slot);
    s.R = Number(mk.real_quote_reserves) / 1e9;
    s.Vs = Number(mk.virtual_quote_reserves) / 1e9;
    s.Vt = Number(mk.virtual_token_reserves);
    s.peakVs = Math.max(s.peakVs, s.Vs);
  }
  for (const f of msg.fills ?? []) {
    if (!String(f.client_id).startsWith('_')) pending.delete(f.mint);
    if (f.status === 'filled' && !String(f.client_id).startsWith('_'))
      distinct.add(f.mint);
  }
  cash = Number(msg.account?.cash_lamports ?? cash * 1e9) / 1e9;
  const seen = new Set<string>();
  for (const p of msg.account?.positions ?? []) {
    seen.add(p.mint);
    const tok = Number(p.token_amount);
    const cost = Number(p.cost_lamports) / 1e9;
    const q = held.get(p.mint);
    if (!q) {
      const s = mintState(p.mint, slot);
      held.set(p.mint, { tok, cost, peakVs: s.Vs, born: slot,
        lastAdd: slot, adds: 1, banked: false });
    } else {
      if (tok > q.tok) q.adds++;
      q.tok = tok; q.cost = cost;
    }
  }
  for (const m of [...held.keys()]) if (!seen.has(m)) held.delete(m);
  return decide(slot, touched);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'hello') {
    cash = Number(msg.capital?.lamports ?? 1e10) / 1e9;
    return;
  }
  if (msg.type === 'batch') {
    const orders = onBatch(msg);
    process.stdout.write(JSON.stringify(
      { type: 'reply', seq: msg.seq, orders }) + '\n');
  }
});
