// Unit tests for part A: app / validation / session ordering / money pipeline.
// They drive createApp(deps) with fake deps and never import server.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/app.js';

const SESSION = 'S-1';
const OTHER_SESSION = 'S-2';
const ACCOUNT = 'A-1';
const OTHER_ACCOUNT = 'A-2';

const ACK = { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] };

const clock = (hour, minute = 0, second = 0) =>
  `2026-12-10T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}+06:00`;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function customer(over = {}) {
  return {
    id: 'C-1',
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 400,
    last_active_days: 2,
    avg_monthly_out: 20000,
    home_geo: 'Rajshahi',
    ...over,
  };
}

function counterparty(over = {}) {
  return { account_id: 'X-9', bank: 'Eastern Bank', name: 'Payee', first_seen: null, ...over };
}

function config(over = {}) {
  return {
    night_start: clock(22),
    night_end: '2026-12-11T04:00:00+06:00',
    hold_capacity_per_hour: 10,
    gap_timeout_ms: 500,
    accounts: [
      { account_id: ACCOUNT, customer_id: 'C-1', balance: 10000 },
      { account_id: OTHER_ACCOUNT, customer_id: 'C-2', balance: 5000 },
    ],
    rules: { version: 'R-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [rule('R1')] },
    ...over,
  };
}

function rule(id, over = {}) {
  return { id, priority: 1, enabled: true, text: 'spoken rule', ...over };
}

function sessionStart(over = {}, configOver = {}) {
  return {
    session_id: SESSION,
    seq: 1,
    type: 'SESSION_START',
    ts: clock(22),
    received_at: clock(22),
    config: config(configOver),
    ...over,
  };
}

function login(seq, over = {}) {
  return {
    session_id: SESSION,
    seq,
    type: 'LOGIN',
    ts: clock(22, seq),
    received_at: clock(22, seq, 1),
    customer: customer(),
    device_id: 'D-1',
    geo: 'Dhaka',
    success: true,
    ...over,
  };
}

function transfer(seq, over = {}) {
  return {
    session_id: SESSION,
    seq,
    type: 'TRANSFER',
    ts: clock(23, seq),
    received_at: clock(23, seq, 1),
    customer: customer(),
    account_id: ACCOUNT,
    amount: 1000,
    rail: 'NPSB',
    device_id: 'D-1',
    geo: 'Dhaka',
    counterparty: counterparty(),
    ...over,
  };
}

function salaryCredit(seq, over = {}) {
  return {
    session_id: SESSION,
    seq,
    type: 'SALARY_CREDIT',
    ts: clock(23, seq),
    received_at: clock(23, seq, 1),
    customer: customer(),
    account_id: ACCOUNT,
    amount: 1000,
    source: 'Byte City Bank',
    ...over,
  };
}

function verdict(seq, refSeq, value) {
  return {
    session_id: SESSION,
    seq,
    type: 'ANALYST_VERDICT',
    ts: clock(23, seq),
    received_at: clock(23, seq, 1),
    ref_seq: refSeq,
    verdict: value,
  };
}

function rulesUpdate(seq, rules) {
  return {
    session_id: SESSION,
    seq,
    type: 'RULES_UPDATE',
    ts: clock(23, seq),
    received_at: clock(23, seq, 1),
    rules,
  };
}

function beneficiaryAdd(seq) {
  return {
    session_id: SESSION,
    seq,
    type: 'BENEFICIARY_ADD',
    ts: clock(22, seq),
    received_at: clock(22, seq, 1),
    customer: customer(),
    beneficiary: { account_id: 'X-9', bank: 'Eastern Bank', name: 'Payee' },
  };
}

function cardTxn(seq) {
  return {
    session_id: SESSION,
    seq,
    type: 'CARD_TXN',
    ts: clock(22, seq),
    received_at: clock(22, seq, 1),
    customer: customer(),
    account_id: ACCOUNT,
    amount: 500,
    card_id: 'CARD-1',
    merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' },
    entry_mode: 'POS',
  };
}

// A tiny stand-in for parts B and C: the test decides what each compiled rule does through `plan`,
// and the evaluator reports the first enabled rule as the match.
function makeApp(overrides = {}) {
  const plan = {};
  const seen = { contexts: [], names: [] };

  const deps = {
    compileRuleset: async (ruleset) => {
      if (ruleset.fail === true) return { ok: false };
      const rules = (ruleset.rules ?? []).map((item) => ({
        id: item.id,
        priority: item.priority,
        enabled: item.enabled !== false,
        when: { fact: 'f.probe', op: 'eq', value: 0 },
        then: { decision: 'APPROVE', reason: 'NONE', freeze: false, ...(plan[item.id] ?? {}) },
        stop: true,
      }));
      return { ok: true, rules };
    },
    evaluateRules: (live) => {
      const rules = (live.rules ?? []).filter((item) => item.enabled);
      if (rules.length === 0) {
        return { decision: live.default.decision, reason_codes: [live.default.reason], matched_rules: [], freeze: false };
      }
      const [first] = rules;
      return {
        decision: first.then.decision,
        reason_codes: [first.then.reason],
        matched_rules: [first.id],
        freeze: first.then.freeze === true,
      };
    },
    referencedFacts: (rules) => {
      const names = (rules ?? []).length > 0 ? ['f.probe', 'counterparty.confirmed_fraud'] : [];
      seen.names.push(names);
      return names;
    },
    computeFacts: (names, event, ctx) => {
      seen.contexts.push(ctx);
      return Object.fromEntries(names.map((name) => [name, factValue(name, event, ctx)]));
    },
    getFact: (name, event, ctx) => factValue(name, event, ctx),
    ...overrides,
  };

  return { app: createApp(deps), plan, seen, deps };
}

function factValue(name, event, ctx) {
  if (name === 'counterparty.confirmed_fraud') {
    return ctx.confirmedFraudPayees.has(event.counterparty?.account_id);
  }
  if (name === 'f.probe') return ctx.history.length;
  return null;
}

async function send(app, raw) {
  const body = typeof raw === 'string' ? raw : JSON.stringify(raw);
  return app.handle(body);
}

// ---------------------------------------------------------------------------
// ordering
// ---------------------------------------------------------------------------

test('SESSION_START answers the plain ACK', async () => {
  const h = makeApp();
  const res = await send(h.app, sessionStart());
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, ACK);
});

