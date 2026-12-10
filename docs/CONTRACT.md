# Night Watch — internal contract (read this first)

Official spec text: `docs/spec/problem_statement.txt`, `docs/spec/rule_language_layout.txt`
(+ `rule_language_raw.txt`). Practice night with exact expected answers: `test/night0.json`.
If this contract and the spec disagree, the spec wins — tell the reviewer.

Stack: **Node.js 24, plain ESM (`"type":"module"`), ZERO npm dependencies.** HTTP via `node:http`,
tests via `node:test` + `node:assert/strict` (`npm test` = `node --test test/`). LLM via global `fetch`.
All state is **in memory** (no database).

## Module layout and ownership

| File | Owner part | Exports |
|---|---|---|
| `src/server.js` | A | starts HTTP server on `process.env.PORT || 3000`; `GET /health`, `POST /decide` |
| `src/app.js` | A | `createApp(deps)` → `{ handle(rawBody: string): Promise<{status:number, body:object}> }` |
| `src/validate.js` | A | `validateEvent(obj)` → `null` or error code string |
| `src/session.js` | A | per-session state, ordering, gap timer, dedupe |
| `src/pipeline.js` | A | money pipeline, holds, verdicts, freeze, capacity |
| `src/features.js` | B | `computeFacts(names, event, ctx)`, `getFact(name, event, ctx)` |
| `src/evaluator.js` | B | `evaluateRules(ruleset, lookup)`, `referencedFacts(rules)`, `evalCondition(cond, lookup)` |
| `src/compiler.js` | C | `compileRuleset(ruleset, opts)` |
| `src/keywords.js` | B | `BUILTIN_FACTS`, `FEATURES` (arrays of keyword strings), `isKnownKeyword(name)` |

Parts work in parallel in separate worktrees. **Never create or edit files owned by another part.**
Part A must not import B/C modules directly in its own unit tests; `createApp(deps)` receives them:

```js
deps = {
  compileRuleset: async (rulesetJson) => ({ ok: true, rules: [CompiledRule...] } | { ok: false }),
  evaluateRules:  (liveRuleset, lookup) => EvalResult,
  referencedFacts:(compiledRules) => string[],
  computeFacts:   (names, event, ctx) => { [name]: value|null },
  getFact:        (name, event, ctx) => value | undefined,   // undefined = missing
}
```
`src/server.js` wires the real modules into `createApp`.

## Data shapes

```js
CompiledRule = { id, priority, enabled, when: Condition, then: { decision, reason, freeze }, stop }
Condition = { fact, op, value } | { all: [Condition] } | { any: [Condition] } | { not: Condition }
LiveRuleset = { version, default: { decision, reason }, rules: CompiledRule[] }   // rules may be []
EvalResult = { decision, reason_codes: string[], matched_rules: string[], freeze: boolean }
ctx (for features) = {
  history: Event[],            // every valid, non-duplicate, processed event of THIS session, seq order,
                               // NOT including the current event (raw request objects)
  balanceBefore: number,       // available balance of event.account_id just before this event
  confirmedFraudPayees: Set<string>,
}
```

## Evaluator rules (Part B) — Rule Language §1.2–1.4
- Sort rules: priority ascending, ties by id in ascending **codepoint** order (`a < b`, not localeCompare).
- `enabled:false` → skipped completely (not evaluated, its facts not reported).
- Evaluate in order; a matching rule → push id into matched_rules; if its `stop` is true → stop evaluating.
- No rule matched → `decision = default.decision`, `reason_codes = [default.reason]`, matched_rules `[]`.
- **Several rules matched (spec does not say how to combine — keep this in ONE function `combine()`):**
  decision = most severe (DECLINE > HOLD > APPROVE); reason_codes = reasons of matched rules in
  evaluation order, de-duplicated, with `"NONE"` removed if any other reason is present; `["NONE"]` if empty.
  `freeze` = final decision is DECLINE and any matched DECLINE rule has `then.freeze === true`.
