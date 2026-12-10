// Built-in facts and features (Rule Language 1.5, 1.6 and section 2).
// A value of `undefined` means "missing".

const MINUTE = 60000;
const DAY = 86400000;
const OUT = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const OUT_SET = new Set(OUT);

/** Value at a dotted path; absent, null, or reached through a non-object -> undefined. */
export function getPath(obj, path) {
  let cur = obj;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur === null ? undefined : cur;
}

const tsMs = (e) => Date.parse(e.ts);
const typeKey = (v) => `${typeof v}:${String(v)}`;
const amountOf = (e) => (typeof e.amount === 'number' ? e.amount : undefined);

// ---------------------------------------------------------------- feature specs
// types: event types that count; key: path shared with the current event;
// window: minutes (null = whole night); current: current event also counts if it qualifies;
// filter: extra condition on a counted event; agg: how the counted events are combined.
const SPECS = {};
function def(name, spec) { SPECS[name] = spec; }

const isFailedLogin = (e) => e.success === false;
const isOkLogin = (e) => e.success === true;

def('f.agents_90m', { types: ['MFS_CASHOUT'], key: 'account_id', window: 90, current: true, agg: { distinct: 'agent_id' } });
def('f.bills_20m', { types: ['BILL_PAY'], key: 'account_id', window: 20, agg: 'count' });
def('f.card_30m', { types: ['CARD_TXN'], key: 'card_id', window: 30, agg: 'count' });
def('f.card_cnt_5m', { types: ['CARD_TXN'], key: 'card_id', window: 5, agg: 'count' });
def('f.card_count_10m', { types: ['CARD_TXN'], key: 'card_id', window: 10, agg: 'count' });
def('f.card_max_120m', { types: ['CARD_TXN'], key: 'card_id', window: 120, current: true, agg: 'max' });
def('f.card_max_30m', { types: ['CARD_TXN'], key: 'card_id', window: 30, agg: 'max' });
def('f.card_txn_15m', { types: ['CARD_TXN'], key: 'card_id', window: 15, agg: 'count' });
def('f.cash_count_60m', { types: ['MFS_CASHOUT'], key: 'customer.id', window: 60, agg: 'count' });
def('f.cash_max_45m', { types: ['MFS_CASHOUT'], key: 'account_id', window: 45, agg: 'max' });
def('f.cashouts_10m', { types: ['MFS_CASHOUT'], key: 'account_id', window: 10, agg: 'count' });
def('f.cp_senders_30m', { types: ['TRANSFER'], key: 'counterparty.account_id', window: 30, current: true, agg: { distinct: 'account_id' } });
def('f.cust_amt_60m', { types: ['TRANSFER', 'LOGIN'], key: 'customer.id', window: 60, agg: 'sum' });
def('f.dev_big_60m', { types: ['TRANSFER', 'MFS_CASHOUT'], key: 'device_id', window: 60, filter: (e) => amountOf(e) !== undefined && e.amount >= 10000, agg: 'count' });
def('f.dev_fail_30m', { types: ['LOGIN'], key: 'device_id', window: 30, filter: isFailedLogin, agg: 'count' });
def('f.dev_people_60m', { types: ['LOGIN', 'TRANSFER'], key: 'device_id', window: 60, agg: { distinct: 'customer.id' } });
def('f.devices_60m', { types: ['LOGIN'], key: 'customer.id', window: 60, agg: { distinct: 'device_id' } });
def('f.failed_25m', { types: ['LOGIN'], key: 'customer.id', window: 25, filter: isFailedLogin, agg: 'count' });
for (const n of [20, 30, 45, 60]) {
  def(`f.failed_logins_${n}m`, { types: ['LOGIN'], key: 'customer.id', window: n, filter: isFailedLogin, agg: 'count' });
}
def('f.last_memo', { types: ['TRANSFER'], key: 'account_id', window: null, agg: { latest: 'memo' } });
def('f.last_out_memo', { types: ['TRANSFER', 'MFS_CASHOUT'], key: 'account_id', window: null, agg: { latest: 'memo' } });
def('f.last_reset_method', { types: ['PASSWORD_RESET'], key: 'customer.id', window: null, agg: { latest: 'method' } });
def('f.mins_since_device_change', { types: ['DEVICE_CHANGE'], key: 'customer.id', window: null, agg: 'minsSince' });
def('f.mins_since_fail', { types: ['LOGIN'], key: 'customer.id', window: null, filter: isFailedLogin, agg: 'minsSince' });
def('f.mins_since_login', { types: ['LOGIN'], key: 'customer.id', window: null, filter: isOkLogin, agg: 'minsSince' });
def('f.mins_since_out', { types: OUT, key: 'account_id', window: null, agg: 'minsSince' });
def('f.mins_since_reset', { types: ['PASSWORD_RESET'], key: 'customer.id', window: null, agg: 'minsSince' });
def('f.mins_since_sim_swap', { types: ['SIM_SWAP'], key: 'customer.id', window: null, agg: 'minsSince' });
def('f.new_device', { types: ['DEVICE_CHANGE'], key: 'customer.id', window: null, agg: { latest: 'new_device_id' } });
def('f.out_cnt_60m', { types: OUT, key: 'account_id', window: 60, agg: 'count' });
for (const n of [10, 15, 20, 25, 30]) {
  def(`f.out_count_${n}m`, { types: OUT, key: 'account_id', window: n, agg: 'count' });
}
def('f.out_new_sum_90m', { types: ['TRANSFER'], key: 'account_id', window: 90, filter: (e) => getPath(e, 'counterparty.first_seen') === undefined, agg: 'sum' });
def('f.out_sum_30m_inc', { types: OUT, key: 'account_id', window: 30, current: true, agg: 'sum' });
for (const n of [15, 30, 60, 90]) {
  def(`f.out_sum_${n}m`, { types: OUT, key: 'account_id', window: n, agg: 'sum' });
}
def('f.payers_60m', { types: ['TRANSFER'], key: 'counterparty.account_id', window: 60, agg: { distinct: 'account_id' } });
def('f.senders_15m', { types: ['TRANSFER'], key: 'counterparty.account_id', window: 15, current: true, agg: { distinct: 'account_id' } });
def('f.senders_to_cp_60m', { types: ['TRANSFER'], key: 'counterparty.account_id', window: 60, current: true, agg: { distinct: 'account_id' } });
def('f.small_card_10m', { types: ['CARD_TXN'], key: 'card_id', window: 10, filter: (e) => amountOf(e) !== undefined && e.amount <= 100, agg: 'count' });
def('f.tr_max_60m', { types: ['TRANSFER'], key: 'account_id', window: 60, agg: 'max' });

