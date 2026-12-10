/**
 * Night Watch — rule compiler (part C).
 *
 * Turns a ruleset of spoken-English rule texts into compiled rules, using an
 * OpenAI-compatible chat completions API.
 *
 *   compileRuleset(ruleset, opts) -> { ok: true, rules: CompiledRule[] }
 *                                 | { ok: false, error: string }
 *
 * The whole ruleset is compiled under one deadline (opts.timeoutMs, default 6500 ms):
 * one request per enabled rule, all in flight at the same time. Results are cached by
 * the exact rule text, in-flight requests included, and a successful translation is
 * reused forever.
 */

import { SYSTEM_PROMPT, isKnownFact, buildUserPrompt } from './compiler-prompt.js';

const DEFAULT_BASE_URL = 'https://tokenharbor.ai/v1';
const DEFAULT_MODEL = 'deepseek-v4.1-flash-1017-fast';
const DEFAULT_TIMEOUT_MS = 6500;

const MAX_DEPTH = 8;
const OPERATORS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing']);
const NUMERIC_OPS = new Set(['gt', 'gte', 'lt', 'lte']);
const ARRAY_OPS = new Set(['in', 'not_in']);
const DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);
const REASONS = new Set([
  'ACCOUNT_TAKEOVER',
  'MULE_ACTIVITY',
  'SOCIAL_ENGINEERING_SCAM',
  'CARD_TESTING',
  'DORMANT_REACTIVATION',
  'NONE',
]);

/** The stub a disabled rule compiles to; it is never sent to the model. */
const DISABLED_STUB = {
  when: { all: [] },
  then: { decision: 'APPROVE', reason: 'NONE', freeze: false },
  stop: false,
};

/** text -> Promise<CompiledRule | null>. Successful results stay forever. */
const cache = new Map();

/** Drop every cached translation. Exported for tests and manual checks. */
export function clearCache() {
  cache.clear();
}

/* ------------------------------------------------------------------ */
/* Parsing and validation                                              */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Pull the model's JSON object out of its answer: strips markdown fences and any
 * prose around it and returns the outermost {...}.
 * Throws an Error describing what was wrong when there is no usable object.
 */
export function parseModelJson(text) {
  if (typeof text !== 'string') throw new Error('model output is not text');
  let s = text.trim();
  if (s === '') throw new Error('model output is empty');

  const fenced = s.match(/^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/);
  if (fenced) s = fenced[1].trim();

  const start = s.indexOf('{');
  if (start === -1) throw new Error('model output contains no JSON object');
  const end = findObjectEnd(s, start);
  if (end === -1) throw new Error('model output contains an unterminated JSON object');

  const slice = s.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch (err) {
    throw new Error(`model output is not valid JSON (${err.message})`);
  }
}