test('a non-money event answers the plain ACK', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());
  const res = await send(h.app, login(2));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, ACK);
});

test('a repeated SESSION_START replays seq 1', async () => {
  const h = makeApp();
  const start = sessionStart();
  assert.deepEqual((await send(h.app, start)).body, ACK);
  const again = { ...start, received_at: clock(22, 30) };
  const res = await send(h.app, again);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, ACK);
});

test('a repeated SESSION_START with a different payload is a mismatch', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());
  const changed = sessionStart({}, { hold_capacity_per_hour: 3 });
  const res = await send(h.app, changed);
  assert.deepEqual(res, { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
});

test('an out-of-order event waits for its turn', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());

  const pending = send(h.app, transfer(4, { amount: 500 }));
  let settled = false;
  pending.then(() => {
    settled = true;
  });
  await delay(10);
  assert.equal(settled, false, 'seq 4 must be held until seq 3 arrives');

  const third = await send(h.app, login(3));
  assert.deepEqual(third.body, ACK);

  const fourth = await pending;
  assert.equal(fourth.status, 200);
  assert.equal(fourth.body.decision, 'APPROVE');
  assert.equal(fourth.body.balance_after, 9500);
});

test('the gap timer gives up a missing seq, drains the buffer and answers STALE_SEQ later', async () => {
  const h = makeApp();
  await send(h.app, sessionStart({}, { gap_timeout_ms: 30 }));

  const fourth = await send(h.app, transfer(4, { amount: 500 }));
  assert.equal(fourth.status, 200, 'seq 4 is processed once seqs 2 and 3 are given up');
  assert.equal(fourth.body.balance_after, 9500);

  const late3 = await send(h.app, login(3));
  assert.deepEqual(late3, { status: 409, body: { error: 'STALE_SEQ' } });
  const late2 = await send(h.app, login(2));
  assert.deepEqual(late2, { status: 409, body: { error: 'STALE_SEQ' } });

  const fifth = await send(h.app, login(5));
  assert.deepEqual(fifth.body, ACK, 'the night carries on');
});

test('a later buffered arrival does not postpone the gap timeout', async () => {
  const h = makeApp();
  await send(h.app, sessionStart({}, { gap_timeout_ms: 50 }));

  const held = send(h.app, login(3)); // seq 2 never arrives
  let resolved = false;
  held.then(() => {
    resolved = true;
  });

  for (let seq = 4; seq <= 13; seq += 1) {
    await delay(15);
    send(h.app, login(seq));
  }

  assert.equal(resolved, true, 'seq 2 was given up while later events kept arriving');
  assert.equal((await held).status, 200);
});

test('the gap timer restarts when the missing seq arrives', async () => {
  const h = makeApp();
  await send(h.app, sessionStart({}, { gap_timeout_ms: 300 }));

  const fourth = send(h.app, login(4)); // seq 2 still missing, timer starts
  await delay(100);

  const second = await send(h.app, login(2)); // nextSeq advances to 3
  assert.deepEqual(second.body, ACK);

  // seq 3 must get a full new gap window from seq 2's arrival, not the tail of seq 2's.
  await delay(220);
  const third = await send(h.app, login(3));
  assert.deepEqual(third.body, ACK, 'seq 3 is still in time because the timer restarted');
  assert.deepEqual((await fourth).body, ACK);
});