- Leaf `{fact, op, value}`; `v = lookup(fact)`; `undefined` or `null` = missing.
  - `is_missing`: true iff missing/null (value ignored).
  - every other op: **false if missing/null**, also for `neq` and `not_in`.
  - `eq`/`neq`: same JSON type required (typeof, and booleans are not numbers); strings exact. Type differs → false (for both eq and neq).
  - `gt/gte/lt/lte`: fact and value must both be numbers (not booleans) else false.
  - `in`/`not_in`: value must be an array; element of a different type never equals. Empty array: in=false, not_in=true. not_in = fact present, and no element equals.
  - `contains_any`: fact must be a string, value array of strings; NFC-normalize + toLowerCase both; true if fact contains any element as substring; empty array false; `""` element matches any present string.
  - Objects/arrays as fact value → treat as type mismatch (false), except is_missing.
- `all: []` true; `any: []` false; `not` inverts (so `not` over a missing leaf is true — intended).
- `referencedFacts(rules)`: unique fact names used anywhere in the `when` of **enabled** rules
  (all branches, even ones short-circuited), first-appearance order, **excluding `event.*`**.
  Night 0 seq 6 reports `f.out_count_10m: 0` although that branch never decided anything.

## Facts lookup (Part B `getFact`)
- `event.<dotted.path>` → value at that path of the current event; absent or null → missing. No array indexing.
- Built-in facts and features below. Any other name → missing (`undefined`).
- `computeFacts(names, event, ctx)` → object with every name, value or `null` when missing.

### Built-in facts (money-out = TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY)
| keyword | value |
|---|---|
| account.balance | `ctx.balanceBefore`. Money-out only |
| txn.hour | Dhaka hour 0–23 = `Number(ts.slice(11,13))` (ts is always +06:00). Money-out only |
| txn.geo_is_home | `event.geo === event.customer.home_geo`; only money-out events that carry `geo` (TRANSFER, MFS_CASHOUT); else missing |
| txn.amount_pct_of_monthly_avg | `Math.floor(amount*100 / Math.max(1, avg_monthly_out))`. Money-out only |
| counterparty.is_new | `counterparty.first_seen === null`. TRANSFER only |
| counterparty.first_seen_days | whole calendar days from first_seen date (YYYY-MM-DD) to the event's Dhaka date (`ts.slice(0,10)`); missing if first_seen null. TRANSFER only |
| counterparty.confirmed_fraud | `ctx.confirmedFraudPayees.has(counterparty.account_id)` (boolean). TRANSFER only |
| counterparty.mins_since_beneficiary_add | floor minutes from the latest earlier BENEFICIARY_ADD of the same customer.id whose `beneficiary.account_id === counterparty.account_id`, to this event; missing if none. TRANSFER only |

### Features — general semantics (Rule Language §1.6)
- History = `ctx.history` (earlier processed events). Window "W minutes before": past event ts in `[t-W*60s, t]` inclusive.
- Key: past event counts only if it has the **same value** at the key as the current event.
  **If the current event has no value at the key → feature missing** (e.g. `f.card_30m` on a TRANSFER).
  A past event without the key never counts.
- "current counts" = the current event is also included if it qualifies (type/filter); otherwise only history.
- "Minutes since" = `Math.floor((t - t_prev)/60000)`; missing if none.
- Distinct counts: values of different types differ (use `typeof + ':' + value` as set key).
- Sums skip events without a numeric amount. OUT = {TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY}.
- Timestamps: `Date.parse(ts)` works (`+06:00` offset).

