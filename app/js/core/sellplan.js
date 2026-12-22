// 賣股策略: when to sell which holding, how many shares, and how, so that the cash in bank accounts
// never runs short. Walks the same day-by-day simulation as the cash forecast; at each day the
// balance would fall below the safety buffer it plans one sale that covers the lowest point until
// the next money coming in, and works back from that day to the day the order has to be placed
// (settlement days plus the transfer to the bank account). Holdings are sold in a fixed order
// (cheapest to sell first) unless the ledger settings say otherwise.
import { live } from './model.js';
import { valueHolding } from './calc.js';
import { simulate, PLAN_DEFAULTS } from './plan.js';
import { plannedFlows, FORECAST_DEFAULTS, businessDaysBefore } from './forecast.js';
import { payDate } from './schedule.js';
import { round2, sum, ymd } from './util.js';

export const SELL_DEFAULTS = {
  days: 120, // how far ahead to plan
  floor: 0, // sell when the balance would drop below this
  buffer: 3000, // and sell enough to keep at least this much after the lowest point
  settleDays: { tw: 2, us: 2 }, // business days until the money arrives
  transferDays: 1, // business days to move it to the account that pays
  marginDays: 1, // extra business day for holidays and slow transfers
  limitDiscount: 1, // % below the price for the suggested limit order
  roundShares: 10, // round Taiwan sales up to a multiple of this
  maxTranches: 8,
  order: null, // symbols in the order to sell; default: Taiwan first, then the rest
  steps: {
    tw: ['在券商 App 下賣出委託（零股盤中 09:00～13:30），用限價單', '成交後 T+2 款項進交割帳戶', '轉到平常付款的銀行帳戶'],
    us: ['在券商 App 下複委託賣出，用限價單', '款項約 T+2 進外幣帳戶，營業時間內換匯成台幣', '轉到平常付款的銀行帳戶'],
  },
};

const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const isTw = (symbol) => /\.TWO?$/i.test(symbol);

/** Smallest price step on the Taiwan exchange (ETFs: 0.01 below 50, 0.05 above). */
export function tickSize(price, etf) {
  if (etf) return price < 50 ? 0.01 : 0.05;
  if (price < 10) return 0.01;
  if (price < 50) return 0.05;
  if (price < 100) return 0.1;
  if (price < 500) return 0.5;
  if (price < 1000) return 1;
  return 5;
}

function sellOrder(h, v, need, cfg, fee) {
  const tw = isTw(h.symbol);
  const etf = tw && /^00/.test(h.symbol);
  const tax = tw ? (etf ? 0.1 : 0.3) : 0;
  const rate = (tw ? fee.brokerFeeRate * fee.brokerDiscount : fee.usFeeRate) + tax;
  const fx = v.valueBase && v.value ? v.valueBase / v.value : 1;
  const unit = v.price * fx;
  const have = Number(h.left);
  const net = (shares) => {
    const gross = shares * unit;
    const cost = gross * rate / 100 + (tw ? Math.max(0, fee.brokerMinFee - gross * fee.brokerFeeRate * fee.brokerDiscount / 100) : 0);
    return { gross, cost, net: gross - cost };
  };
  let shares = tw ? Math.ceil(need / unit / (1 - rate / 100)) : Math.ceil(need / unit / (1 - rate / 100) * 100) / 100;
  while (shares > 1 && net(shares - (tw ? 1 : 0.01)).net >= need) shares = round2(shares - (tw ? 1 : 0.01));
  if (tw && cfg.roundShares > 1) shares = Math.ceil(shares / cfg.roundShares) * cfg.roundShares;
  shares = Math.min(shares, have);
  if (!(shares > 0)) return null;
  const n = net(shares);
  const limitRaw = v.price * (1 - cfg.limitDiscount / 100);
  const tick = tw ? tickSize(v.price, etf) : 0.01;
  const limit = round2(Math.floor(limitRaw / tick + 1e-9) * tick);
  return {
    symbol: h.symbol, name: h.name || h.symbol, market: tw ? 'tw' : 'us', currency: v.currency,
    shares, price: v.price, limit, gross: round2(n.gross), cost: round2(n.cost), net: round2(n.net),
    realized: round2(shares * (v.price - (Number(h.avgCost) || 0)) * fx),
    enough: n.net >= need - 0.5,
  };
}