test('two sessions are independent', async () => {
  const h = makeApp();
  h.plan.R1 = { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true };
  await send(h.app, sessionStart());
  const second = sessionStart({ session_id: OTHER_SESSION });
  await send(h.app, second);

  const freeze = await send(h.app, transfer(2));
  assert.deepEqual(freeze.body.actions, [{ type: 'FREEZE', account_id: ACCOUNT }]);

  const frozen = await send(h.app, transfer(3));
  assert.deepEqual(frozen.body.reason_codes, ['ACCOUNT_FROZEN']);

  const otherNight = await send(h.app, transfer(2, { session_id: OTHER_SESSION }));
  assert.equal(otherNight.body.decision, 'DECLINE', 'the other night uses the same rule...');
  assert.deepEqual(otherNight.body.reason_codes, ['ACCOUNT_TAKEOVER'], '...but its account is not frozen');
  assert.deepEqual(
    otherNight.body.actions,
    [{ type: 'FREEZE', account_id: ACCOUNT }],
    'it freezes its own copy of the account, not the frozen one of the other night',
  );
});

test('a buffered seq of one session does not block another session', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());
  await send(h.app, sessionStart({ session_id: OTHER_SESSION }));

  const buffered = send(h.app, transfer(4));
  const other = await send(h.app, login(2, { session_id: OTHER_SESSION }));
  assert.deepEqual(other.body, ACK);

  await send(h.app, login(2));
  await send(h.app, login(3));
  assert.equal((await buffered).status, 200);
});

// ---------------------------------------------------------------------------
// idempotency
// ---------------------------------------------------------------------------

test('a duplicate replays the first answer exactly and does not move money twice', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());

  const first = await send(h.app, transfer(2, { amount: 1000 }));
  assert.equal(first.body.balance_after, 9000);

  // The rules change, the payload is redelivered with another received_at: same answer.
  h.plan.R1 = { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' };
  await send(h.app, rulesUpdate(3, config().rules));
  const duplicate = await send(h.app, transfer(2, { amount: 1000, received_at: clock(23, 2, 30) }));
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body, first.body);

  const next = await send(h.app, transfer(4, { amount: 1000 }));
  assert.equal(next.body.balance_after, 8000, 'the duplicate did not debit again');
});

test('a stored 422 is replayed to a duplicate', async () => {
  const h = makeApp();
  const start = sessionStart({}, { rules: { ...config().rules, fail: true } });
  assert.deepEqual(await send(h.app, start), { status: 422, body: { error: 'COMPILATION_FAILED' } });
  assert.deepEqual(await send(h.app, start), { status: 422, body: { error: 'COMPILATION_FAILED' } });

  const [a, b] = await Promise.all([send(h.app, start), send(h.app, start)]);
  assert.deepEqual(a, b, 'two deliveries in flight at once share one answer');
});

test('validation runs before dedupe, so an invalid duplicate is a 400', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());
  const first = await send(h.app, transfer(2, { amount: 1000 }));

  const broken = await send(h.app, transfer(2, { amount: -1 }));
  assert.deepEqual(broken, { status: 400, body: { error: 'INVALID_FIELD' } });

  const replay = await send(h.app, transfer(2, { amount: 1000 }));
  assert.deepEqual(replay.body, first.body, 'the stored answer is untouched');
});

test('the same seq with a different payload is PAYLOAD_MISMATCH', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());
  await send(h.app, transfer(2, { amount: 1000 }));
  const res = await send(h.app, transfer(2, { amount: 2000 }));
  assert.deepEqual(res, { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
});

test('a duplicate of a buffered event waits for and repeats the same answer', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());

  const first = send(h.app, transfer(4, { amount: 700 }));
  const second = send(h.app, transfer(4, { amount: 700, received_at: clock(23, 4, 9) }));
  const mismatch = await send(h.app, transfer(4, { amount: 800 }));
  assert.deepEqual(mismatch, { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });

  await send(h.app, login(2));
  await send(h.app, login(3));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, b.body);

  const later = await send(h.app, transfer(5, { amount: 100 }));
  assert.equal(later.body.balance_after, 9200, 'only one of the duplicates was processed');
});

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

test('a body that is not a JSON object is MALFORMED_JSON', async () => {
  const h = makeApp();
  for (const raw of ['not json', '"a string"', '[]', '42', '{']) {
    const res = await send(h.app, raw);
    assert.deepEqual(res, { status: 400, body: { error: 'MALFORMED_JSON' } }, `for ${raw}`);
  }
});

