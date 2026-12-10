// Critical edge-case suite against a running service.
// Usage: node scripts/critical-tests.js [baseUrl=http://localhost:3000]
const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const RUN = Date.now().toString(36).toUpperCase();
let pass = 0, fail = 0;

async function post(body) {
  const t0 = Date.now();
  const res = await fetch(`${base}/decide`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, body: json, ms: Date.now() - t0 };
}
function check(name, cond, got) {
  if (cond) pass++; else fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `\n      got ${got.status} ${JSON.stringify(got.body)}`}`);
}
const isErr = (r, status, code) => r.status === status && r.body.error === code;

const cust = (id = 'C-101') => ({ id, segment: 'SALARIED', age_band: '26-35', account_age_days: 500,
  last_active_days: 1, avg_monthly_out: 20000, home_geo: 'RAJSHAHI' });
let minute = 0;
const ts = () => { const m = 30 + (minute++ % 29); return `2026-12-10T21:${String(m).padStart(2, '0')}:00+06:00`; };
const env = (sid, seq, type, withReceived = true) => {
  const t = ts(); return withReceived ? { session_id: sid, seq, type, ts: t, received_at: t } : { session_id: sid, seq, type, ts: t };
};
const start = (sid, { accounts, rules = [], cap = 5, gap = 1500 }) => post({ ...env(sid, 1, 'SESSION_START'), config: {
  night_start: '2026-12-10T21:00:00+06:00', night_end: '2026-12-11T03:00:00+06:00', hold_capacity_per_hour: cap,
  gap_timeout_ms: gap, accounts, rules: { version: 'R-1', default: { decision: 'APPROVE', reason: 'NONE' },
    rules: rules.map((text, i) => ({ id: `R-${i + 1}`, priority: (i + 1) * 10, enabled: true, text })) } } });
const salary = (sid, seq, account = 'A-101', amount = 5000, withReceived = true, c = 'C-101') =>
  ({ ...env(sid, seq, 'SALARY_CREDIT', withReceived), customer: cust(c), account_id: account, amount, source: 'EMPLOYER' });
const transfer = (sid, seq, amount, extra = {}) => ({ ...env(sid, seq, 'TRANSFER'), customer: cust(), account_id: 'A-101', amount,
  rail: 'NPSB', device_id: 'DEV-01', geo: 'RAJSHAHI',
  counterparty: { account_id: 'X-9', bank: 'Other Bank', name: 'Payee', first_seen: '2026-01-01' }, ...extra });
const verdict = (sid, seq, ref, v) => ({ ...env(sid, seq, 'ANALYST_VERDICT'), ref_seq: ref, verdict: v });
const A101 = [{ account_id: 'A-101', customer_id: 'C-101', balance: 10000 }];

console.log(`target ${base}\n`);

// ---------------- Test 1: validation
{
  const sid = `T1-${RUN}`;
  check('setup T1 SESSION_START', (await start(sid, { accounts: A101 })).status === 200, {});
  const r1a = await post('{"session_id":"TEST-01","seq":1,"type":"SESSION_START"');
  check('TC-01A malformed JSON -> 400 MALFORMED_JSON', isErr(r1a, 400, 'MALFORMED_JSON'), r1a);
  const noAmount = salary(sid, 2); delete noAmount.amount;
  const r1b = await post(noAmount);
  check('TC-01B missing amount -> 400 MISSING_FIELD', isErr(r1b, 400, 'MISSING_FIELD'), r1b);
  const r1c = await post({ ...salary(sid, 2), amount: 0 });
  check('TC-01C amount 0 -> 400 INVALID_FIELD', isErr(r1c, 400, 'INVALID_FIELD'), r1c);
  const r1d = await post(salary(sid, 2));
  check('TC-01 invalid events did not take seq 2 / no balance change (valid seq 2 -> 15000)',
    r1d.status === 200 && r1d.body.balance_after === 15000, r1d);
  const p1c = await post({ ...salary(sid, 3, 'A-101', 5000, false), amount: 0 });
  console.log(`      (as pasted, without received_at: TC-01C gives ${p1c.status} ${JSON.stringify(p1c.body)})`);
}

// ---------------- Test 2: unknown session / account
{
  const login = { ...env('SESSION-DOES-NOT-EXIST-' + RUN, 1, 'LOGIN'), customer: cust(), device_id: 'DEV-01', geo: 'RAJSHAHI', success: true };
  const r2a = await post(login);
  check('TC-02A unknown session -> 400 UNKNOWN_SESSION', isErr(r2a, 400, 'UNKNOWN_SESSION'), r2a);
  const sid = `T2-${RUN}`;
  await start(sid, { accounts: A101 });
  const r2b = await post(salary(sid, 2, 'A-999'));
  check('TC-02B unknown account -> 400 UNKNOWN_ACCOUNT', isErr(r2b, 400, 'UNKNOWN_ACCOUNT'), r2b);
  const r2c = await post(salary(sid, 2, 'A-101', 1));
  check('TC-02 no credit happened, seq 2 still free (balance 10001)', r2c.status === 200 && r2c.body.balance_after === 10001, r2c);
  const intl = await post(transfer(sid, 3, 100, { rail: 'INTERNAL', counterparty: { account_id: 'A-777', bank: 'Byte City', name: 'X', first_seen: null } }));
  check('TC-02 INTERNAL transfer to unknown A- account -> 400 UNKNOWN_ACCOUNT', isErr(intl, 400, 'UNKNOWN_ACCOUNT'), intl);
}

// ---------------- Test 3: duplicate / mismatch
{
  const sid = `T3-${RUN}`;
  await start(sid, { accounts: A101 });
  const ev = salary(sid, 2);
  const first = await post(ev);
  check('TC-03 step 1 salary -> APPROVE balance 15000', first.status === 200 && first.body.decision === 'APPROVE' && first.body.balance_after === 15000, first);
  const dup = await post(ev);
  check('TC-03A identical duplicate -> same 200 body', dup.status === 200 && JSON.stringify(dup.body) === JSON.stringify(first.body), dup);
  const mm = await post({ ...ev, amount: 7000 });
  check('TC-03B same seq, amount 7000 -> 409 PAYLOAD_MISMATCH', isErr(mm, 409, 'PAYLOAD_MISMATCH'), mm);
  const after = await post(salary(sid, 3, 'A-101', 1));
  check('TC-03 balance still 15000 (+1 probe = 15001)', after.body.balance_after === 15001, after);
}

// ---------------- Test 4: stale seq
{
  const sid = `T4-${RUN}`;
  await start(sid, { accounts: A101, gap: 100 });
  const r3 = await post({ ...env(sid, 3, 'SESSION_END') });
  check(`TC-04 seq 3 processed after gap timeout (${r3.ms} ms)`, r3.status === 200 && r3.body.decision === 'ACK', r3);
  const r2 = await post({ ...env(sid, 2, 'SESSION_END') });
  check('TC-04 late seq 2 -> 409 STALE_SEQ', isErr(r2, 409, 'STALE_SEQ'), r2);
}

// ---------------- Extra: concurrency
{
  const sid = `T6-${RUN}`;
  await start(sid, { accounts: A101 });
  const [a, b] = await Promise.all([post(transfer(sid, 2, 7000)), post(transfer(sid, 3, 7000))]);
  const approved = [a, b].filter((r) => r.body.decision === 'APPROVE').length;
  const declined = [a, b].filter((r) => r.body.decision === 'DECLINE' && r.body.reason_codes[0] === 'INSUFFICIENT_FUNDS').length;
  check('EXTRA concurrent 7000 + 7000 on 10000 -> exactly one APPROVE, one INSUFFICIENT_FUNDS', approved === 1 && declined === 1, { status: 0, body: [a.body, b.body] });
}

// ---------------- Extra: money state with real compiled rules
{
  const sid = `T5-${RUN}`;
  const accounts = [{ account_id: 'A-101', customer_id: 'C-101', balance: 100000 }, { account_id: 'A-202', customer_id: 'C-202', balance: 20000 }];
  const rules = [
    'If the amount is 50000 Taka or more, decline it as mule activity and freeze the account, and don\'t check any further rules.',
    'If the amount is 10000 Taka or more, hold it for the analysts as an account takeover, and keep checking the rest.',
  ];
  const s = await start(sid, { accounts, rules });
  check(`EXTRA SESSION_START with 2 English rules compiles -> ACK (${s.ms} ms)`, s.status === 200 && s.body.decision === 'ACK', s);
  const internal = { rail: 'INTERNAL', counterparty: { account_id: 'A-202', bank: 'Byte City Bank', name: 'B', first_seen: '2026-01-01' } };
  const t2 = await post(transfer(sid, 2, 5000, internal));
  check('EXTRA INTERNAL 5000 -> APPROVE, sender 95000', t2.body.decision === 'APPROVE' && t2.body.balance_after === 95000, t2);
  const t3 = await post(transfer(sid, 3, 12000, internal));
  check('EXTRA INTERNAL 12000 -> HOLD by R-2, sender 83000', t3.body.decision === 'HOLD' && t3.body.balance_after === 83000
    && JSON.stringify(t3.body.matched_rules) === '["R-2"]' && t3.body.reason_codes[0] === 'ACCOUNT_TAKEOVER', t3);
  const v4 = await post(verdict(sid, 4, 3, 'LEGIT'));
  check('EXTRA LEGIT verdict -> ACK', v4.body.decision === 'ACK', v4);
  const p5 = await post(salary(sid, 5, 'A-202', 1, true, 'C-202'));
  check('EXTRA receiver credited on approve + LEGIT (20000+5000+12000+1 = 37001)', p5.body.balance_after === 37001, p5);
  const t6 = await post(transfer(sid, 6, 15000));
  check('EXTRA external 15000 -> HOLD, sender 68000', t6.body.decision === 'HOLD' && t6.body.balance_after === 68000, t6);
  await post(verdict(sid, 7, 6, 'FRAUD'));
  const p8 = await post(salary(sid, 8, 'A-101', 1));
  check('EXTRA FRAUD verdict released 15000 (83000+1 = 83001)', p8.body.balance_after === 83001, p8);
  const v9 = await post(verdict(sid, 9, 6, 'FRAUD'));
  const p10 = await post(salary(sid, 10, 'A-101', 1));
  check('EXTRA repeated verdict has no effect (83002)', v9.body.decision === 'ACK' && p10.body.balance_after === 83002, p10);
  const t11 = await post(transfer(sid, 11, 60000));
  check('EXTRA 60000 -> DECLINE MULE_ACTIVITY + FREEZE action, balance unchanged',
    t11.body.decision === 'DECLINE' && t11.body.reason_codes[0] === 'MULE_ACTIVITY'
    && JSON.stringify(t11.body.actions) === JSON.stringify([{ type: 'FREEZE', account_id: 'A-101' }]) && t11.body.balance_after === 83002, t11);
  const c12 = await post({ ...env(sid, 12, 'CARD_TXN'), customer: cust(), account_id: 'A-101', amount: 100, card_id: 'K-1',
    merchant: { id: 'M', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS' });
  check('EXTRA frozen account card payment -> DECLINE ACCOUNT_FROZEN', c12.body.decision === 'DECLINE' && c12.body.reason_codes[0] === 'ACCOUNT_FROZEN'
    && c12.body.matched_rules.length === 0, c12);
  const r13 = await post({ ...env(sid, 13, 'REMITTANCE_IN'), customer: cust(), account_id: 'A-101', amount: 1000, source_country: 'AE' });
  check('EXTRA money-in still credits a frozen account (84002)', r13.body.decision === 'APPROVE' && r13.body.balance_after === 84002, r13);
}

// ---------------- Extra: hold capacity
{
  const sid = `T7-${RUN}`;
  await start(sid, { accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 100000 }], cap: 1,
    rules: ['If the amount is 10000 Taka or more, hold it for the analysts as an account takeover, and keep checking the rest.'] });
  const h1 = await post(transfer(sid, 2, 10000));
  const h2 = await post(transfer(sid, 3, 10000));
  check('EXTRA capacity 1: first HOLD', h1.body.decision === 'HOLD', h1);
  check('EXTRA capacity 1: second -> APPROVE HOLD_CAPACITY_EXCEEDED, matched_rules kept',
    h2.body.decision === 'APPROVE' && h2.body.reason_codes[0] === 'HOLD_CAPACITY_EXCEEDED' && h2.body.matched_rules[0] === 'R-1' && h2.body.balance_after === 80000, h2);
}

// ---------------- Extra: 422 and previous ruleset kept
{
  const sid = `T8-${RUN}`;
  await start(sid, { accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 100000 }],
    rules: ['If the amount is 10000 Taka or more, hold it for the analysts as an account takeover, and keep checking the rest.'] });
  const bad = await post({ ...env(sid, 2, 'RULES_UPDATE'), rules: { version: 'R-BAD', default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [{ id: 'X', priority: 1, enabled: true, text: 'zxq vrrp blorf 9 9 9 !!' }] } });
  console.log(`      gibberish RULES_UPDATE -> ${bad.status} ${JSON.stringify(bad.body)} (${bad.ms} ms)`);
  const t = await post(transfer(sid, 3, 10000));
  check('EXTRA after RULES_UPDATE, transfer still evaluated by a valid ruleset', t.status === 200 && ['HOLD', 'APPROVE'].includes(t.body.decision), t);
  if (bad.status === 422) check('EXTRA failed RULES_UPDATE kept previous ruleset (HOLD by R-1)', t.body.decision === 'HOLD', t);
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exitCode = fail ? 1 : 0;