| keyword | what | event types | key | window | current counts? | empty |
|---|---|---|---|---|---|---|
| f.agents_90m | distinct agent_id | MFS_CASHOUT | account_id | 90 | YES | 0 |
| f.bills_20m | count | BILL_PAY | account_id | 20 | no | 0 |
| f.card_30m | count | CARD_TXN | card_id | 30 | no | 0 |
| f.card_cnt_5m | count | CARD_TXN | card_id | 5 | no | 0 |
| f.card_count_10m | count | CARD_TXN | card_id | 10 | no | 0 |
| f.card_max_120m | max amount | CARD_TXN | card_id | 120 | YES | missing |
| f.card_max_30m | max amount | CARD_TXN | card_id | 30 | no | missing |
| f.card_txn_15m | count | CARD_TXN | card_id | 15 | no | 0 |
| f.cash_count_60m | count | MFS_CASHOUT | customer.id | 60 | no | 0 |
| f.cash_max_45m | max amount | MFS_CASHOUT | account_id | 45 | no | missing |
| f.cashouts_10m | count | MFS_CASHOUT | account_id | 10 | no | 0 |
| f.cp_senders_30m | distinct account_id | TRANSFER | counterparty.account_id | 30 | YES | 0 |
| f.cust_amt_60m | sum amount (skip no-amount) | TRANSFER, LOGIN | customer.id | 60 | no | 0 |
| f.dev_big_60m | count where amount >= 10000 | TRANSFER, MFS_CASHOUT | device_id | 60 | no | 0 |
| f.dev_fail_30m | count where success === false | LOGIN | device_id | 30 | no | 0 |
| f.dev_people_60m | distinct customer.id | LOGIN, TRANSFER | device_id | 60 | no | 0 |
| f.devices_60m | distinct device_id | LOGIN | customer.id | 60 | no | 0 |
| f.failed_25m | count where success === false | LOGIN | customer.id | 25 | no | 0 |
| f.failed_logins_{20,30,45,60}m | count where success === false | LOGIN | customer.id | N | no | 0 |
| f.last_memo | memo of latest earlier | TRANSFER | account_id | all night | no | missing (also if that event has no memo / null) |
| f.last_out_memo | memo of latest earlier | TRANSFER, MFS_CASHOUT | account_id | all night | no | missing (same) |
| f.last_reset_method | method of latest earlier | PASSWORD_RESET | customer.id | all night | no | missing |
| f.mins_since_device_change | minutes since latest | DEVICE_CHANGE | customer.id | — | no | missing |
| f.mins_since_fail | minutes since latest with success === false | LOGIN | customer.id | — | no | missing |
| f.mins_since_login | minutes since latest with success === true | LOGIN | customer.id | — | no | missing |
| f.mins_since_out | minutes since latest | OUT | account_id | — | no | missing |
| f.mins_since_reset | minutes since latest | PASSWORD_RESET | customer.id | — | no | missing |
| f.mins_since_sim_swap | minutes since latest | SIM_SWAP | customer.id | — | no | missing |
| f.new_device | new_device_id of latest earlier | DEVICE_CHANGE | customer.id | all night | no | missing |
| f.out_cnt_60m | count | OUT | account_id | 60 | no | 0 |
| f.out_count_{10,15,20,25,30}m | count | OUT | account_id | N | no | 0 |
| f.out_new_sum_90m | sum amount where counterparty.first_seen missing or null | TRANSFER | account_id | 90 | no | 0 |
| f.out_sum_30m_inc | sum amount | OUT | account_id | 30 | YES | 0 |
| f.out_sum_{15,30,60,90}m | sum amount | OUT | account_id | N | no | 0 |
| f.payers_60m | distinct account_id | TRANSFER | counterparty.account_id | 60 | no | 0 |
| f.senders_15m | distinct account_id | TRANSFER | counterparty.account_id | 15 | YES | 0 |
| f.senders_to_cp_60m | distinct account_id | TRANSFER | counterparty.account_id | 60 | YES | 0 |
| f.small_card_10m | count where amount <= 100 | CARD_TXN | card_id | 10 | no | 0 |
| f.tr_max_60m | max amount | TRANSFER | account_id | 60 | no | missing |

Only the listed windows exist (`f.failed_logins_15m`, `f.out_count_60m` etc. are NOT keywords → missing).

## Response shapes (Part A)
- Non-money valid event: `{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}`
- Money event: `{decision, reason_codes, matched_rules, actions, balance_after, facts, explanation}`
  (`facts` = `{}` when the event did not reach the rule engine).
- Errors: `{ "error": CODE }` with 400 / 409 / 422 (see Problem Statement §8.4).