/**
 * Where the money for a tranche goes, over the days it covers. Certain items are bills, billed card
 * statements and known income; estimates are day-to-day living, card charges not billed yet and
 * planned items. `certain` is what the certain items alone would need, so `extra` (sold - certain)
 * is what the estimates, the buffer and the rounding of whole shares add on top.
 */
function breakdown(window, startBal, buffer, need, net) {
  const flows = window.flatMap((d) => d.flows);
  const guess = (f) => f.estimated || f.planned;
  const out = flows.filter((f) => f.amount < 0);
  const inc = flows.filter((f) => f.amount > 0);
  let cum = 0;
  let minCum = 0;
  for (const d of window) {
    cum += sum(d.flows.filter((f) => !guess(f)), (f) => f.amount);
    if (cum < minCum) minCum = cum;
  }
  const certain = Math.max(0, round2(-(startBal + minCum)));
  return {
    start: round2(startBal),
    known: round2(-sum(out.filter((f) => !guess(f)), (f) => f.amount)),
    living: round2(sum(window, (d) => d.living)),
    estOther: round2(-sum(out.filter(guess), (f) => f.amount)),
    income: round2(sum(inc, (f) => f.amount)),
    incomeEst: round2(sum(inc.filter(guess), (f) => f.amount)),
    buffer, need, certain, extra: round2(net - certain),
  };
}

/** The same figures for the whole plan. */
function totalParts(tranches, cash) {
  if (!tranches.length) return null;
  const add = (k) => round2(sum(tranches, (t) => t.parts[k]));
  return {
    cash: round2(cash), known: add('known'), living: add('living'), estOther: add('estOther'),
    income: add('income'), incomeEst: add('incomeEst'), certain: add('certain'), extra: add('extra'),
  };
}

/**
 * The sell plan.
 *   tranches: in date order — needBy (the day the money has to be in the account), orderBy (the
 *             last day to place the orders), late (that day has already passed), need (what the
 *             sale has to cover), covers (the big payments it is for), orders (what to sell).
 *   remaining: shares left per holding after the plan; short: what the holdings could not cover.
 */