/** Index of the "}" that closes the "{" at `start`, or -1. String-aware. */
function findObjectEnd(s, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Validate one model answer against the compiled-rule grammar and normalize it.
 * Returns { ok: true, rule: { when, then, stop } } or { ok: false, error: string }.
 *
 * Strictness: the shape, the operators, the value types, the decision, the reason and
 * the booleans must all be right. "freeze" is forced to false outside DECLINE rules.
 */
export function validateCompiled(obj) {
  if (!isPlainObject(obj)) return fail('the answer must be a JSON object');

  const when = checkCondition(obj.when, 1, 'when');
  if (!when.ok) return when;

  const then = obj.then;
  if (!isPlainObject(then)) return fail('"then" must be an object');
  if (!DECISIONS.has(then.decision)) {
    return fail(`"then.decision" must be APPROVE, HOLD or DECLINE (got ${JSON.stringify(then.decision)})`);
  }
  if (!REASONS.has(then.reason)) {
    return fail(`"then.reason" must be one of ${[...REASONS].join(', ')} (got ${JSON.stringify(then.reason)})`);
  }
  if (typeof then.freeze !== 'boolean') {
    return fail(`"then.freeze" must be true or false (got ${JSON.stringify(then.freeze)})`);
  }
  if (typeof obj.stop !== 'boolean') {
    return fail(`"stop" must be true or false (got ${JSON.stringify(obj.stop)})`);
  }

  return {
    ok: true,
    rule: {
      when: when.cond,
      then: {
        decision: then.decision,
        reason: then.reason,
        // Freezing only ever happens on a DECLINE rule.
        freeze: then.decision === 'DECLINE' ? then.freeze : false,
      },
      stop: obj.stop,
    },
  };
}

function fail(error) {
  return { ok: false, error };
}

function checkCondition(cond, depth, path) {
  if (depth > MAX_DEPTH) return fail(`${path} nests deeper than ${MAX_DEPTH} levels`);
  if (!isPlainObject(cond)) return fail(`${path} must be a JSON object`);

  const keys = Object.keys(cond);
  const groups = ['all', 'any', 'not'].filter((k) => k in cond);
  const leafKeys = keys.filter((k) => k === 'fact' || k === 'op' || k === 'value');

  if (groups.length > 0) {
    if (groups.length > 1 || leafKeys.length > 0 || keys.length !== groups.length) {
      return fail(`${path} must be exactly one of {"fact","op","value"}, {"all"}, {"any"} or {"not"}`);
    }
    const kind = groups[0];
    if (kind === 'not') {
      const child = checkCondition(cond.not, depth + 1, `${path}.not`);
      if (!child.ok) return child;
      return { ok: true, cond: { not: child.cond } };
    }
    if (!Array.isArray(cond[kind])) return fail(`${path}.${kind} must be an array of conditions`);
    const children = [];
    for (let i = 0; i < cond[kind].length; i += 1) {
      const child = checkCondition(cond[kind][i], depth + 1, `${path}.${kind}[${i}]`);
      if (!child.ok) return child;
      children.push(child.cond);
    }
    return { ok: true, cond: { [kind]: children } };
  }

  if (!('fact' in cond) || !('op' in cond)) {
    return fail(`${path} must be exactly one of {"fact","op","value"}, {"all"}, {"any"} or {"not"}`);
  }
  if (keys.some((k) => k !== 'fact' && k !== 'op' && k !== 'value')) {
    return fail(`${path} has keys the grammar does not allow: ${keys.join(', ')}`);
  }
  if (!isKnownFact(cond.fact)) {
    return fail(`${path}.fact is not a keyword of the table, an "event.<path>" or an "undefined.<name>" (got ${JSON.stringify(cond.fact)})`);
  }
  if (typeof cond.op !== 'string' || !OPERATORS.has(cond.op)) {
    return fail(`${path}.op is not an operator (got ${JSON.stringify(cond.op)})`);
  }

  const op = cond.op;
  if (op === 'is_missing') {
    return { ok: true, cond: { fact: cond.fact, op, value: null } };
  }
  if (!('value' in cond)) return fail(`${path} needs a "value" for operator ${op}`);
  const value = cond.value;

  if (NUMERIC_OPS.has(op)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return fail(`${path}.value must be a number for operator ${op} (got ${JSON.stringify(value)})`);
    }
  } else if (ARRAY_OPS.has(op)) {
    if (!Array.isArray(value)) return fail(`${path}.value must be an array for operator ${op}`);
    for (const el of value) {
      if (el !== null && typeof el !== 'string' && typeof el !== 'number' && typeof el !== 'boolean') {
        return fail(`${path}.value must only hold strings, numbers, booleans or null for operator ${op}`);
      }
    }
  } else if (op === 'contains_any') {
    if (!Array.isArray(value)) return fail(`${path}.value must be an array for operator contains_any`);
    for (const el of value) {
      if (typeof el !== 'string') return fail(`${path}.value must be an array of strings for operator contains_any`);
    }
  } else if (!(value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
    return fail(`${path}.value must be a string, a number, a boolean or null for operator ${op}`);
  }

  return { ok: true, cond: { fact: cond.fact, op, value } };
}

/* ------------------------------------------------------------------ */
/* LLM client                                                          */
/* ------------------------------------------------------------------ */

function resolveConfig(opts) {
  const env = (typeof process !== 'undefined' && process.env) || {};
  const apiKey = opts.apiKey ?? env.LLM_API_KEY ?? env.HARBOR_API_KEY ?? '';
  const timeoutMs = Number(opts.timeoutMs);
  return {
    baseUrl: String(opts.baseUrl ?? env.LLM_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
    // Never logged anywhere.
    apiKey: typeof apiKey === 'string' ? apiKey.trim() : '',
    model: String(opts.model ?? env.LLM_MODEL ?? DEFAULT_MODEL),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS,
    fetchImpl: opts.fetchImpl ?? globalThis.fetch,
  };
}

async function requestCompletion(userContent, ctx) {
  const res = await ctx.fetchImpl(`${ctx.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${ctx.apiKey}`,
    },
    body: JSON.stringify({
      model: ctx.model,
      temperature: 0,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
    }),
    signal: ctx.signal,
  });

  if (!res || res.ok === false || (typeof res.status === 'number' && res.status >= 400)) {
    throw new Error(`the model answered with HTTP ${res && res.status ? res.status : 'error'}`);
  }

  const data = await res.json();
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : undefined;
  const content = choice && choice.message ? choice.message.content : choice && choice.text;
  return typeof content === 'string' ? content : '';
}