const VALIDATION_CASES = [
  ['missing session_id', login(2, { session_id: undefined }), 'MISSING_FIELD'],
  ['null seq', login(2, { seq: null }), 'MISSING_FIELD'],
  ['missing ts', login(2, { ts: undefined }), 'MISSING_FIELD'],
  ['missing type', login(2, { type: undefined }), 'MISSING_FIELD'],
  ['missing customer', login(2, { customer: undefined }), 'MISSING_FIELD'],
  ['missing success', login(2, { success: undefined }), 'MISSING_FIELD'],
  ['missing amount', transfer(2, { amount: undefined }), 'MISSING_FIELD'],
  ['null counterparty', transfer(2, { counterparty: null }), 'MISSING_FIELD'],
  ['counterparty without first_seen', transfer(2, { counterparty: { account_id: 'X-9', bank: 'B', name: 'N' } }), 'MISSING_FIELD'],
  ['config without rules', sessionStart({}, { rules: null }), 'MISSING_FIELD'],
  ['RULES_UPDATE without rules', rulesUpdate(2, undefined), 'MISSING_FIELD'],
  ['empty session_id', login(2, { session_id: '' }), 'INVALID_FIELD'],
  ['seq zero', login(0), 'INVALID_FIELD'],
  ['seq fractional', login(2, { seq: 2.5 }), 'INVALID_FIELD'],
  ['ts without offset', login(2, { ts: '2026-12-10 22:00:00' }), 'INVALID_FIELD'],
  ['ts is not a real date', login(2, { ts: '2026-02-30T10:00:00+06:00' }), 'INVALID_FIELD'],
  ['ts hour out of range', login(2, { ts: '2026-12-10T24:00:00+06:00' }), 'INVALID_FIELD'],
  ['received_at malformed', login(2, { received_at: 'yesterday' }), 'INVALID_FIELD'],
  ['negative amount', transfer(2, { amount: -5 }), 'INVALID_FIELD'],
  ['fractional amount', transfer(2, { amount: 10.5 }), 'INVALID_FIELD'],
  ['unknown rail', transfer(2, { rail: 'SWIFT' }), 'INVALID_FIELD'],
  ['unknown entry_mode', { ...cardTxn(2), entry_mode: 'TAP' }, 'INVALID_FIELD'],
  ['non boolean success', login(2, { success: 'yes' }), 'INVALID_FIELD'],
  ['unknown segment', login(2, { customer: customer({ segment: 'RICH' }) }), 'INVALID_FIELD'],
  ['unknown age_band', login(2, { customer: customer({ age_band: '70+' }) }), 'INVALID_FIELD'],
  ['negative account_age_days', login(2, { customer: customer({ account_age_days: -1 }) }), 'INVALID_FIELD'],
  ['first_seen is not a date', transfer(2, { counterparty: counterparty({ first_seen: 'yesterday' }) }), 'INVALID_FIELD'],
  ['non string memo', transfer(2, { memo: 123 }), 'INVALID_FIELD'],
  ['beneficiary without name', { ...beneficiaryAdd(2), beneficiary: { account_id: 'X-1', bank: 'B' } }, 'MISSING_FIELD'],
  ['verdict not FRAUD/LEGIT', verdict(2, 1, 'MAYBE'), 'INVALID_FIELD'],
  ['ref_seq zero', verdict(2, 0, 'FRAUD'), 'INVALID_FIELD'],
  ['config: night_start malformed', sessionStart({}, { night_start: '2026-12-10' }), 'INVALID_FIELD'],
  ['config: fractional capacity', sessionStart({}, { hold_capacity_per_hour: 1.5 }), 'INVALID_FIELD'],
  ['config: negative gap timeout', sessionStart({}, { gap_timeout_ms: -1 }), 'INVALID_FIELD'],
  ['config: accounts not an array', sessionStart({}, { accounts: 'nope' }), 'INVALID_FIELD'],
  ['config: account without customer_id', sessionStart({}, { accounts: [{ account_id: ACCOUNT, balance: 1 }] }), 'MISSING_FIELD'],
  ['config: balance not an integer', sessionStart({}, { accounts: [{ account_id: ACCOUNT, customer_id: 'C-1', balance: 'many' }] }), 'INVALID_FIELD'],
  ['unknown type', login(2, { type: 'FOO' }), 'UNKNOWN_TYPE'],
  ['type in the wrong case', login(2, { type: 'transfer' }), 'UNKNOWN_TYPE'],
  ['type not a string', login(2, { type: 123 }), 'INVALID_FIELD'],
];

for (const [label, event, code] of VALIDATION_CASES) {
  test(`validation: ${label} -> ${code}`, async () => {
    const h = makeApp();
    const res = await send(h.app, event);
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: code });
  });
}

test('validation: a non-money event of an unknown session -> UNKNOWN_SESSION', async () => {
  const h = makeApp();
  const res = await send(h.app, login(2));
  assert.deepEqual(res, { status: 400, body: { error: 'UNKNOWN_SESSION' } });
});

