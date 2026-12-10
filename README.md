# Night Watch — Byte City Bank real-time rule engine

Submission for **BYTE CITY AI Hackathon, RUET CSE Fest 2K27 — Mission 01 (Night Watch)**.

One HTTP service with two endpoints:

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | `{"status":"ok"}` |
| POST | `/decide` | one event in, one decision out (all 15 event types) |

## How it works

```
POST /decide
  → parse JSON (400 MALFORMED_JSON)
  → validate envelope + type fields (400 MISSING_FIELD / INVALID_FIELD / UNKNOWN_TYPE)
  → session + account checks (400 UNKNOWN_SESSION / UNKNOWN_ACCOUNT)
  → idempotency: same seq + same payload → stored answer; different payload → 409 PAYLOAD_MISMATCH
  → ordering: per-session nextSeq; later seqs are buffered (HTTP reply held),
    a missing seq is given up after config.gap_timeout_ms; a late copy → 409 STALE_SEQ
  → strictly sequential processing per session, in seq order
       money in        → credit, APPROVE
       money out       → frozen? → funds? → rule engine → hold capacity → freeze → apply
       RULES_UPDATE    → compile English rules → replace live ruleset (422 on failure)
       ANALYST_VERDICT → release / capture holds, mark fraudulent payees
  → store the answer under its seq → reply
```

- **State:** all in memory, isolated per `session_id` (accounts, available balances, open holds,
  hourly hold capacity, freezes, confirmed-fraud payees, event history, stored answers).
  Each session processes one event at a time in `seq` order, so concurrent requests on the same
  account can never overspend and the order of arrival never matters.
- **Rule compiler (the AI part):** each spoken-English rule is translated by an LLM into the exact
  rule language (`when` / `then` / `stop`). The prompt carries the full keyword table and the desk's
  wording conventions (Rule Language §1.7). Every answer is validated (structure, operators,
  keywords, value types, outcome) and retried once if invalid; identical texts are cached, all rules
  of a ruleset compile in parallel under a hard time budget. Anything the keyword table does not
  define compiles to a fact that always reads as missing.
- **Rule engine:** deterministic evaluator implementing the exact operator semantics (strict types,
  missing → false, `not` over missing → true, NFC + case-insensitive `contains_any`), priority /
  codepoint ordering, `stop`, disabled rules and the default outcome.
- **Facts & features:** every built-in fact and all 49 features of the keyword table, computed from
  the night's history with inclusive time windows, key matching and per-feature current-event rules.

## Project layout

| Path | What |
|---|---|
| `src/server.js` | HTTP server (`node:http`) |
| `src/app.js`, `src/session.js` | request flow, ordering, gap timer, idempotency, per-session state |
| `src/validate.js` | request validation |
| `src/pipeline.js` | money pipeline, holds, verdicts, freeze, capacity |
| `src/compiler.js`, `src/compiler-prompt.js` | LLM rule compiler |
| `src/evaluator.js` | rule evaluation |
| `src/features.js`, `src/keywords.js` | built-in facts and features |
| `test/` | unit tests + Night 0 end-to-end replay |
| `scripts/replay.js` | replay a night file against a live URL |

## Run

```bash
# Node.js 22+; no npm dependencies
export LLM_API_KEY=...            # OpenAI-compatible chat completions API key
export LLM_BASE_URL=...           # default https://tokenharbor.ai/v1
export LLM_MODEL=...              # default deepseek-v4.1-flash-1017-fast
npm start                         # PORT defaults to 3000
npm test                          # unit tests + Night 0 replay
node scripts/replay.js http://localhost:3000 test/night0.json
node scripts/critical-tests.js http://localhost:3000   # edge-case suite against a live service
node scripts/ui-server.js 3001 http://localhost:3000    # optional local test console (ui/)
```

## Deployment

Deployed on Railway as one always-on Node process (state is in memory, so the instance must not
sleep). Start command `npm start`; environment: `LLM_API_KEY` (required), `LLM_MODEL`, `LLM_BASE_URL`.
The platform provides `PORT`.

## Tech stack

- Node.js 24, plain ES modules, **zero npm dependencies** (`node:http`, `node:test`, global `fetch`)
- LLM: OpenAI-compatible chat completions API (Token Harbor gateway, DeepSeek model) used only to
  compile rule texts; everything else is deterministic code

## AI tools used to build it

- **Claude Code (Claude Opus)** — lead: planning, specs and interface contract, review of all code,
  features/evaluator, integration and tests
- **Claude Code CLI via Token Harbor (DeepSeek V4.1 Flash)** — core server, ordering, idempotency,
  money pipeline; LLM rule compiler
- **Command Code (DeepSeek V4 Pro)** — second review pass of the core part (gap timer, validation fixes)
- At runtime: an LLM (Token Harbor gateway, model `deepseek-v4.1-flash-1017-fast`) translates the spoken rules

## Credits

- [Token Harbor](https://tokenharbor.ai) OpenAI-compatible API gateway; DeepSeek models
- Node.js standard library only; no third-party packages
