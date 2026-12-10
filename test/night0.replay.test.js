// End-to-end Night 0 replay through createApp with the real features/evaluator
// and a fake compiler that returns the documented compiled rules (no network in tests).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { evaluateRules, referencedFacts } from '../src/evaluator.js';
import { computeFacts, getFact } from '../src/features.js';

const night = JSON.parse(readFileSync(new URL('./night0.json', import.meta.url), 'utf8'));

const ATO02 = {
  when: { all: [
    { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
    { fact: 'counterparty.is_new', op: 'eq', value: true },
    { any: [{ fact: 'event.amount', op: 'gte', value: 50000 }, { fact: 'f.out_count_10m', op: 'gte', value: 1 }] },
  ] },
  then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true }, stop: true,
};
const ATO03 = {
  when: { all: [
    { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
    { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
  ] },
  then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false,
};
const BY_ID = { 'R-ATO-02': ATO02, 'R-ATO-03': ATO03 };

async function fakeCompile(ruleset) {
  return { ok: true, rules: ruleset.rules.map((r) => ({ id: r.id, priority: r.priority, enabled: r.enabled, ...BY_ID[r.id] })) };
}

const strip = (b) => { const { explanation, ...rest } = b || {}; return rest; };

test('Night 0 replays exactly (ooo wave included)', async () => {
  const app = createApp({ compileRuleset: fakeCompile, evaluateRules, referencedFacts, computeFacts, getFact });
  const send = (e) => app.handle(JSON.stringify(e));
  const results = new Map();
  const ds = night.deliveries;
  for (let i = 0; i < ds.length; i++) {
    if (ds[i].wave !== 'ooo') { results.set(ds[i].event.seq, await send(ds[i].event)); continue; }
    const group = [];
    while (i < ds.length && ds[i].wave === 'ooo') group.push(ds[i++]);
    i--;
    const order = night.waves.find((w) => w.kind === 'ooo').order;
    const ps = order.map((seq) => send(group.find((g) => g.event.seq === seq).event).then((r) => results.set(seq, r)));
    await Promise.all(ps);
  }
  for (const d of ds) {
    const got = results.get(d.event.seq);
    assert.equal(got.status, d.status, `status seq ${d.event.seq}`);
    assert.deepEqual(strip(got.body), strip(d.body), `body seq ${d.event.seq}`);
  }
  // duplicate of seq 6 returns the identical answer
  const dup = await send(ds.find((d) => d.event.seq === 6).event);
  assert.deepEqual(dup.body, results.get(6).body);
});