test('validation: a money event of an unknown session -> UNKNOWN_SESSION', async () => {
  const h = makeApp();
  const res = await send(h.app, transfer(2));
  assert.deepEqual(res, { status: 400, body: { error: 'UNKNOWN_SESSION' } });
});

test('validation: an account outside config.accounts -> UNKNOWN_ACCOUNT', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());
  const res = await send(h.app, transfer(2, { account_id: 'A-999' }));
  assert.deepEqual(res, { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });

  const credit = await send(h.app, salaryCredit(3, { account_id: 'A-999' }));
  assert.deepEqual(credit, { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });
});

test('validation: an INTERNAL transfer to an account outside config.accounts -> UNKNOWN_ACCOUNT', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());
  const overnight = await send(h.app, transfer(2, { rail: 'INTERNAL', counterparty: counterparty({ account_id: 'X-9' }) }));
  assert.deepEqual(overnight, { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });

  const internal = await send(h.app, transfer(3, { rail: 'INTERNAL', counterparty: counterparty({ account_id: OTHER_ACCOUNT }) }));
  assert.equal(internal.status, 200);
});

test('a 400 does not take the seq turn', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());

  const invalid = await send(h.app, transfer(2, { amount: -1 }));
  assert.deepEqual(invalid, { status: 400, body: { error: 'INVALID_FIELD' } });

  const valid = await send(h.app, transfer(2, { amount: 1000 }));
  assert.equal(valid.status, 200);
  assert.equal(valid.body.balance_after, 9000, 'the valid event still got seq 2 and the full balance');
});

// ---------------------------------------------------------------------------
// money pipeline
// ---------------------------------------------------------------------------

test('APPROVE debits, HOLD reserves, DECLINE on funds leaves the balance', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());

  h.plan.R1 = { decision: 'APPROVE', reason: 'NONE' };
  await send(h.app, rulesUpdate(2, config().rules));
  const approved = await send(h.app, transfer(3, { amount: 1000 }));
  assert.equal(approved.body.decision, 'APPROVE');
  assert.equal(approved.body.balance_after, 9000);
  assert.deepEqual(approved.body.matched_rules, ['R1']);

  h.plan.R1 = { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' };
  await send(h.app, rulesUpdate(4, config().rules));
  const held = await send(h.app, transfer(5, { amount: 2000 }));
  assert.equal(held.body.decision, 'HOLD');
  assert.equal(held.body.balance_after, 7000, 'a hold reserves the amount');
  assert.deepEqual(held.body.reason_codes, ['ACCOUNT_TAKEOVER']);

  h.plan.R1 = { decision: 'DECLINE', reason: 'MULE_ACTIVITY' };
  await send(h.app, rulesUpdate(6, config().rules));
  const declined = await send(h.app, transfer(7, { amount: 1000 }));
  assert.equal(declined.body.decision, 'DECLINE');
  assert.equal(declined.body.balance_after, 7000, 'a decline changes nothing');
  assert.deepEqual(declined.body.reason_codes, ['MULE_ACTIVITY']);
  assert.deepEqual(declined.body.actions, []);

  const tooBig = await send(h.app, transfer(8, { amount: 8000 }));
  assert.deepEqual(tooBig.body.reason_codes, ['INSUFFICIENT_FUNDS']);
  assert.deepEqual(tooBig.body.matched_rules, []);
  assert.deepEqual(tooBig.body.facts, {});
  assert.equal(tooBig.body.balance_after, 7000);
});

test('money coming in is always credited and never reaches the rules', async () => {
  const h = makeApp();
  h.plan.R1 = { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: true };
  await send(h.app, sessionStart());

  const salary = await send(h.app, salaryCredit(2, { amount: 5000 }));
  assert.deepEqual(salary.body.decision, 'APPROVE');
  assert.deepEqual(salary.body.reason_codes, ['NONE']);
  assert.deepEqual(salary.body.matched_rules, []);
  assert.deepEqual(salary.body.facts, {});
  assert.equal(salary.body.balance_after, 15000);

  await send(h.app, transfer(3, { amount: 1000 }));
  const frozen = await send(h.app, transfer(4, { amount: 1000 }));
  assert.deepEqual(frozen.body.reason_codes, ['ACCOUNT_FROZEN']);
  assert.deepEqual(frozen.body.matched_rules, []);
  assert.deepEqual(frozen.body.actions, []);
  assert.deepEqual(frozen.body.facts, {});
  assert.equal(frozen.body.balance_after, 15000);

  const remittance = await send(h.app, {
    ...salaryCredit(5, { amount: 100 }),
    type: 'REMITTANCE_IN',
    source_country: 'UAE',
  });
  assert.equal(remittance.body.decision, 'APPROVE');
  assert.equal(remittance.body.balance_after, 15100, 'money in is credited into a frozen account');
});