function retryUserPrompt(text, previous, error) {
  return [
    buildUserPrompt(text),
    '',
    'Your previous answer was rejected and must be corrected.',
    `Previous answer: ${previous}`,
    `Why it was rejected: ${error}`,
    'Return the corrected JSON object only.',
  ].join('\n');
}

/**
 * Compile one rule text into its translation — { when, then, stop } — or null when the
 * text could not be compiled inside the ruleset's deadline. Never rejects.
 * Identical texts share one request, and one cache entry.
 */
function compileText(text, ctx) {
  const cached = cache.get(text);
  if (cached) return cached;

  const pending = compileUncached(text, ctx);
  cache.set(text, pending);

  pending.then(
    (result) => {
      if (result === null && cache.get(text) === pending) cache.delete(text);
    },
    () => {
      if (cache.get(text) === pending) cache.delete(text);
    },
  );

  return pending;
}

async function compileUncached(text, ctx) {
  let previous = '';
  let lastError = '';

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (Date.now() >= ctx.deadline) return null;

    let content;
    try {
      content =
        previous === '' ? await requestCompletion(buildUserPrompt(text), ctx) : await requestCompletion(retryUserPrompt(text, previous, lastError), ctx);
    } catch {
      // Transient request errors (429/5xx/network) are retried while enough time remains.
      if (ctx.signal && ctx.signal.aborted) return null;
      if (ctx.deadline - Date.now() < 1500) return null;
      lastError = 'request failed';
      continue;
    }

    previous = content;
    if (content.trim() === '') {
      lastError = 'the model answered with no text';
      continue;
    }
    try {
      const parsed = parseModelJson(content);
      const checked = validateCompiled(parsed);
      if (!checked.ok) {
        lastError = checked.error;
        continue;
      }
      return checked.rule;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* Ruleset compilation                                                 */
/* ------------------------------------------------------------------ */

function disabledRule(rule) {
  return {
    id: rule.id,
    priority: rule.priority,
    enabled: false,
    when: { all: [] },
    then: { ...DISABLED_STUB.then },
    stop: DISABLED_STUB.stop,
  };
}

/** The compiled rule: the translation plus the fields copied from the input rule. */
function withRuleFields(rule, translation) {
  if (translation === null) return null;
  return {
    id: rule.id,
    priority: rule.priority,
    enabled: rule.enabled === undefined ? true : rule.enabled,
    when: translation.when,
    then: translation.then,
    stop: translation.stop,
  };
}

function compileOneRule(rule, ctx) {
  if (!rule) return Promise.resolve(null);
  if (rule.enabled === false) return Promise.resolve(disabledRule(rule));
  const text = typeof rule.text === 'string' ? rule.text : String(rule.text ?? '');
  const shared = cache.has(text);
  return compileText(text, ctx).then((translation) => {
    // A shared in-flight compile from another session may have died on that session's
    // deadline; try once more under our own deadline if time remains.
    if (translation === null && shared && ctx.deadline - Date.now() > 2000 && !(ctx.signal && ctx.signal.aborted)) {
      return compileText(text, ctx).then((t) => withRuleFields(rule, t));
    }
    return withRuleFields(rule, translation);
  });
}

/**
 * Compile every enabled rule of a ruleset.
 *
 * @param {{rules?: Array<{id:string, priority:number, enabled:boolean, text:string}>}} ruleset
 * @param {{fetchImpl?:Function, baseUrl?:string, apiKey?:string, model?:string, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:true, rules:object[]}|{ok:false, error:string}>}
 */
export async function compileRuleset(ruleset, opts = {}) {
  const rules = ruleset && Array.isArray(ruleset.rules) ? ruleset.rules : [];
  if (rules.length === 0) return { ok: true, rules: [] };

  const needsModel = rules.some((rule) => rule && rule.enabled !== false);
  const ctx = resolveConfig(opts);
  if (needsModel && ctx.apiKey === '') return { ok: false, error: 'no API key configured' };
  if (needsModel && typeof ctx.fetchImpl !== 'function') return { ok: false, error: 'no fetch implementation available' };

  const deadline = Date.now() + ctx.timeoutMs;
  const controller = new AbortController();
  ctx.deadline = deadline;
  ctx.signal = controller.signal;

  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, ctx.timeoutMs);
  });

  try {
    const compiled = await Promise.race([Promise.all(rules.map((rule) => compileOneRule(rule, ctx))), expired]);

    if (compiled === null) return { ok: false, error: `compilation timed out after ${ctx.timeoutMs} ms` };
    if (compiled.some((rule) => rule === null)) return { ok: false, error: 'a rule could not be compiled' };
    return { ok: true, rules: compiled };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