for (const spec of Object.values(SPECS)) spec.typeSet = new Set(spec.types);

export const FEATURE_NAMES = Object.keys(SPECS);

function qualifies(spec, e) {
  return spec.typeSet.has(e.type) && (!spec.filter || spec.filter(e));
}

function computeFeature(spec, event, ctx) {
  const key = getPath(event, spec.key);
  if (key === undefined) return undefined; // current event has no value at the key
  const t = tsMs(event);
  const from = spec.window === null ? -Infinity : t - spec.window * MINUTE;

  const counted = [];
  for (const e of ctx.history || []) {
    if (!qualifies(spec, e)) continue;
    const k = getPath(e, spec.key);
    if (k === undefined || k !== key) continue;
    const te = tsMs(e);
    if (te < from || te > t) continue;
    counted.push(e);
  }
  if (spec.current && qualifies(spec, event)) counted.push(event);

  const agg = spec.agg;
  if (agg === 'count') return counted.length;
  if (agg === 'sum') {
    let s = 0;
    for (const e of counted) { const a = amountOf(e); if (a !== undefined) s += a; }
    return s;
  }
  if (agg === 'max') {
    let m;
    for (const e of counted) { const a = amountOf(e); if (a !== undefined && (m === undefined || a > m)) m = a; }
    return m;
  }
  if (agg === 'minsSince') {
    if (counted.length === 0) return undefined;
    return Math.floor((t - tsMs(counted[counted.length - 1])) / MINUTE);
  }
  if (agg.distinct) {
    const seen = new Set();
    for (const e of counted) { const v = getPath(e, agg.distinct); if (v !== undefined) seen.add(typeKey(v)); }
    return seen.size;
  }
  if (agg.latest) {
    if (counted.length === 0) return undefined;
    return getPath(counted[counted.length - 1], agg.latest);
  }
  throw new Error(`unknown aggregate for feature`);
}

