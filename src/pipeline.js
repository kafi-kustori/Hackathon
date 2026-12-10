// The decision pipeline: money in/out, the rule engine call, hold capacity, freeze,
// analyst verdicts. Problem Statement §10.

export const MONEY_IN_TYPES = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
export const MONEY_OUT_TYPES = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);

export function isMoneyEvent(event) {
  return MONEY_IN_TYPES.has(event.type) || MONEY_OUT_TYPES.has(event.type);
}

export function ackBody() {
  return { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] };
}

function compilationFailed() {
  return { status: 422, body: { error: 'COMPILATION_FAILED' } };
}

/**
 * Process one event of a session and return {status, body}. Ordering, dedupe and bookkeeping
 * of the answer are session.js's job; this function only moves the bank's money and state.
 */
export async function processEvent(session, event, seq, deps) {
  switch (event.type) {
    case 'SESSION_START':
      return handleSessionStart(session, event, deps);
    case 'RULES_UPDATE':
      return handleRulesUpdate(session, event, deps);
    case 'ANALYST_VERDICT':
      applyVerdict(session, event);
      return { status: 200, body: ackBody() };
    default:
      if (MONEY_IN_TYPES.has(event.type)) return handleMoneyIn(session, event);
      if (MONEY_OUT_TYPES.has(event.type)) return handleMoneyOut(session, event, seq, deps);
      return { status: 200, body: ackBody() };
  }
}

async function handleSessionStart(session, event, deps) {
  const ruleset = event.config.rules;
  const version = ruleset.version ?? null;
  const fallback = normalizeDefault(ruleset.default);
  const compiled = await deps.compileRuleset(ruleset);

  if (compiled && compiled.ok) {
    session.live = { version, default: fallback, rules: toRules(compiled.rules) };
    return { status: 200, body: ackBody() };
  }
  // The night exists, with its config and accounts, but no rules: every event that reaches
  // the rule engine gets the ruleset's default.
  session.live = { version, default: fallback, rules: [] };
  return compilationFailed();
}

async function handleRulesUpdate(session, event, deps) {
  const ruleset = event.rules;
  const compiled = await deps.compileRuleset(ruleset);

  if (compiled && compiled.ok) {
    session.live = {
      version: ruleset.version ?? session.live.version,
      default: ruleset.default ? normalizeDefault(ruleset.default) : session.live.default,
      rules: toRules(compiled.rules),
    };
    return { status: 200, body: ackBody() };
  }
  return compilationFailed(); // the previous ruleset stays in force
}

function toRules(rules) {
  return Array.isArray(rules) ? rules : [];
}

function normalizeDefault(value) {
  if (value && typeof value.decision === 'string') {
    return { decision: value.decision, reason: typeof value.reason === 'string' ? value.reason : 'NONE' };
  }
  return { decision: 'APPROVE', reason: 'NONE' };
}

// Step 1: money coming in is always credited, even into a frozen account, and never reaches the rules.
function handleMoneyIn(session, event) {
  const account = session.accounts.get(event.account_id);
  account.available += event.amount;
  const kind = event.type === 'SALARY_CREDIT' ? 'salary credit' : 'remittance';
  return {
    status: 200,
    body: {
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
      balance_after: account.available,
      facts: {},
      explanation: `APPROVE: ${kind} of ${event.amount}; available balance ${account.available}.`,
    },
  };
}