test('hold capacity per Dhaka hour turns a HOLD into an APPROVE', async () => {
  const h = makeApp();
  h.plan.R1 = { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' };
  await send(h.app, sessionStart({}, { hold_capacity_per_hour: 1 }));

  const first = await send(h.app, transfer(2, { amount: 100, ts: clock(22, 10) }));
  assert.equal(first.body.decision, 'HOLD');
  assert.equal(first.body.balance_after, 9900);

  const second = await send(h.app, transfer(3, { amount: 100, ts: clock(23, 10) }));
  assert.equal(second.body.decision, 'HOLD', 'a new hour has its own capacity');

  const third = await send(h.app, transfer(4, { amount: 100, ts: clock(23, 20) }));
  assert.equal(third.body.decision, 'APPROVE');
  assert.deepEqual(third.body.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
  assert.deepEqual(third.body.matched_rules, ['R1'], 'matched_rules does not change');
  assert.equal(third.body.balance_after, 9700, 'an APPROVE debits');

  const fourth = await send(h.app, transfer(5, { amount: 100, ts: clock(23, 30) }));
  assert.deepEqual(fourth.body.reason_codes, ['HOLD_CAPACITY_EXCEEDED'], 'a converted hold never used capacity');
});

test('a DECLINE with freeze true freezes the account through an action', async () => {
  const h = makeApp();
  h.plan.R1 = { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true };
  await send(h.app, sessionStart());

  const res = await send(h.app, transfer(2, { amount: 1000 }));
  assert.equal(res.body.decision, 'DECLINE');
  assert.deepEqual(res.body.actions, [{ type: 'FREEZE', account_id: ACCOUNT }]);
  assert.equal(res.body.balance_after, 10000);
});

test('an INTERNAL transfer credits the receiver on APPROVE', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());

  const res = await send(h.app, transfer(2, {
    amount: 1000,
    rail: 'INTERNAL',
    counterparty: counterparty({ account_id: OTHER_ACCOUNT, bank: 'Byte City Bank' }),
  }));
  assert.equal(res.body.decision, 'APPROVE');
  assert.equal(res.body.balance_after, 9000);

  const probe = await send(h.app, salaryCredit(3, { account_id: OTHER_ACCOUNT, amount: 1 }));
  assert.equal(probe.body.balance_after, 6001, 'the receiver was credited 1000');
});

test('an INTERNAL transfer held and marked LEGIT captures and pays the receiver', async () => {
  const h = makeApp();
  h.plan.R1 = { decision: 'HOLD', reason: 'MULE_ACTIVITY' };
  await send(h.app, sessionStart());

  const held = await send(h.app, transfer(2, {
    amount: 1000,
    rail: 'INTERNAL',
    counterparty: counterparty({ account_id: OTHER_ACCOUNT, bank: 'Byte City Bank' }),
  }));
  assert.equal(held.body.decision, 'HOLD');
  assert.equal(held.body.balance_after, 9000);

  const beforeVerdict = await send(h.app, salaryCredit(3, { account_id: OTHER_ACCOUNT, amount: 1 }));
  assert.equal(beforeVerdict.body.balance_after, 5001, 'a held transfer does not credit the receiver yet');

  const judged = await send(h.app, verdict(4, 2, 'LEGIT'));
  assert.deepEqual(judged.body, ACK);

  h.plan.R1 = { decision: 'APPROVE', reason: 'NONE' };
  await send(h.app, rulesUpdate(5, config().rules));

  const senderProbe = await send(h.app, transfer(6, { amount: 9000 }));
  assert.equal(senderProbe.body.decision, 'APPROVE', 'the reservation became a final debit');
  assert.equal(senderProbe.body.balance_after, 0);

  const receiverProbe = await send(h.app, salaryCredit(7, { account_id: OTHER_ACCOUNT, amount: 1 }));
  assert.equal(receiverProbe.body.balance_after, 6002, 'the receiver was credited');
});

test('an INTERNAL transfer held and marked FRAUD releases the sender', async () => {
  const h = makeApp();
  h.plan.R1 = { decision: 'HOLD', reason: 'MULE_ACTIVITY' };
  await send(h.app, sessionStart());

  await send(h.app, transfer(2, {
    amount: 1000,
    rail: 'INTERNAL',
    counterparty: counterparty({ account_id: OTHER_ACCOUNT, bank: 'Byte City Bank' }),
  }));
  await send(h.app, verdict(3, 2, 'FRAUD'));

  h.plan.R1 = { decision: 'APPROVE', reason: 'NONE' };
  await send(h.app, rulesUpdate(4, config().rules));

  const probe = await send(h.app, transfer(5, { amount: 10000 }));
  assert.equal(probe.body.decision, 'APPROVE', 'the whole balance is available again');
  assert.equal(probe.body.balance_after, 0);

  const receiverProbe = await send(h.app, salaryCredit(6, { account_id: OTHER_ACCOUNT, amount: 1 }));
  assert.equal(receiverProbe.body.balance_after, 5001, 'the receiver was never credited');
});