export function sellPlan(ledger, prices, today = ymd(), options = {}) {
  const cfg = { ...SELL_DEFAULTS, ...(ledger.settings?.sellPlan || {}), ...options };
  cfg.settleDays = { ...SELL_DEFAULTS.settleDays, ...(ledger.settings?.sellPlan?.settleDays || {}), ...(options.settleDays || {}) };
  const fee = { ...FORECAST_DEFAULTS, ...(ledger.settings?.forecast || {}) };
  const scenario = cfg.scenario || 'expected';
  const plan = { ...PLAN_DEFAULTS, ...(ledger.settings?.plan || {}) };
  const sim = simulate(ledger, prices, today, { ...plan, horizonDays: cfg.days }, plannedFlows(ledger, scenario));
  const days = sim.timeline;

  const pool = live(ledger.holdings).map((h) => ({ h, v: valueHolding(h, prices) }))
    .filter((x) => x.v.price > 0 && Number(x.h.shares) > 0)
    .map(({ h, v }) => ({ h: { ...h, left: Number(h.shares) }, v }));
  const rank = (x) => {
    const i = (cfg.order || []).indexOf(x.h.symbol);
    return i >= 0 ? i : 100 + (isTw(x.h.symbol) ? 0 : 1);
  };
  pool.sort((a, b) => rank(a) - rank(b));

  const tranches = [];
  let boost = 0;
  let prevLow = -1; // the window of a tranche starts after the previous one's lowest day
  let startBal = sim.cash.total;
  let short = 0;
  let truncated = false;
  for (let i = 0; i < days.length; i++) {
    if (days[i].balance + boost >= cfg.floor) continue;
    if (tranches.length >= cfg.maxTranches) { truncated = true; break; }
    // the stretch until the next money comes in (or a month when none does)
    let end = i + 1;
    while (end < days.length && end < i + 45 && !days[end].flows.some((f) => f.amount > 0)) end++;
    let low = Infinity;
    let lowDate = days[i].date;
    let lowIdx = i;
    for (let k = i; k < Math.min(end, days.length); k++) {
      if (days[k].balance + boost < low) { low = days[k].balance + boost; lowDate = days[k].date; lowIdx = k; }
    }
    const need = round2(cfg.buffer - low);
    const orders = [];
    let rest = need;
    for (const p of pool) {
      if (rest <= 0.5) break;
      const o = sellOrder(p.h, p.v, rest, cfg, fee);
      if (!o) continue;
      p.h.left = round2(p.h.left - o.shares);
      orders.push(o);
      rest = round2(rest - o.net);
    }
    const net = round2(sum(orders, (o) => o.net));
    const parts = breakdown(days.slice(prevLow + 1, Math.min(end, days.length)), startBal, cfg.buffer, need, net);
    prevLow = lowIdx;
    startBal = round2(low + net);
    if (rest > 0.5) short = round2(short + rest);
    const needBy = payDate(days[i].date); // a payment on a weekend is made the Friday before
    const lag = Math.max(...orders.map((o) => cfg.settleDays[o.market] + cfg.transferDays + cfg.marginDays), cfg.settleDays.tw + cfg.transferDays + cfg.marginDays);
    const orderByRaw = businessDaysBefore(needBy, lag);
    const causes = days.slice(Math.max(0, i - 7), end).flatMap((d) => d.flows).filter((f) => f.amount < 0).sort((a, b) => a.amount - b.amount).slice(0, 4)
      .sort((a, b) => a.date.localeCompare(b.date)).map((f) => ({ date: f.date, label: f.label, amount: f.amount }));
    tranches.push({
      needBy, orderBy: orderByRaw < today ? today : orderByRaw, late: orderByRaw < today, lowDate, coverUntil: days[Math.min(end, days.length - 1)].date,
      need, net, short: rest > 0.5 ? rest : 0, parts, causes, orders,
      // if prices fall 10% this many shares are needed instead
      ifDown10: orders.map((o) => ({ symbol: o.symbol, shares: o.market === 'tw' ? Math.ceil(o.shares / 0.9) : round2(o.shares / 0.9) })),
    });
    boost = round2(boost + net);
    if (!orders.length) break;
  }

  return {
    today, until: sim.until, scenario, cfg, cash: sim.cash, tranches, short, truncated, parts: totalParts(tranches, sim.cash.total),
    totalNet: round2(sum(tranches, (t) => t.net)),
    remaining: pool.map((p) => ({ symbol: p.h.symbol, name: p.h.name || p.h.symbol, shares: p.h.left, sold: round2(Number(p.h.shares) - p.h.left) })),
    steps: cfg.steps,
  };
}

const WEEKDAY = '日一二三四五六';
const mdw = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}（週${WEEKDAY[new Date(`${d}T00:00:00Z`).getUTCDay()]}）`;

/**
 * Overview reminders for sell orders that have to be placed soon (computed from the plan each time,
 * so they follow prices and spending instead of going stale).
 */
export function sellReminders(plan, today, withinDays = 7) {
  const left = (d) => Math.round((Date.parse(d) - Date.parse(today)) / 86400000);
  return plan.tranches.filter((t) => left(t.orderBy) <= withinDays).map((t) => {
    const days = left(t.orderBy);
    const what = t.orders.map((o) => `${o.name} ${o.shares} 股（限價不低於 ${o.limit}）`).join('、');
    const when = t.late || days <= 0 ? '今天就要下單' : `${mdw(t.orderBy)}前下單`;
    return { level: t.late || days <= 2 ? 'critical' : 'warning', text: `賣股：${when}，${what}，約得 ${Math.round(t.net).toLocaleString('en-US')}，${mdw(t.needBy)}前要有錢` };
  });
}
