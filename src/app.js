// The Night Watch application: createApp(deps) -> { handle(rawBody) }.
// HTTP itself lives in server.js; this module is pure logic so it can be unit tested
// with fake deps.

import { createSession, submit, canonicalKey } from './session.js';
import { processEvent, isMoneyEvent } from './pipeline.js';
import { validateEvent, isPlainObject } from './validate.js';

/**
 * deps = { compileRuleset, evaluateRules, referencedFacts, computeFacts, getFact } — see docs/CONTRACT.md.
 */
export function createApp(deps) {
  const sessions = new Map();

  async function handle(rawBody) {
    const parsed = parseBody(rawBody);
    if (!parsed.ok) return error(400, 'MALFORMED_JSON');

    const event = parsed.value;
    const invalid = validateEvent(event);
    if (invalid) return error(400, invalid);

    const isStart = event.type === 'SESSION_START';
    let session = sessions.get(event.session_id);
    if (!session) {
      if (!isStart) return error(400, 'UNKNOWN_SESSION');
      session = createSession(event.config, (state, current, seq) => processEvent(state, current, seq, deps));
      sessions.set(event.session_id, session);
    }

    if (hasUnknownAccount(session, event)) return error(400, 'UNKNOWN_ACCOUNT');

    // seq = 1 is always SESSION_START, and a repeated SESSION_START is seq 1 of its session.
    const seq = isStart ? 1 : event.seq;
    return submit(session, seq, canonicalKey(event), event);
  }

  return { handle };
}

function parseBody(rawBody) {
  if (typeof rawBody !== 'string') return { ok: false };
  let value;
  try {
    value = JSON.parse(rawBody);
  } catch {
    return { ok: false };
  }
  if (!isPlainObject(value)) return { ok: false };
  return { ok: true, value };
}

function error(status, code) {
  return { status, body: { error: code } };
}

function hasUnknownAccount(session, event) {
  if (!isMoneyEvent(event)) return false;
  if (!session.accounts.has(event.account_id)) return true;
  if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
    return !session.accounts.has(event.counterparty.account_id);
  }
  return false;
}