test('repeated verdicts change nothing more', async () => {
  const h = makeApp();
  h.plan.R1 = { decision: 'HOLD', reason: 'MULE_ACTIVITY' };
  await send(h.app, sessionStart());
  await send(h.app, transfer(2, { amount: 1000 }));
  await send(h.app, verdict(3, 2, 'FRAUD'));
  await send(h.app, verdict(4, 2, 'LEGIT'));

  h.plan.R1 = { decision: 'APPROVE', reason: 'NONE' };
  await send(h.app, rulesUpdate(5, config().rules));

  const probe = await send(h.app, transfer(6, { amount: 10000 }));
  assert.equal(probe.body.decision, 'APPROVE', 'the release was not undone by the later LEGIT');
  assert.equal(probe.body.balance_after, 0);
});

test('a verdict on a non-hold, a given-up seq or a future seq has no money effect', async () => {
  const h = makeApp();
  await send(h.app, sessionStart({}, { gap_timeout_ms: 20 }));
  const approved = await send(h.app, transfer(2, { amount: 1000 }));
  assert.equal(approved.body.decision, 'APPROVE');

  await send(h.app, verdict(3, 2, 'FRAUD')); // approved, not held
  await send(h.app, verdict(4, 9, 'FRAUD')); // never processed
  await send(h.app, verdict(5, 99, 'LEGIT')); // future
  await send(h.app, verdict(6, 1, 'LEGIT')); // not a money event

  const probe = await send(h.app, transfer(7, { amount: 9000 }));
  assert.equal(probe.body.balance_after, 0, 'only the approved 1000 was debited');
});

test('a FRAUD verdict marks the payee of the transfer it names', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());

  await send(h.app, transfer(2, { amount: 1000, counterparty: counterparty({ account_id: 'X-9' }) }));
  await send(h.app, verdict(3, 2, 'FRAUD'));

  const toFraudster = await send(h.app, transfer(4, { amount: 100, counterparty: counterparty({ account_id: 'X-9' }) }));
  assert.equal(toFraudster.body.facts['counterparty.confirmed_fraud'], true);

  const toStranger = await send(h.app, transfer(5, { amount: 100, counterparty: counterparty({ account_id: 'X-8' }) }));
  assert.equal(toStranger.body.facts['counterparty.confirmed_fraud'], false);
});

// ---------------------------------------------------------------------------
// ruleset compilation
// ---------------------------------------------------------------------------

test('a failed SESSION_START answers 422, keeps the night alive and uses the default', async () => {
  const h = makeApp();
  const started = await send(h.app, sessionStart({}, { rules: { ...config().rules, fail: true } }));
  assert.deepEqual(started, { status: 422, body: { error: 'COMPILATION_FAILED' } });

  const ack = await send(h.app, login(2));
  assert.deepEqual(ack.body, ACK, 'the session exists');

  const money = await send(h.app, transfer(3, { amount: 100 }));
  assert.equal(money.body.decision, 'APPROVE');
  assert.deepEqual(money.body.matched_rules, []);
  assert.deepEqual(money.body.reason_codes, ['NONE'], "the ruleset's default decides");
  assert.deepEqual(money.body.facts, {});
});

test('a failed RULES_UPDATE answers 422 and keeps the previous ruleset', async () => {
  const h = makeApp();
  h.plan.R1 = { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' };
  await send(h.app, sessionStart());

  const failed = await send(h.app, rulesUpdate(2, { ...config().rules, version: 'R-2', fail: true }));
  assert.deepEqual(failed, { status: 422, body: { error: 'COMPILATION_FAILED' } });
  const duplicate = await send(h.app, rulesUpdate(2, { ...config().rules, version: 'R-2', fail: true }));
  assert.deepEqual(duplicate, { status: 422, body: { error: 'COMPILATION_FAILED' } });

  const res = await send(h.app, transfer(3, { amount: 100 }));
  assert.equal(res.body.decision, 'HOLD', 'the previous ruleset is still in force');
  assert.deepEqual(res.body.matched_rules, ['R1']);
});

// ---------------------------------------------------------------------------
// concurrency and context
// ---------------------------------------------------------------------------

test('30 concurrent requests on one account never overspend', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());

  const requests = [];
  for (let seq = 2; seq <= 31; seq += 1) requests.push(send(h.app, transfer(seq, { amount: 1000 })));
  const answers = await Promise.all(requests);

  let approved = 0;
  let declined = 0;
  for (const answer of answers) {
    assert.equal(answer.status, 200);
    if (answer.body.decision === 'APPROVE') approved += 1;
    if (answer.body.reason_codes[0] === 'INSUFFICIENT_FUNDS') declined += 1;
  }
  assert.equal(approved, 10, 'exactly the opening balance was spent');
  assert.equal(declined, 20);
  assert.equal(answers[answers.length - 1].body.balance_after, 0);
});

