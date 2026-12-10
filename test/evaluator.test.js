import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evalCondition, evaluateRules, referencedFacts, combine, sortRules } from '../src/evaluator.js';

const facts = { n: 5, s: 'Hello Ünï', b: true, z: null, big: 2 ** 40 };
const look = (k) => (Object.prototype.hasOwnProperty.call(facts, k) ? facts[k] : undefined);
const L = (fact, op, value) => evalCondition({ fact, op, value }, look);

test('missing / null make every operator false except is_missing', () => {
  for (const op of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any']) {
    assert.equal(L('nope', op, op.includes('in') || op === 'contains_any' ? [] : 1), false, op);
    assert.equal(L('z', op, op.includes('in') || op === 'contains_any' ? [] : 1), false, op);
  }
  assert.equal(L('nope', 'is_missing', null), true);
  assert.equal(L('z', 'is_missing', null), true);
  assert.equal(L('n', 'is_missing', null), false);
  assert.equal(evalCondition({ not: { fact: 'nope', op: 'eq', value: 1 } }, look), true);
});

test('types are strict', () => {
  assert.equal(L('b', 'eq', 1), false);
  assert.equal(L('b', 'neq', 1), false);
  assert.equal(L('n', 'eq', '5'), false);
  assert.equal(L('n', 'neq', 6), true);
  assert.equal(L('b', 'gt', 0), false);
  assert.equal(L('n', 'in', ['5', 5]), true);
  assert.equal(L('n', 'in', ['5']), false);
  assert.equal(L('n', 'not_in', ['5']), true);
  assert.equal(L('big', 'gt', 2 ** 33), true);
});

test('empty lists and groups', () => {
  assert.equal(L('n', 'in', []), false);
  assert.equal(L('n', 'not_in', []), true);
  assert.equal(L('s', 'contains_any', []), false);
  assert.equal(evalCondition({ all: [] }, look), true);
  assert.equal(evalCondition({ any: [] }, look), false);
});

test('contains_any is NFC + case-insensitive substring; empty string matches', () => {
  assert.equal(L('s', 'contains_any', ['HELLO']), true);
  assert.equal(L('s', 'contains_any', ['ün']), true); // decomposed ü
  assert.equal(L('s', 'contains_any', ['bye']), false);
  assert.equal(L('s', 'contains_any', ['']), true);
  assert.equal(L('n', 'contains_any', ['5']), false);
});

const rule = (id, priority, decision, reason, when, extra = {}) =>
  ({ id, priority, enabled: true, when, then: { decision, reason, freeze: false }, stop: false, ...extra });
const T = { all: [] };
const F = { any: [] };
const def = { decision: 'APPROVE', reason: 'NONE' };

test('ordering by priority then codepoint id; stop; disabled; default', () => {
  const rules = [rule('b', 1, 'HOLD', 'CARD_TESTING', T), rule('a', 1, 'APPROVE', 'NONE', T), rule('Z', 0, 'APPROVE', 'NONE', F)];
  assert.deepEqual(sortRules(rules).map((r) => r.id), ['Z', 'a', 'b']);
  assert.deepEqual(evaluateRules({ default: def, rules }, look).matched_rules, ['a', 'b']);
  rules[1].stop = true;
  assert.deepEqual(evaluateRules({ default: def, rules }, look).matched_rules, ['a']);
  rules[1].enabled = false;
  assert.deepEqual(evaluateRules({ default: def, rules }, look).matched_rules, ['b']);
  const none = evaluateRules({ default: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, rules: [rule('x', 1, 'DECLINE', 'MULE_ACTIVITY', F)] }, look);
  assert.deepEqual(none, { decision: 'HOLD', reason_codes: ['MULE_ACTIVITY'], matched_rules: [], freeze: false });
  assert.deepEqual(evaluateRules(undefined, look).decision, 'APPROVE');
});

test('combine: most severe decision, reasons in order, freeze only from DECLINE rules', () => {
  const a = rule('a', 1, 'HOLD', 'ACCOUNT_TAKEOVER', T);
  const b = rule('b', 2, 'DECLINE', 'MULE_ACTIVITY', T);
  b.then.freeze = true;
  const c = rule('c', 3, 'APPROVE', 'NONE', T);
  assert.deepEqual(combine([a, b, c], def), {
    decision: 'DECLINE', reason_codes: ['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY'], matched_rules: ['a', 'b', 'c'], freeze: true });
  assert.deepEqual(combine([c], def).reason_codes, ['NONE']);
  assert.equal(combine([a], def).freeze, false);
});

test('referencedFacts: enabled rules only, all branches, no event.*, no unknown names', () => {
  const rules = [
    rule('r1', 1, 'HOLD', 'NONE', { any: [{ fact: 'f.card_30m', op: 'gt', value: 1 }, { not: { fact: 'txn.hour', op: 'lt', value: 5 } }, { fact: 'event.amount', op: 'gt', value: 1 }] }),
    rule('r0', 2, 'HOLD', 'NONE', { fact: 'f.card_30m', op: 'gt', value: 1 }),
    { ...rule('r2', 0, 'HOLD', 'NONE', { fact: 'f.bills_20m', op: 'gt', value: 1 }), enabled: false },
    rule('r3', 3, 'HOLD', 'NONE', { fact: 'undefined.risk_score', op: 'gt', value: 1 }),
  ];
  assert.deepEqual(referencedFacts(rules), ['f.card_30m', 'txn.hour']);
});