// Steps 2–7.
function handleMoneyOut(session, event, seq, deps) {
  const account = session.accounts.get(event.account_id);

  // Step 2.
  if (account.frozen) {
    return declined(account, 'ACCOUNT_FROZEN', `DECLINE: account ${event.account_id} is frozen.`);
  }
  // Step 3.
  if (account.available < event.amount) {
    return declined(
      account,
      'INSUFFICIENT_FUNDS',
      `DECLINE: insufficient funds (available ${account.available} < amount ${event.amount}).`,
    );
  }

  // Step 4.
  const live = session.live;
  const ctx = {
    // A snapshot: the current event is appended to the session history once it is answered.
    history: session.history.slice(),
    balanceBefore: account.available,
    confirmedFraudPayees: session.confirmedFraudPayees,
  };
  const names = deps.referencedFacts(live.rules) ?? [];
  const facts = deps.computeFacts(names, event, ctx) ?? {};
  const evaluated = deps.evaluateRules(live, (name) => deps.getFact(name, event, ctx)) ?? {};

  let decision = typeof evaluated.decision === 'string' ? evaluated.decision : 'APPROVE';
  let reasonCodes =
    Array.isArray(evaluated.reason_codes) && evaluated.reason_codes.length ? [...evaluated.reason_codes] : ['NONE'];
  const matchedRules = Array.isArray(evaluated.matched_rules) ? [...evaluated.matched_rules] : [];
  let actions = [];

  // Step 5: this hour's analyst capacity.
  const hourKey = event.ts.slice(0, 13);
  const holdsThisHour = session.holdsByHour.get(hourKey) ?? 0;
  if (decision === 'HOLD' && holdsThisHour >= session.config.hold_capacity_per_hour) {
    decision = 'APPROVE';
    reasonCodes = ['HOLD_CAPACITY_EXCEEDED'];
  }

  // Step 6: freeze on a final DECLINE.
  if (decision === 'DECLINE' && evaluated.freeze === true) {
    actions = [{ type: 'FREEZE', account_id: event.account_id }];
    account.frozen = true;
  }

  // Step 7: apply the money effect.
  const receiverId = event.type === 'TRANSFER' && event.rail === 'INTERNAL' ? event.counterparty.account_id : null;
  if (decision === 'APPROVE') {
    account.available -= event.amount;
    if (receiverId) session.accounts.get(receiverId).available += event.amount;
  } else if (decision === 'HOLD') {
    account.available -= event.amount;
    session.holds.set(seq, {
      seq,
      account_id: event.account_id,
      amount: event.amount,
      receiver_id: receiverId,
      open: true,
    });
    session.holdsByHour.set(hourKey, holdsThisHour + 1);
  }

  return {
    status: 200,
    body: {
      decision,
      reason_codes: reasonCodes,
      matched_rules: matchedRules,
      actions,
      balance_after: account.available,
      facts,
      explanation: ruleExplanation(decision, reasonCodes, matchedRules, facts, actions),
    },
  };
}

function declined(account, reason, explanation) {
  return {
    status: 200,
    body: {
      decision: 'DECLINE',
      reason_codes: [reason],
      matched_rules: [],
      actions: [],
      balance_after: account.available,
      facts: {},
      explanation,
    },
  };
}

// A FRAUD verdict on an open hold releases the reservation; LEGIT captures it and, for an
// INTERNAL transfer, pays the receiver. Everything else has no money effect.
function applyVerdict(session, event) {
  const stored = session.entries.get(event.ref_seq);
  if (!stored || stored.state !== 'done') return;

  const hold = session.holds.get(event.ref_seq);
  if (hold && hold.open && stored.body?.decision === 'HOLD') {
    hold.open = false;
    if (event.verdict === 'FRAUD') {
      session.accounts.get(hold.account_id).available += hold.amount;
    } else if (hold.receiver_id) {
      session.accounts.get(hold.receiver_id).available += hold.amount;
    }
  }

  if (event.verdict === 'FRAUD' && stored.event.type === 'TRANSFER') {
    session.confirmedFraudPayees.add(stored.event.counterparty.account_id);
  }
}

function ruleExplanation(decision, reasonCodes, matchedRules, facts, actions) {
  const head =
    matchedRules.length > 0
      ? `${decision} by ${matchedRules.join(', ')} (${reasonCodes.join(', ')})`
      : `${decision} by default (${reasonCodes.join(', ')})`;
  const detail = formatFacts(facts);
  const clause = detail ? `; facts: ${detail}` : '';
  const freeze = actions.length > 0 ? `; action: FREEZE ${actions[0].account_id}` : '';
  return `${head}${clause}${freeze}.`;
}

function formatFacts(facts) {
  return Object.entries(facts)
    .map(([name, value]) => `${name}=${formatValue(value)}`)
    .join(', ');
}

function formatValue(value) {
  if (value === null || value === undefined) return 'null';
  return JSON.stringify(value);
}