test('the rule engine receives history, balanceBefore and the fraud payee set', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());
  await send(h.app, login(2));

  const res = await send(h.app, transfer(3, { amount: 100 }));
  assert.deepEqual(res.body.facts, { 'f.probe': 2, 'counterparty.confirmed_fraud': false });

  const ctx = h.seen.contexts.at(-1);
  assert.equal(ctx.balanceBefore, 10000);
  assert.deepEqual(
    ctx.history.map((event) => event.seq),
    [1, 2],
    'history holds the earlier processed events only, never the current one',
  );
  assert.equal(ctx.confirmedFraudPayees.size, 0);

  const mfs = await send(h.app, {
    ...transfer(4, { amount: 10 }),
    type: 'MFS_CASHOUT',
    agent_id: 'AG-1',
  });
  assert.equal(mfs.body.decision, 'APPROVE');
  assert.equal(mfs.body.facts['f.probe'], 3);
});

test('the money response carries an explanation', async () => {
  const h = makeApp();
  h.plan.R1 = { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' };
  await send(h.app, sessionStart());

  const res = await send(h.app, transfer(2, { amount: 100 }));
  assert.equal(typeof res.body.explanation, 'string');
  assert.match(res.body.explanation, /^HOLD by R1 \(ACCOUNT_TAKEOVER\); facts: /);
  assert.match(res.body.explanation, /f\.probe=/);
});

test('an awaited compile does not let a later event overtake an earlier one', async () => {
  const compiles = [];
  const h = makeApp({
    compileRuleset: async (ruleset) => {
      await delay(5);
      compiles.push(ruleset.version);
      return { ok: true, rules: [] };
    },
  });
  await send(h.app, sessionStart());
  const updates = [
    send(h.app, rulesUpdate(2, { ...config().rules, version: 'R-2' })),
    send(h.app, rulesUpdate(3, { ...config().rules, version: 'R-3' })),
    send(h.app, transfer(4, { amount: 100 })),
  ];
  await Promise.all(updates);
  assert.deepEqual(compiles, ['R-1', 'R-2', 'R-3'], 'rulesets compile in seq order');
});

test('a SESSION_END is a plain ACK', async () => {
  const h = makeApp();
  await send(h.app, sessionStart());
  const res = await send(h.app, { session_id: SESSION, seq: 2, type: 'SESSION_END', ts: clock(23), received_at: clock(23, 0, 1) });
  assert.deepEqual(res.body, ACK);
});

test('night 0 replay: the practice night produces the published answers', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./night0.json', import.meta.url), 'utf8'));
  const [start, second, three, four, update, transfer, end] = fixture.deliveries;

  // Parts B and C are faked: the evaluator reports the rule the desk's text compiles to, and the
  // facts are the ones the fixture publishes. Everything else is this part's real code.
  const NIGHT_0_FACTS = {
    'f.mins_since_sim_swap': 15,
    'counterparty.is_new': true,
    'f.out_count_10m': 0,
    'f.failed_logins_45m': 2,
  };
  const app = createApp({
    compileRuleset: async (ruleset) => ({
      ok: true,
      rules: ruleset.rules.map((rule) => ({
        id: rule.id,
        priority: rule.priority,
        enabled: rule.enabled,
        when: { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
        then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
        stop: false,
      })),
    }),
    evaluateRules: () => ({
      decision: 'HOLD',
      reason_codes: ['ACCOUNT_TAKEOVER'],
      matched_rules: ['R-ATO-03'],
      freeze: false,
    }),
    referencedFacts: () => Object.keys(NIGHT_0_FACTS),
    computeFacts: () => ({ ...NIGHT_0_FACTS }),
    getFact: (name) => NIGHT_0_FACTS[name],
  });

  const expect = async (delivery) => {
    const res = await send(app, delivery.event);
    assert.equal(res.status, delivery.status, `status of seq ${delivery.event.seq}`);
    assert.deepEqual(res.body, delivery.body, `body of seq ${delivery.event.seq}`);
  };

  await expect(start);
  await expect(second);

  // The out-of-order wave: 4 is delivered before 3 and has to wait for its turn.
  const held = send(app, four.event);
  let settled = false;
  held.then(() => {
    settled = true;
  });
  await delay(10);
  assert.equal(settled, false, 'seq 4 is held back');
  await expect(three);
  await expect(four);
  assert.equal((await held).status, 200);

  await expect(update);
  await expect(transfer);
  await expect(end);
});
