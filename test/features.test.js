import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeFacts, getFact } from '../src/features.js';
import { evaluateRules, referencedFacts } from '../src/evaluator.js';
import { FEATURES, BUILTIN_FACTS } from '../src/keywords.js';

const night0 = JSON.parse(readFileSync(new URL('./night0.json', import.meta.url), 'utf8'));
const bySeq = new Map(night0.deliveries.map((d) => [d.event.seq, d]));

const R2 = [
  { id: 'R-ATO-02', priority: 10, enabled: true,
    when: { all: [
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
      { fact: 'counterparty.is_new', op: 'eq', value: true },
      { any: [{ fact: 'event.amount', op: 'gte', value: 50000 }, { fact: 'f.out_count_10m', op: 'gte', value: 1 }] },
    ] },
    then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true }, stop: true },
  { id: 'R-ATO-03', priority: 20, enabled: true,
    when: { all: [
      { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
    ] },
    then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false },
];

test('Night 0 seq 6: decision and facts match the expected body', () => {
  const history = [1, 2, 3, 4, 5].map((s) => bySeq.get(s).event);
  const current = bySeq.get(6).event;
  const ctx = { history, balanceBefore: 80000, confirmedFraudPayees: new Set() };
  const live = { version: 'R-2', default: { decision: 'APPROVE', reason: 'NONE' }, rules: R2 };
  const res = evaluateRules(live, (n) => getFact(n, current, ctx));
  const expected = bySeq.get(6).body;
  assert.equal(res.decision, expected.decision);
  assert.deepEqual(res.reason_codes, expected.reason_codes);
  assert.deepEqual(res.matched_rules, expected.matched_rules);
  assert.equal(res.freeze, false);
  assert.deepEqual(computeFacts(referencedFacts(R2), current, ctx), expected.facts);
});

const cust = (id = 'C-1') => ({ id, segment: 'SALARIED', age_band: '26-35', account_age_days: 100,
  last_active_days: 1, avg_monthly_out: 20000, home_geo: 'Dhaka' });
const at = (hh, mm, ss = 0) => `2026-12-10T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}+06:00`;
const transfer = (ts, extra = {}) => ({ type: 'TRANSFER', ts, customer: cust(), account_id: 'A-1', amount: 1000,
  rail: 'NPSB', device_id: 'D-1', geo: 'Dhaka', counterparty: { account_id: 'X-1', bank: 'B', name: 'N', first_seen: null }, ...extra });
const card = (ts, extra = {}) => ({ type: 'CARD_TXN', ts, customer: cust(), account_id: 'A-1', amount: 50, card_id: 'K-1',
  merchant: { id: 'M', category: 'GROCERY', country: 'BD' }, entry_mode: 'ONLINE', ...extra });
const login = (ts, success, extra = {}) => ({ type: 'LOGIN', ts, customer: cust(), device_id: 'D-1', geo: 'Dhaka', success, ...extra });

test('keyword lists are complete', () => {
  assert.equal(BUILTIN_FACTS.length, 8);
  assert.equal(FEATURES.length, 49);
});

test('window is inclusive at exactly W minutes, excludes W minutes + 1 s', () => {
  const cur = card(at(23, 30));
  const ctx = { history: [card(at(23, 0)), card(at(22, 59, 59))] };
  assert.equal(getFact('f.card_30m', cur, ctx), 1);
});

test('current event never counts for plain counts; counts for *_inc / current features', () => {
  const cur = transfer(at(23, 0), { amount: 700 });
  const ctx = { history: [transfer(at(22, 50), { amount: 300 })] };
  assert.equal(getFact('f.out_sum_30m', cur, ctx), 300);
  assert.equal(getFact('f.out_sum_30m_inc', cur, ctx), 1000);
  assert.equal(getFact('f.out_count_10m', cur, ctx), 1);
  assert.equal(getFact('f.senders_15m', cur, { history: [] }), 1);
  assert.equal(getFact('f.payers_60m', cur, { history: [] }), 0);
  assert.equal(getFact('f.card_max_120m', card(at(1, 0), { amount: 99 }), { history: [] }), 99);
  assert.equal(getFact('f.card_max_30m', card(at(1, 0)), { history: [] }), undefined);
});

