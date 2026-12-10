/**
 * Manual live check for the rule compiler (NOT part of `npm test`).
 *
 *   node scripts/compile-check.js
 *
 * Compiles the two Night 0 rulesets — SESSION_START (R-1) and RULES_UPDATE (R-2) —
 * against the real chat completions API and compares each compiled rule with the
 * expected compiled rules of Rule Language §1.7 (hard-coded below).
 *
 * Needs LLM_API_KEY (or HARBOR_API_KEY) in the environment; LLM_BASE_URL and LLM_MODEL
 * are read the same way the service reads them. Never prints the key.
 *
 * Exit code 0 when every rule matches §1.7, 1 otherwise.
 */

import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { compileRuleset } from '../src/compiler.js';

const night0 = JSON.parse(readFileSync(new URL('../test/night0.json', import.meta.url), 'utf8'));

/* Rule Language §1.7 — the exact compiled rules of Night 0. */
const EXPECTED = {
  R1: [
    {
      id: 'R-ATO-02',
      priority: 10,
      enabled: true,
      when: {
        all: [
          { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
          { fact: 'counterparty.is_new', op: 'eq', value: true },
          {
            any: [
              { fact: 'event.amount', op: 'gte', value: 50000 },
              { fact: 'f.out_count_10m', op: 'gte', value: 1 },
            ],
          },
        ],
      },
      then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
      stop: true,
    },
  ],
  R2: [
    {
      id: 'R-ATO-02',
      priority: 10,
      enabled: true,
      when: {
        all: [
          { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
          { fact: 'counterparty.is_new', op: 'eq', value: true },
          {
            any: [
              { fact: 'event.amount', op: 'gte', value: 50000 },
              { fact: 'f.out_count_10m', op: 'gte', value: 1 },
            ],
          },
        ],
      },
      then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
      stop: true,
    },
    {
      id: 'R-ATO-03',
      priority: 20,
      enabled: true,
      when: {
        all: [
          { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
          { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
        ],
      },
      // §1.7 prints this rule without "freeze"; the compiled shape always carries it, false.
      then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
      stop: false,
    },
  ],
};

const JOBS = [
  {
    label: 'SESSION_START (seq 1) — ruleset R-1',
    ruleset: night0.deliveries[0].event.config.rules,
    expected: EXPECTED.R1,
  },
  {
    label: 'RULES_UPDATE (seq 5) — ruleset R-2',
    ruleset: night0.deliveries[4].event.rules,
    expected: EXPECTED.R2,
  },
];

/** A canonical form that ignores the order of the children of "all" and "any". */
function canonical(node) {
  if (Array.isArray(node)) return node.map(canonical);
  if (node && typeof node === 'object') {
    if (Array.isArray(node.all)) return { all: node.all.map(canonical).sort(byJson) };
    if (Array.isArray(node.any)) return { any: node.any.map(canonical).sort(byJson) };
    if ('not' in node) return { not: canonical(node.not) };
    return { fact: node.fact, op: node.op, value: node.value };
  }
  return node;
}

function byJson(a, b) {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function printRule(rule) {
  console.log(
    JSON.stringify(rule, null, 2)
      .split('\n')
      .map((line) => `      ${line}`)
      .join('\n'),
  );
}

const apiKey = process.env.LLM_API_KEY || process.env.HARBOR_API_KEY || '';
if (apiKey === '') {
  console.error('No LLM_API_KEY (or HARBOR_API_KEY) in the environment — nothing to check against.');
  console.error('Set it and run again:  LLM_API_KEY=... node scripts/compile-check.js');
  process.exit(1);
}

console.log(`base url : ${process.env.LLM_BASE_URL || 'https://tokenharbor.ai/v1'}`);
console.log(`model    : ${process.env.LLM_MODEL || 'deepseek-v4.1-flash-1017-fast'}`);
console.log('');

let failures = 0;

for (const job of JOBS) {
  const texts = new Set(job.ruleset.rules.filter((r) => r.enabled !== false).map((r) => r.text));
  console.log(`${job.label} — ${texts.size} rule text(s) to compile`);

  const started = Date.now();
  let result;
  try {
    result = await compileRuleset(job.ruleset);
  } catch (err) {
    console.log(`  threw after ${Date.now() - started} ms: ${err && err.message}`);
    failures += 1;
    console.log('');
    continue;
  }
  const elapsed = Date.now() - started;

  if (!result.ok) {
    console.log(`  FAILED after ${elapsed} ms: ${result.error}`);
    failures += 1;
    console.log('');
    continue;
  }

  if (isDeepStrictEqual(result.rules, job.expected)) {
    console.log(`  ${result.rules.length} rule(s) compiled in ${elapsed} ms — identical to §1.7`);
  } else {
    console.log(`  ${result.rules.length} rule(s) compiled in ${elapsed} ms — DIFFERENT from §1.7`);
  }
  console.log('');

  for (const rule of result.rules) {
    const expected = job.expected.find((e) => e.id === rule.id);
    let verdict = 'NOT IN §1.7';
    if (expected && isDeepStrictEqual(rule, expected)) verdict = 'identical to §1.7';
    else if (expected && isDeepStrictEqual(canonical(rule.when), canonical(expected.when))) {
      verdict = 'equivalent to §1.7 (same condition, children in another order)';
    } else if (expected) verdict = 'DIFFERENT from §1.7';

    console.log(`  ${rule.id} (priority ${rule.priority}) — ${verdict}`);
    printRule(rule);
    if (expected && !isDeepStrictEqual(rule, expected)) {
      console.log('    expected:');
      printRule(expected);
    }
    if (verdict.startsWith('DIFFERENT') || verdict === 'NOT IN §1.7') failures += 1;
    console.log('');
  }
}

console.log(failures === 0 ? 'OK: Night 0 compiles as §1.7 says.' : `${failures} rule(s) did not match §1.7.`);
process.exit(failures === 0 ? 0 : 1);