// ---------------------------------------------------------------- built-in facts
function dayNumber(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr);
  if (!m) return undefined;
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY);
}

function builtin(name, event, ctx) {
  const isOut = OUT_SET.has(event.type);
  const isTransfer = event.type === 'TRANSFER';
  switch (name) {
    case 'account.balance':
      return isOut && typeof ctx.balanceBefore === 'number' ? ctx.balanceBefore : undefined;
    case 'txn.hour':
      return isOut && typeof event.ts === 'string' ? Number(event.ts.slice(11, 13)) : undefined;
    case 'txn.geo_is_home': {
      if (!isOut) return undefined;
      const geo = getPath(event, 'geo');
      if (geo === undefined) return undefined;
      return geo === getPath(event, 'customer.home_geo');
    }
    case 'txn.amount_pct_of_monthly_avg': {
      if (!isOut) return undefined;
      const amount = amountOf(event);
      const avg = getPath(event, 'customer.avg_monthly_out');
      if (amount === undefined || typeof avg !== 'number') return undefined;
      return Math.floor((amount * 100) / Math.max(1, avg));
    }
    case 'counterparty.is_new':
      return isTransfer ? getPath(event, 'counterparty.first_seen') === undefined : undefined;
    case 'counterparty.first_seen_days': {
      if (!isTransfer) return undefined;
      const fs = getPath(event, 'counterparty.first_seen');
      if (typeof fs !== 'string') return undefined;
      const a = dayNumber(fs);
      const b = dayNumber(event.ts);
      return a === undefined || b === undefined ? undefined : b - a;
    }
    case 'counterparty.confirmed_fraud': {
      if (!isTransfer) return undefined;
      const payee = getPath(event, 'counterparty.account_id');
      if (payee === undefined) return undefined;
      return Boolean(ctx.confirmedFraudPayees && ctx.confirmedFraudPayees.has(payee));
    }
    case 'counterparty.mins_since_beneficiary_add': {
      if (!isTransfer) return undefined;
      const payee = getPath(event, 'counterparty.account_id');
      const customer = getPath(event, 'customer.id');
      if (payee === undefined || customer === undefined) return undefined;
      const hist = ctx.history || [];
      for (let i = hist.length - 1; i >= 0; i--) {
        const e = hist[i];
        if (e.type !== 'BENEFICIARY_ADD') continue;
        if (getPath(e, 'customer.id') !== customer) continue;
        if (getPath(e, 'beneficiary.account_id') !== payee) continue;
        return Math.floor((tsMs(event) - tsMs(e)) / MINUTE);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------- public API
/** Value of one fact for the current event, or undefined when missing. */
export function getFact(name, event, ctx = {}) {
  if (typeof name !== 'string') return undefined;
  if (name.startsWith('event.')) return getPath(event, name.slice('event.'.length));
  const spec = SPECS[name];
  if (spec) return computeFeature(spec, event, ctx);
  return builtin(name, event, ctx);
}

/** { name: value | null } for every requested name. */
export function computeFacts(names, event, ctx = {}) {
  const out = {};
  for (const name of names) {
    const v = getFact(name, event, ctx);
    out[name] = v === undefined ? null : v;
  }
  return out;
}
