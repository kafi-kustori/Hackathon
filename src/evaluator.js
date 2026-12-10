// Rule evaluation (Rule Language 1.2-1.4).
import { isKnownKeyword } from './keywords.js';

const SEVERITY = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

function typeOf(x) {
  if (x === null) return 'null';
  if (Array.isArray(x)) return 'array';
  return typeof x;
}
const isScalar = (x) => ['string', 'number', 'boolean'].includes(typeOf(x));
const norm = (s) => s.normalize('NFC').toLowerCase();

/** Ascending Unicode codepoint order. */
export function compareCodepoints(a, b) {
  const x = Array.from(String(a));
  const y = Array.from(String(b));
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

export function sortRules(rules) {
  return [...(rules || [])].sort((a, b) => (a.priority - b.priority) || compareCodepoints(a.id, b.id));
}

function sameScalar(a, b) {
  return isScalar(a) && typeOf(a) === typeOf(b) && a === b;
}

function evalLeaf(leaf, lookup) {
  const v = lookup(leaf.fact);
  const missing = v === undefined || v === null;
  const { op, value } = leaf;
  if (op === 'is_missing') return missing;
  if (missing) return false;
  switch (op) {
    case 'eq': return sameScalar(v, value);
    case 'neq': return isScalar(v) && typeOf(v) === typeOf(value) && v !== value;
    case 'gt': return typeof v === 'number' && typeof value === 'number' && v > value;
    case 'gte': return typeof v === 'number' && typeof value === 'number' && v >= value;
    case 'lt': return typeof v === 'number' && typeof value === 'number' && v < value;
    case 'lte': return typeof v === 'number' && typeof value === 'number' && v <= value;
    case 'in': return Array.isArray(value) && isScalar(v) && value.some((x) => sameScalar(v, x));
    case 'not_in': return Array.isArray(value) && isScalar(v) && !value.some((x) => sameScalar(v, x));
    case 'contains_any': {
      if (typeof v !== 'string' || !Array.isArray(value)) return false;
      const hay = norm(v);
      return value.some((x) => typeof x === 'string' && hay.includes(norm(x)));
    }
    default: return false;
  }
}

/** Every condition is exactly true or false; nothing throws. */
export function evalCondition(cond, lookup) {
  if (cond === null || typeof cond !== 'object') return false;
  if (Array.isArray(cond.all)) return cond.all.every((c) => evalCondition(c, lookup));
  if (Array.isArray(cond.any)) return cond.any.some((c) => evalCondition(c, lookup));
  if (Object.prototype.hasOwnProperty.call(cond, 'not')) return !evalCondition(cond.not, lookup);
  if (typeof cond.fact === 'string') return evalLeaf(cond, lookup);
  return false;
}

/**
 * Combine the matched rules into one outcome.
 * The spec does not say how several matches combine; we take the most severe decision,
 * the matched reasons in evaluation order (deduplicated, NONE dropped when another exists),
 * and freeze when the final decision is DECLINE and a matched DECLINE rule freezes.
 */
export function combine(matchedRules, defaultOutcome) {
  if (matchedRules.length === 0) {
    const d = defaultOutcome || { decision: 'APPROVE', reason: 'NONE' };
    return { decision: d.decision, reason_codes: [d.reason], matched_rules: [], freeze: false };
  }
  let decision = matchedRules[0].then.decision;
  for (const r of matchedRules) {
    if (SEVERITY[r.then.decision] > SEVERITY[decision]) decision = r.then.decision;
  }
  let reasons = [];
  for (const r of matchedRules) if (!reasons.includes(r.then.reason)) reasons.push(r.then.reason);
  if (reasons.length > 1) reasons = reasons.filter((x) => x !== 'NONE');
  if (reasons.length === 0) reasons = ['NONE'];
  const freeze = decision === 'DECLINE'
    && matchedRules.some((r) => r.then.decision === 'DECLINE' && r.then.freeze === true);
  return { decision, reason_codes: reasons, matched_rules: matchedRules.map((r) => r.id), freeze };
}

/** Evaluate the live ruleset; lookup(name) returns the fact value or undefined. */
export function evaluateRules(liveRuleset, lookup) {
  const ruleset = liveRuleset || {};
  const matched = [];
  for (const rule of sortRules(ruleset.rules)) {
    if (rule.enabled === false) continue;
    if (!evalCondition(rule.when, lookup)) continue;
    matched.push(rule);
    if (rule.stop === true) break;
  }
  return combine(matched, ruleset.default);
}

/** Fact/feature names (not event.*) read anywhere by enabled rules, first-appearance order. */
export function referencedFacts(rules) {
  const names = [];
  const seen = new Set();
  const walk = (c) => {
    if (c === null || typeof c !== 'object') return;
    if (Array.isArray(c.all)) return c.all.forEach(walk);
    if (Array.isArray(c.any)) return c.any.forEach(walk);
    if (Object.prototype.hasOwnProperty.call(c, 'not')) return walk(c.not);
    const f = c.fact;
    if (typeof f !== 'string' || f.startsWith('event.') || !isKnownKeyword(f)) return;
    if (!seen.has(f)) { seen.add(f); names.push(f); }
  };
  for (const rule of sortRules(rules)) {
    if (rule.enabled === false) continue;
    walk(rule.when);
  }
  return names;
}
