import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { compileRuleset, validateCompiled, parseModelJson } from '../src/compiler.js';
import { SYSTEM_PROMPT, buildUserPrompt, KNOWN_FACTS } from '../src/compiler-prompt.js';

/* ------------------------------------------------------------------ */
/* Fixtures: the real Night 0 texts                                    */
/* ------------------------------------------------------------------ */

const night0 = JSON.parse(readFileSync(new URL('./night0.json', import.meta.url), 'utf8'));

const R1_TEXT = night0.deliveries[0].event.config.rules.rules[0].text;
const R2_RULES = night0.deliveries[4].event.rules.rules;
const R2_ATO02_TEXT = R2_RULES[0].text;
const R2_ATO03_TEXT = R2_RULES[1].text;

/** Rule Language §1.7 — the exact compiled rules of Night 0. */
const EXPECTED_R1 = {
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
};

const EXPECTED_R2_ATO02 = { ...EXPECTED_R1 };

const EXPECTED_R2_ATO03 = {
  id: 'R-ATO-03',
  priority: 20,
  enabled: true,
  when: {
    all: [
      { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
    ],
  },
  then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
  stop: false,
};

const ATO02_MODEL_JSON = JSON.stringify({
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
});

const ATO03_MODEL_JSON = JSON.stringify({
  when: {
    all: [
      { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
    ],
  },
  then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
  stop: false,
});

/* ------------------------------------------------------------------ */
/* A fetch mock; there is no network here                              */
/* ------------------------------------------------------------------ */

function chatResponse(content, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return { choices: [{ index: 0, message: { role: 'assistant', content } }] };
    },
  };
}

/**
 * handler(callIndex, url, init) -> response | promise of response
 * The returned function records every call in mock.calls.
 */
function makeMockFetch(handler) {
  const calls = [];
  const mock = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { url, init, body, userContent: body?.messages?.at(-1)?.content ?? '' };
    calls.push(call);
    return handler(calls.length - 1, url, init);
  };
  mock.calls = calls;
  return mock;
}

function only(text, id = 'R-X', priority = 1) {
  return { version: 'T', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id, priority, enabled: true, text }] };
}

/* ------------------------------------------------------------------ */
/* Night 0                                                             */
/* ------------------------------------------------------------------ */

test('Night 0 R-1 text compiles to exactly the rule of section 1.7', async () => {
  const fetchMock = makeMockFetch(() => chatResponse(ATO02_MODEL_JSON));
  const ruleset = night0.deliveries[0].event.config.rules; // id R-ATO-02, priority 10, enabled true
  const result = await compileRuleset(ruleset, { apiKey: 'test-key', fetchImpl: fetchMock });

  assert.equal(result.ok, true);
  assert.deepEqual(result.rules, [EXPECTED_R1]);
  assert.equal(fetchMock.calls.length, 1);
  assert.equal(fetchMock.calls[0].url, 'https://tokenharbor.ai/v1/chat/completions');
  assert.equal(fetchMock.calls[0].body.model, 'deepseek-v4.1-flash-1017-fast');
  assert.equal(fetchMock.calls[0].body.temperature, 0);
  assert.equal(fetchMock.calls[0].body.messages[0].role, 'system');
  assert.equal(fetchMock.calls[0].body.messages[0].content, SYSTEM_PROMPT);
  assert.match(fetchMock.calls[0].userContent, /RULE TEXT:/);
  assert.ok(fetchMock.calls[0].userContent.includes(R1_TEXT));
  assert.equal(fetchMock.calls[0].init.headers.authorization, 'Bearer test-key');
});

