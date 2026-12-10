// Per-session state: accounts, live ruleset, history, holds and the delivery bookkeeping
// (dedupe by canonical payload, seq ordering, gap timeout). Problem Statement §6, §8.4.

/**
 * One session is one simulated night. `process(session, event, seq)` performs the actual
 * event processing (pipeline.js); this module owns everything around it.
 */
export function createSession(config, process) {
  const accounts = new Map();
  for (const account of config.accounts) {
    accounts.set(account.account_id, {
      customer_id: account.customer_id,
      available: account.balance,
      frozen: false,
    });
  }

  return {
    config,
    process,
    live: {
      version: config.rules?.version ?? null,
      default: normalizeDefault(config.rules?.default),
      rules: [],
    },
    accounts,
    history: [], // raw request objects of every processed event, in seq order
    confirmedFraudPayees: new Set(),
    holds: new Map(), // seq -> open hold on the event of that seq
    holdsByHour: new Map(), // "YYYY-MM-DDTHH" -> holds taken in that Dhaka hour
    entries: new Map(), // seq -> {key, event, promise, resolve, status, body, state}
    nextSeq: 1,
    chain: Promise.resolve(), // serialises processing inside the session
    gapTimer: null,
  };
}

function normalizeDefault(value) {
  if (value && typeof value.decision === 'string') {
    return { decision: value.decision, reason: typeof value.reason === 'string' ? value.reason : 'NONE' };
  }
  return { decision: 'APPROVE', reason: 'NONE' };
}

function mismatch() {
  return { status: 409, body: { error: 'PAYLOAD_MISMATCH' } };
}

function stale() {
  return { status: 409, body: { error: 'STALE_SEQ' } };
}

/**
 * Canonical form of the whole request, object keys sorted recursively, without the
 * top-level received_at (which has no order and is not part of an event's identity).
 */
export function canonicalKey(event) {
  const copy = { ...event };
  delete copy.received_at;
  return canonicalJson(copy);
}

function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/**
 * Accept one validated event for a session and return the promise of its answer.
 * A duplicate shares the answer of the delivery it repeats; an out-of-order event is held
 * (its promise stays pending) until its turn comes or the gap timer gives its seq up.
 */
export function submit(session, seq, key, event) {
  const known = session.entries.get(seq);
  if (known) {
    if (known.key !== key) return Promise.resolve(mismatch());
    return known.promise; // replaying an answered seq, or joining one still in flight
  }

  // A seq below nextSeq with no stored answer was given up: the night has moved past it.
  if (seq < session.nextSeq) return Promise.resolve(stale());

  const entry = { key, event, state: 'pending', status: 0, body: null };
  entry.promise = new Promise((resolve) => {
    entry.resolve = resolve;
  });
  session.entries.set(seq, entry);

  if (seq > session.nextSeq) {
    ensureGapTimer(session);
    return entry.promise;
  }

  claim(session, seq, entry);
  drain(session);
  return entry.promise;
}

function claim(session, seq, entry) {
  entry.state = 'running';
  session.nextSeq = seq + 1;
  enqueue(session, () => run(session, seq, entry));
  // The gap window belongs to the *current* missing seq. Advancing nextSeq (because
  // that seq arrived or was given up) restarts the timer so the next missing seq gets
  // a full gap_timeout_ms rather than the remainder of the previous seq's window.
  restartGapTimer(session);
}

async function run(session, seq, entry) {
  let result;
  try {
    result = await session.process(session, entry.event, seq);
  } catch {
    result = { status: 500, body: { error: 'INTERNAL_ERROR' } };
  }
  entry.status = result.status;
  entry.body = result.body;
  entry.state = 'done';
  session.history.push(entry.event);
  entry.resolve({ status: entry.status, body: entry.body });
  drain(session);
  restartGapTimer(session);
}

/** Process the buffered seqs that follow nextSeq, in order, one at a time. */
function drain(session) {
  while (session.entries.get(session.nextSeq)?.state === 'pending') {
    const seq = session.nextSeq;
    claim(session, seq, session.entries.get(seq));
  }
}

function enqueue(session, task) {
  session.chain = session.chain.then(task).catch(() => {});
}

/**
 * The gap timer runs only while the session is blocked: something is buffered and nextSeq
 * itself is not. It is restarted whenever nextSeq advances, and cleared when the buffer is empty.
 * A newly buffered event must not push the deadline back, or a busy night could wait forever.
 */
function ensureGapTimer(session) {
  if (!session.gapTimer) restartGapTimer(session);
}

function restartGapTimer(session) {
  if (session.gapTimer) {
    clearTimeout(session.gapTimer);
    session.gapTimer = null;
  }
  if (!blocked(session)) return;
  session.gapTimer = setTimeout(() => {
    session.gapTimer = null;
    enqueue(session, () => giveUpMissingSeq(session));
  }, session.config.gap_timeout_ms);
}

// Blocked means: the next seq is unknown, yet a later seq is already waiting for its turn.
// An entry for nextSeq (pending or in flight) means the processor will move on by itself.
function blocked(session) {
  if (session.entries.get(session.nextSeq)) return false;
  for (const entry of session.entries.values()) {
    if (entry.state === 'pending') return true;
  }
  return false;
}

/** One missing seq is given up per gap period; whatever follows it is then drained. */
function giveUpMissingSeq(session) {
  if (!blocked(session)) {
    drain(session);
    restartGapTimer(session);
    return;
  }
  session.nextSeq += 1;
  drain(session);
  restartGapTimer(session);
}

/** Stop the gap timer; used when a session is abandoned (tests, shutdown). */
export function dispose(session) {
  if (session.gapTimer) {
    clearTimeout(session.gapTimer);
    session.gapTimer = null;
  }
}