test('feature is missing when current event lacks the key', () => {
  const cur = transfer(at(23, 0));
  assert.equal(getFact('f.card_30m', cur, { history: [card(at(22, 55))] }), undefined);
  assert.equal(getFact('f.dev_fail_30m', card(at(23, 0)), { history: [] }), undefined);
});

test('other keys and other types do not count', () => {
  const cur = card(at(23, 0));
  const ctx = { history: [card(at(22, 55), { card_id: 'K-2' }), transfer(at(22, 56))] };
  assert.equal(getFact('f.card_30m', cur, ctx), 0);
  assert.equal(getFact('f.out_count_10m', cur, ctx), 2);
});

test('failed logins, minutes since, latest values', () => {
  const cur = transfer(at(23, 20));
  const ctx = { history: [
    login(at(22, 30), false), login(at(22, 40), false, { device_id: 'D-2' }), login(at(23, 5), true),
    { type: 'SIM_SWAP', ts: at(23, 5, 30), customer: cust() },
    { type: 'DEVICE_CHANGE', ts: at(23, 6), customer: cust(), old_device_id: 'D-1', new_device_id: 'D-9' },
    transfer(at(23, 10), { memo: 'rent' }),
  ] };
  assert.equal(getFact('f.failed_logins_45m', cur, ctx), 1);
  assert.equal(getFact('f.failed_logins_60m', cur, ctx), 2);
  assert.equal(getFact('f.mins_since_sim_swap', cur, ctx), 14);
  assert.equal(getFact('f.mins_since_fail', cur, ctx), 40);
  assert.equal(getFact('f.mins_since_login', cur, ctx), 15);
  assert.equal(getFact('f.new_device', cur, ctx), 'D-9');
  assert.equal(getFact('f.last_memo', cur, ctx), 'rent');
  assert.equal(getFact('f.devices_60m', cur, ctx), 2);
  assert.equal(getFact('f.mins_since_reset', cur, ctx), undefined);
  assert.equal(getFact('f.failed_logins_15m', cur, ctx), undefined);
});

test('built-in facts', () => {
  const cur = transfer(at(23, 20), { amount: 15000, geo: 'Rajshahi',
    counterparty: { account_id: 'X-9', bank: 'B', name: 'N', first_seen: '2026-12-01' } });
  const ctx = { history: [{ type: 'BENEFICIARY_ADD', ts: at(23, 0), customer: cust(),
    beneficiary: { account_id: 'X-9', bank: 'B', name: 'N' } }], balanceBefore: 5000, confirmedFraudPayees: new Set(['X-9']) };
  assert.equal(getFact('account.balance', cur, ctx), 5000);
  assert.equal(getFact('txn.hour', cur, ctx), 23);
  assert.equal(getFact('txn.geo_is_home', cur, ctx), false);
  assert.equal(getFact('txn.amount_pct_of_monthly_avg', cur, ctx), 75);
  assert.equal(getFact('counterparty.is_new', cur, ctx), false);
  assert.equal(getFact('counterparty.first_seen_days', cur, ctx), 9);
  assert.equal(getFact('counterparty.confirmed_fraud', cur, ctx), true);
  assert.equal(getFact('counterparty.mins_since_beneficiary_add', cur, ctx), 20);
  assert.equal(getFact('txn.geo_is_home', card(at(1, 0)), ctx), undefined);
  assert.equal(getFact('counterparty.is_new', card(at(1, 0)), ctx), undefined);
  assert.equal(getFact('event.counterparty.bank', cur, ctx), 'B');
  assert.equal(getFact('event.memo', cur, ctx), undefined);
});

test('distinct counts are type-aware', () => {
  const cur = { type: 'MFS_CASHOUT', ts: at(23, 0), customer: cust(), account_id: 'A-1', amount: 10, agent_id: 'G-1', geo: 'Dhaka' };
  const ctx = { history: [{ ...cur, ts: at(22, 50), agent_id: 7 }, { ...cur, ts: at(22, 51), agent_id: '7' }] };
  assert.equal(getFact('f.agents_90m', cur, ctx), 3);
});