test('Night 0 R-2 texts compile in parallel to exactly the rules of section 1.7', async () => {
  const fetchMock = makeMockFetch((i, url, init) => {
    const user = JSON.parse(init.body).messages.at(-1).content;
    if (user.includes(R2_ATO03_TEXT)) return chatResponse(`\`\`\`json\n${ATO03_MODEL_JSON}\n\`\`\``);
    if (user.includes(R2_ATO02_TEXT)) return chatResponse(`Here is the rule:\n${ATO02_MODEL_JSON}\nDone.`);
    return chatResponse('nope');
  });

  const result = await compileRuleset(
    { version: 'R-2', default: { decision: 'APPROVE', reason: 'NONE' }, rules: R2_RULES },
    { apiKey: 'test-key', fetchImpl: fetchMock },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.rules, [EXPECTED_R2_ATO02, EXPECTED_R2_ATO03]);
  assert.equal(fetchMock.calls.length, 2, 'one request per enabled rule');
});

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

test('parseModelJson reads fenced, prefixed and nested output', () => {
  assert.deepEqual(parseModelJson('```json\n{"a":{"b":1}}\n```'), { a: { b: 1 } });
  assert.deepEqual(parseModelJson('```\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseModelJson('Sure! {"a":"}"} hope that helps'), { a: '}' });
  assert.deepEqual(parseModelJson('{"a":{"b":{"c":2}}}'), { a: { b: { c: 2 } } });
  assert.throws(() => parseModelJson('no json here'));
  assert.throws(() => parseModelJson('{"a": '));
  assert.throws(() => parseModelJson(''));
});

test('the system prompt carries the whole keyword table and the desk conventions', () => {
  for (const fact of KNOWN_FACTS) {
    assert.ok(SYSTEM_PROMPT.includes(fact), `system prompt is missing keyword ${fact}`);
  }
  for (const phrase of [
    'is missing or null',
    'contains any of these, ignoring case',
    'is none of',
    'is one of',
    'it is not the case that',
    'is something other than',
    'both ... and ...',
    'either ... or ...',
    'undefined.',
    'ACCOUNT_TAKEOVER',
    'DORMANT_REACTIVATION',
    'don\'t check any further rules',
    'keep checking the rest',
    'freeze the account',
    R1_TEXT,
    R2_ATO03_TEXT,
  ]) {
    assert.ok(SYSTEM_PROMPT.includes(phrase), `system prompt is missing: ${phrase}`);
  }
  assert.match(buildUserPrompt(R1_TEXT), /Compile this rule text/);
});

/* ------------------------------------------------------------------ */
/* Caching, disabled rules, empty ruleset                              */
/* ------------------------------------------------------------------ */

test('the same text is compiled once and stays cached', async () => {
  const text = 'Cache me once: hold it with no fraud reason and keep checking the rest.';
  const fetchMock = makeMockFetch(() => chatResponse(ATO03_MODEL_JSON));
  const opts = { apiKey: 'test-key', fetchImpl: fetchMock };

  const first = await compileRuleset(only(text, 'A'), opts);
  const second = await compileRuleset(only(text, 'B', 5), opts);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(fetchMock.calls.length, 1, 'the second compile must come from the cache');
  assert.deepEqual(second.rules[0], { ...EXPECTED_R2_ATO03, id: 'B', priority: 5 });
});

test('identical texts inside one ruleset share a single request, in parallel', async () => {
  const text = 'Parallel cache text: approve it with no fraud reason and keep checking the rest.';
  const fetchMock = makeMockFetch(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return chatResponse(ATO03_MODEL_JSON);
  });
  const result = await compileRuleset(
    {
      version: 'T',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        { id: 'A', priority: 1, enabled: true, text },
        { id: 'B', priority: 2, enabled: true, text },
      ],
    },
    { apiKey: 'test-key', fetchImpl: fetchMock },
  );

  assert.equal(fetchMock.calls.length, 1);
  assert.deepEqual(result.rules.map((r) => r.id), ['A', 'B']);
});

test('a failed compilation is dropped from the cache', async () => {
  const text = 'Flaky rule: decline it as card testing and freeze the account and keep checking the rest.';
  const bad = makeMockFetch(() => chatResponse('not json'));
  const first = await compileRuleset(only(text), { apiKey: 'test-key', fetchImpl: bad });
  assert.equal(first.ok, false);

  const good = makeMockFetch(() => chatResponse(ATO02_MODEL_JSON));
  const second = await compileRuleset(only(text), { apiKey: 'test-key', fetchImpl: good });
  assert.equal(second.ok, true);
  assert.equal(good.calls.length, 1);
});

test('a disabled rule is never sent to the model', async () => {
  const fetchMock = makeMockFetch(() => chatResponse(ATO02_MODEL_JSON));
  const result = await compileRuleset(
    {
      version: 'T',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        { id: 'OFF', priority: 3, enabled: false, text: 'anything at all' },
        { id: 'ON', priority: 4, enabled: true, text: 'A unique text: approve it with no fraud reason and keep checking the rest.' },
      ],
    },
    { apiKey: 'test-key', fetchImpl: fetchMock },
  );

  assert.equal(fetchMock.calls.length, 1);
  assert.deepEqual(result.rules[0], {
    id: 'OFF',
    priority: 3,
    enabled: false,
    when: { all: [] },
    then: { decision: 'APPROVE', reason: 'NONE', freeze: false },
    stop: false,
  });
  assert.equal(result.rules[1].id, 'ON');
});

test('an empty ruleset compiles to an empty list without any request', async () => {
  const fetchMock = makeMockFetch(() => chatResponse(ATO02_MODEL_JSON));
  const result = await compileRuleset(
    { version: 'T', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
    { apiKey: 'test-key', fetchImpl: fetchMock },
  );

  assert.deepEqual(result, { ok: true, rules: [] });
  assert.equal(fetchMock.calls.length, 0);
});

test('opts override the base url, the model and the key', async () => {
  const fetchMock = makeMockFetch(() => chatResponse(ATO03_MODEL_JSON));
  await compileRuleset(only('Override me: hold it with no fraud reason and keep checking the rest.'), {
    apiKey: 'opts-key',
    fetchImpl: fetchMock,
    baseUrl: 'https://example.test/v1/',
    model: 'some-other-model',
  });

  assert.equal(fetchMock.calls[0].url, 'https://example.test/v1/chat/completions');
  assert.equal(fetchMock.calls[0].body.model, 'some-other-model');
  assert.equal(fetchMock.calls[0].init.headers.authorization, 'Bearer opts-key');
});

test('the environment configures the client when opts do not', async () => {
  const KEYS = ['LLM_API_KEY', 'HARBOR_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL'];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  try {
    delete process.env.LLM_API_KEY;
    process.env.HARBOR_API_KEY = 'harbor-key';
    process.env.LLM_BASE_URL = 'https://env.test/v1';
    process.env.LLM_MODEL = 'env-model';

    const fetchMock = makeMockFetch(() => chatResponse(ATO03_MODEL_JSON));
    const result = await compileRuleset(only('Env text, unique to this test.'), { fetchImpl: fetchMock });

    assert.equal(result.ok, true);
    assert.equal(fetchMock.calls[0].url, 'https://env.test/v1/chat/completions');
    assert.equal(fetchMock.calls[0].body.model, 'env-model');
    assert.equal(fetchMock.calls[0].init.headers.authorization, 'Bearer harbor-key');
  } finally {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('without an API key the ruleset fails immediately', async () => {
  const fetchMock = makeMockFetch(() => chatResponse(ATO02_MODEL_JSON));
  const result = await compileRuleset(only('Some text that needs the model.'), {
    apiKey: '',
    fetchImpl: fetchMock,
  });

  assert.equal(result.ok, false);
  assert.equal(typeof result.error, 'string');
  assert.equal(fetchMock.calls.length, 0);
});

/* ------------------------------------------------------------------ */
/* Retry, failure, timeout                                             */
/* ------------------------------------------------------------------ */

test('invalid output is retried once, with the reason, and can succeed', async () => {
  const fetchMock = makeMockFetch((i) => (i === 0 ? chatResponse('I think the rule is: {oops}') : chatResponse(ATO03_MODEL_JSON)));
  const result = await compileRuleset(only('Retry me: hold it with no fraud reason and keep checking the rest.'), {
    apiKey: 'test-key',
    fetchImpl: fetchMock,
  });

  assert.equal(result.ok, true);
  assert.equal(fetchMock.calls.length, 2);
  assert.match(fetchMock.calls[1].userContent, /rejected/);
  assert.match(fetchMock.calls[1].userContent, /valid JSON|JSON object/i);
});

test('invalid output twice fails the ruleset', async () => {
  const fetchMock = makeMockFetch(() => chatResponse('{"when": {"fact": "risk.score", "op": "gte", "value": 5}}'));
  const result = await compileRuleset(only('Twice bad: decline it as mule activity and keep checking the rest.'), {
    apiKey: 'test-key',
    fetchImpl: fetchMock,
  });

  assert.equal(result.ok, false);
  assert.equal(fetchMock.calls.length, 3);
  assert.match(fetchMock.calls[1].userContent, /not a keyword/);
});

test('an empty answer is retried once too', async () => {
  const fetchMock = makeMockFetch((i) => chatResponse(i === 0 ? '   ' : ATO03_MODEL_JSON));
  const result = await compileRuleset(only('Empty answer: hold it with no fraud reason and keep checking the rest.'), {
    apiKey: 'test-key',
    fetchImpl: fetchMock,
  });

  assert.equal(result.ok, true);
  assert.equal(fetchMock.calls.length, 2);
  assert.match(fetchMock.calls[1].userContent, /no text/);
});

test('a persistent request error fails that rule after retries', async () => {
  const fetchMock = makeMockFetch(() => chatResponse('', 500));
  const result = await compileRuleset(only('Server error: approve it with no fraud reason and keep checking the rest.'), {
    apiKey: 'test-key',
    fetchImpl: fetchMock,
  });

  assert.equal(result.ok, false);
  assert.equal(fetchMock.calls.length, 3);
});

test('a transient request error is retried', async () => {
  const fetchMock = makeMockFetch((i) => (i === 0 ? chatResponse('', 502) : chatResponse(ATO03_MODEL_JSON)));
  const result = await compileRuleset(only('Transient: hold it with no fraud reason and keep checking the rest.'), {
    apiKey: 'test-key',
    fetchImpl: fetchMock,
  });

  assert.equal(result.ok, true);
  assert.equal(fetchMock.calls.length, 2);
});

test('a hanging model is cut off at the deadline', async () => {
  const started = Date.now();
  const fetchMock = makeMockFetch(
    () =>
      new Promise((resolve, reject) => {
        // ignores the abort signal on purpose: the deadline must hold anyway
        setTimeout(() => reject(new Error('too late')), 3000).unref();
      }),
  );
  const result = await compileRuleset(only('Timeout me: hold it as card testing and keep checking the rest.'), {
    apiKey: 'test-key',
    fetchImpl: fetchMock,
    timeoutMs: 200,
  });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.ok(elapsed >= 190, `returned too early (${elapsed} ms)`);
  assert.ok(elapsed < 2000, `returned too late (${elapsed} ms)`);
});

test('the deadline also aborts the in-flight request', async () => {
  let aborted = false;
  const fetchMock = makeMockFetch(
    (i, url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      }),
  );
  const result = await compileRuleset(only('Abort me: decline it as card testing and freeze the account.'), {
    apiKey: 'test-key',
    fetchImpl: fetchMock,
    timeoutMs: 150,
  });

  assert.equal(result.ok, false);
  assert.equal(aborted, true);
});

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

test('validateCompiled accepts the shapes of section 1.7', () => {
  const ok = validateCompiled({
    when: { all: [] },
    then: { decision: 'APPROVE', reason: 'NONE', freeze: false },
    stop: false,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.rule.when, { all: [] });

  const many = validateCompiled({
    when: {
      not: { any: [{ fact: 'event.memo', op: 'contains_any', value: ['Cash', 'GROCERY'] }, { fact: 'f.last_memo', op: 'is_missing', value: null }] },
    },
    then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: true },
    stop: true,
  });
  assert.equal(many.ok, true);
});

test('freeze is forced to false outside DECLINE rules', () => {
  const checked = validateCompiled({
    when: { all: [] },
    then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: true },
    stop: false,
  });

  assert.equal(checked.ok, true);
  assert.equal(checked.rule.then.freeze, false);
});

test('validateCompiled rejects anything outside the grammar', () => {
  const bad = [
    // not an object
    null,
    // unknown operator
    { when: { fact: 'event.amount', op: 'over', value: 5 }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false },
    // fact the table does not define and no undefined. prefix
    { when: { fact: 'risk.score', op: 'gte', value: 5 }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false },
    { when: { fact: 'event.', op: 'eq', value: 1 }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false },
    // numeric operator with a string value
    { when: { fact: 'event.amount', op: 'gte', value: '50000' }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false },
    // in without an array
    { when: { fact: 'event.rail', op: 'in', value: 'RTGS' }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false },
    // contains_any with a non-string element
    { when: { fact: 'event.memo', op: 'contains_any', value: ['ok', 7] }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false },
    // missing value on an operator that needs one
    { when: { fact: 'event.amount', op: 'gte' }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false },
    // two shapes at once
    { when: { all: [], fact: 'event.amount', op: 'gte', value: 1 }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false },
    // unknown decision / reason / non-boolean flags
    { when: { all: [] }, then: { decision: 'BLOCK', reason: 'NONE', freeze: false }, stop: false },
    { when: { all: [] }, then: { decision: 'HOLD', reason: 'FRAUD', freeze: false }, stop: false },
    { when: { all: [] }, then: { decision: 'HOLD', reason: 'NONE', freeze: 'true' }, stop: false },
    { when: { all: [] }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: 'no' },
    // missing pieces
    { then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false },
    { when: { all: [] }, stop: false },
    { when: { all: [] }, then: { decision: 'HOLD', reason: 'NONE', freeze: false } },
  ];

  for (const value of bad) {
    const checked = validateCompiled(value);
    assert.equal(checked.ok, false, `should have been rejected: ${JSON.stringify(value)}`);
    assert.equal(typeof checked.error, 'string');
  }
});

test('validateCompiled enforces the depth limit', () => {
  let deep = { fact: 'event.amount', op: 'gte', value: 1 };
  for (let i = 0; i < 8; i += 1) deep = { not: deep };

  const tooDeep = validateCompiled({ when: deep, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false });
  assert.equal(tooDeep.ok, false);
  assert.match(tooDeep.error, /nests deeper/);
});

test('undefined.<name> facts are accepted and kept exactly', async () => {
  const body = JSON.stringify({
    when: { fact: 'undefined.failed_logins_15m', op: 'gte', value: 3 },
    then: { decision: 'HOLD', reason: 'NONE', freeze: false },
    stop: false,
  });
  const fetchMock = makeMockFetch(() => chatResponse(body));
  const result = await compileRuleset(only('A window the table does not have, in the 15 minutes before this event.'), {
    apiKey: 'test-key',
    fetchImpl: fetchMock,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.rules[0].when, { fact: 'undefined.failed_logins_15m', op: 'gte', value: 3 });
});

test('the compile deadline covers the whole ruleset, not one rule', async () => {
  const fetchMock = makeMockFetch(
    (i) =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve(chatResponse(ATO03_MODEL_JSON)), i === 0 ? 10 : 3000);
        t.unref();
      }),
  );
  const started = Date.now();
  const result = await compileRuleset(
    {
      version: 'T',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        { id: 'FAST', priority: 1, enabled: true, text: 'Fast rule text, unique.' },
        { id: 'SLOW', priority: 2, enabled: true, text: 'Slow rule text, unique.' },
      ],
    },
    { apiKey: 'test-key', fetchImpl: fetchMock, timeoutMs: 250 },
  );

  assert.equal(result.ok, false);
  assert.ok(Date.now() - started < 2000);
});
