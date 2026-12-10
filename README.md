<div align="center">

# 🌙 Night Watch

### Real-time fraud rule engine for Byte City Bank

*Spoken-English fraud rules in, exact decisions out. Every transaction is decided in milliseconds and the money is tracked exactly.*

**BYTE CITY AI Hackathon · RUET CSE Fest 2K27 · Mission 01**

![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodedotjs&logoColor=white)
![Dependencies](https://img.shields.io/badge/npm%20dependencies-0-brightgreen)
![Tests](https://img.shields.io/badge/unit%20tests-121%2F121%20passing-success)
![Night 0](https://img.shields.io/badge/Night%200%20replay-7%2F7-success)
![Edge suite](https://img.shields.io/badge/live%20edge%20suite-30%2F30-success)
![LLM](https://img.shields.io/badge/LLM-DeepSeek%20via%20Token%20Harbor-6f42c1)
![Deploy](https://img.shields.io/badge/deployed%20on-Railway-0B0D0E?logo=railway&logoColor=white)

**Live API:** `https://hackathon-production-62f74755.up.railway.app`

[Overview](#-overview) · [Data model](#-data-model-in-memory-database) · [Functions](#-functions-and-their-purpose) · [Request flows](#-request--response-flows) · [Calculations](#-how-the-calculations-work) · [Testing](#-testing) · [Run & deploy](#-run-locally) · [Who did what](#-who-did-what)

</div>

---

## 📌 Overview

Night Watch is one HTTPS service with two endpoints:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness check, returns `{"status":"ok"}` |
| `POST` | `/decide` | One bank event in, one decision out. All 15 event types are supported. |

During a simulated **night**, the grader streams events: logins, SIM swaps, transfers, card payments, analyst verdicts, rule changes and more. For every money-out event the service answers **APPROVE / HOLD / DECLINE** with reason codes, matched rules, actions, the new balance, the facts it used and a human-readable explanation.

Four problems make this hard, and the service solves each one:

| Challenge | How Night Watch handles it |
|---|---|
| 🗣️ Rules arrive as **spoken English** and can change mid-night | An **LLM compiler** translates each sentence into a strict JSON rule. The result is validated, retried and cached. |
| 💰 **Real money**, with about 30 concurrent requests on one account | Each night is processed **strictly one event at a time, in `seq` order**, so overspending is impossible. |
| 🔀 Events arrive **out of order, duplicated, late or never** | Out-of-order events are buffered. A gap timeout skips a missing event, duplicates get the stored answer (idempotency), and late copies are refused. |
| ⏱️ Every answer is due within **8 seconds** | Data lives in memory, so answers take milliseconds. The LLM has a hard 6.5 s budget. |

### Architecture at a glance

```mermaid
flowchart LR
    G([Grader / Client]) -->|POST /decide| S[server.js<br/>HTTP layer]
    S --> A[app.js<br/>parse · validate · route]
    A --> SE[session.js<br/>idempotency · ordering · gap timer]
    SE --> P[pipeline.js<br/>money pipeline · holds · verdicts]
    P -->|SESSION_START /<br/>RULES_UPDATE| C[compiler.js<br/>LLM rule compiler]
    C <-->|chat completions| L[(Token Harbor API<br/>DeepSeek model)]
    P -->|money out| E[evaluator.js<br/>rule engine]
    E --> F["features.js<br/>facts + 49 features"]
    SE --- M[(In-memory store<br/>one per session)]
    P --- M
    F --- M
```

---

## 🗄️ Data model (in-memory database)

Night Watch uses **no external database**. A night is short, lives entirely inside one process and has to be answered in milliseconds, so all state is kept in an **in-memory store, isolated per `session_id`**. Logically it works like a small relational database. These are its "tables" and how they relate:

```mermaid
erDiagram
    SESSIONS ||--|{ ACCOUNTS : "owns (from config)"
    SESSIONS ||--|| LIVE_RULESET : "has one active"
    LIVE_RULESET ||--o{ COMPILED_RULES : "contains"
    SESSIONS ||--o{ ENTRIES : "stores one answer per seq"
    SESSIONS ||--o{ HISTORY : "keeps processed events"
    SESSIONS ||--o{ HOLDS : "tracks open holds"
    SESSIONS ||--o{ HOLDS_BY_HOUR : "counts holds per Dhaka hour"
    SESSIONS ||--o{ CONFIRMED_FRAUD_PAYEES : "remembers"
    ACCOUNTS ||--o{ HOLDS : "money reserved from"
    ENTRIES ||--o| HOLDS : "a HOLD answer creates"
    ENTRIES ||--|| HISTORY : "becomes, once answered"

    SESSIONS {
        string session_id PK
        object config "accounts, hold_capacity_per_hour, gap_timeout_ms"
        int nextSeq "next seq allowed to run"
        promise chain "serial processing queue"
        timer gapTimer "running only while blocked"
    }
    ACCOUNTS {
        string account_id PK
        string customer_id
        int available "available balance"
        bool frozen
    }
    LIVE_RULESET {
        string version
        object default "decision + reason when nothing matches"
    }
    COMPILED_RULES {
        string id PK
        int priority
        bool enabled
        object when "condition tree: all / any / not / leaf"
        object then "decision, reason, freeze"
        bool stop
    }
    ENTRIES {
        int seq PK
        string key "canonical payload, for dedupe"
        string state "pending / running / done"
        int status "HTTP status"
        object body "stored response"
    }
    HISTORY {
        int seq
        string type
        string ts
        object payload "raw event, used by features"
    }
    HOLDS {
        int seq PK "seq of the held transaction"
        string account_id FK
        int amount
        string receiver_id "INTERNAL transfer receiver or null"
        bool open
    }
    HOLDS_BY_HOUR {
        string hour_key PK "YYYY-MM-DDTHH (Dhaka time)"
        int count
    }
    CONFIRMED_FRAUD_PAYEES {
        string account_id PK "payee confirmed as FRAUD"
    }
```

| Table | Key | What it holds | Relations |
|---|---|---|---|
| **sessions** | `session_id` | One simulated night: its config, the `nextSeq` pointer, the processing queue and the gap timer | Parent of every other table |
| **accounts** | `account_id` | Available balance and frozen flag, loaded from `SESSION_START.config.accounts` | Session 1 → N accounts. Holds reserve money from an account. |
| **live ruleset** | — | The active rules after compilation, plus the `default` outcome | Replaced entirely by each successful `RULES_UPDATE` |
| **entries** | `seq` | One per seq: canonical payload key, state, stored HTTP status and body | A duplicate request is answered from here. A HOLD answer creates a hold. |
| **history** | order of `seq` | Every processed event, in seq order | Read by features (counts, sums, time since…) |
| **holds** | `seq` | Money reserved by a HOLD decision | `ANALYST_VERDICT.ref_seq` → hold: FRAUD releases it, LEGIT captures it |
| **holds by hour** | `YYYY-MM-DDTHH` | Holds already taken in that hour | Enforces `hold_capacity_per_hour` |
| **confirmed fraud payees** | `account_id` | Payees named in a FRAUD-confirmed transfer | Feeds the fact `counterparty.confirmed_fraud` |

> **Why in memory?** The grader replays each night against one running process, and the answer is due within seconds. In-memory maps give constant-time lookups with no network hop. Railway runs one always-on replica, so the state is never split across machines.

---

## 🧩 Functions and their purpose

<details open>
<summary><b>HTTP & request flow</b> — <code>src/server.js</code>, <code>src/app.js</code></summary>

| Function | Purpose |
|---|---|
| `route(req, res)` | Routes `GET /health`, `POST /decide` and 404. Reads the body with a 16 MB limit. |
| `readBody(req)` / `send(res, status, body)` | Reads the raw request body and writes JSON responses. |
| `createApp(deps)` | Builds the app with its dependencies (compiler, evaluator, features). Owns the `sessions` map. |
| `handle(rawBody)` | Main entry for `/decide`: parse → validate → find/create session → account check → `submit`. |
| `parseBody(rawBody)` | Parses JSON. Anything that is not a JSON object gets `400 MALFORMED_JSON`. |
| `hasUnknownAccount(session, event)` | Rejects money events for accounts (or INTERNAL receivers) not in the night's config. |

</details>

<details open>
<summary><b>Validation</b> — <code>src/validate.js</code></summary>

| Function | Purpose |
|---|---|
| `validateEvent(event)` | Checks the envelope and every type-specific field: presence, types, enums, timestamps, positive integer amounts. Returns `MISSING_FIELD`, `INVALID_FIELD` or `UNKNOWN_TYPE`. |
| `isPlainObject(value)` | Shared helper that accepts only real JSON objects. |

</details>

<details open>
<summary><b>Ordering, idempotency, gap timer</b> — <code>src/session.js</code></summary>

| Function | Purpose |
|---|---|
| `createSession(config, process)` | Creates the per-night store (accounts, live ruleset, history, holds, entries…). |
| `canonicalKey(event)` | Builds a canonical JSON with recursively sorted keys, ignoring `received_at`. This is the identity used for dedupe. |
| `submit(session, seq, key, event)` | The core of delivery handling. It returns the stored answer for duplicates, `409 PAYLOAD_MISMATCH` for a changed payload and `409 STALE_SEQ` for a seq that was skipped. It buffers future seqs and runs the next one. |
| `claim(session, seq, entry)` | Marks a seq as running, advances `nextSeq` and queues it. |
| `run(session, seq, entry)` | Processes one event, stores its answer, appends it to history and releases waiting duplicates. |
| `drain(session)` | Runs every buffered seq that is now next in line. |
| `enqueue(session, task)` | Promise chain that guarantees **one event at a time** per session. |
| `ensureGapTimer` / `restartGapTimer` | Starts or restarts the gap timer (`gap_timeout_ms`) only while a later seq waits for a missing one. |
| `blocked(session)` | True when `nextSeq` is missing but later seqs are waiting. |
| `giveUpMissingSeq(session)` | When the gap timer fires, skips the missing seq and continues with the buffered ones. |
| `dispose(session)` | Clears the timer (tests, shutdown). |

</details>

<details open>
<summary><b>Money pipeline</b> — <code>src/pipeline.js</code></summary>

| Function | Purpose |
|---|---|
| `processEvent(session, event, seq, deps)` | Dispatches by event type. |
| `handleSessionStart` | Compiles the night's ruleset and makes it live (`422 COMPILATION_FAILED` if compilation fails). |
| `handleRulesUpdate` | Compiles the new ruleset and replaces the live one. On failure the old ruleset stays live and the reply is `422`. |
| `handleMoneyIn` | `SALARY_CREDIT` / `REMITTANCE_IN`: credits the account (even a frozen one) and always APPROVEs. |
| `handleMoneyOut` | `TRANSFER` / `MFS_CASHOUT` / `CARD_TXN` / `BILL_PAY`: runs the 7-step pipeline below. |
| `applyVerdict` | `ANALYST_VERDICT`: releases (FRAUD) or captures (LEGIT) a hold and marks fraudulent payees. |
| `declined` | Builds the response for pipeline-level declines (frozen account, insufficient funds). |
| `ruleExplanation` / `formatFacts` / `formatValue` | Builds the human-readable `explanation` string. |
| `isMoneyEvent` / `ackBody` / `compilationFailed` | Small helpers. |

</details>

<details open>
<summary><b>LLM rule compiler (the AI part)</b> — <code>src/compiler.js</code>, <code>src/compiler-prompt.js</code></summary>

| Function | Purpose |
|---|---|
| `compileRuleset(ruleset, opts)` | Compiles every rule of a ruleset **in parallel** under a 6.5 s deadline. Returns `{ok, rules}`. |
| `compileOneRule(rule, ctx)` | Compiles one rule; disabled rules become a stub without calling the LLM. |
| `compileText(text, ctx)` | Returns the cached result for an identical text, or starts a new compile. |
| `compileUncached(text, ctx)` | Calls the LLM, validates the answer and retries with the error message, up to 3 attempts. |
| `requestCompletion(userContent, ctx)` | Sends the HTTPS request to the OpenAI-compatible chat completions API. |
| `parseModelJson(text)` | Pulls the JSON object out of the model's reply. |
| `validateCompiled(obj)` / `checkCondition(...)` | Strict schema check: structure, operators, known keywords, value types, decision and reason. |
| `retryUserPrompt(...)` | Builds the "your answer was wrong because …" retry prompt. |
| `clearCache()` | Empties the compile cache (tests). |

</details>

<details open>
<summary><b>Rule engine</b> — <code>src/evaluator.js</code></summary>

| Function | Purpose |
|---|---|
| `evaluateRules(liveRuleset, lookup)` | Runs enabled rules in order, collects matches and honours `stop`. |
| `sortRules(rules)` / `compareCodepoints(a, b)` | Order by `priority`, ties broken by rule `id` (codepoint order). |
| `evalCondition(cond, lookup)` | Recursively evaluates `all` / `any` / `not` / leaf conditions. |
| `evalLeaf(leaf, lookup)` | One comparison with exact semantics: strict types, missing → false, NFC + case-insensitive `contains_any`. |
| `combine(matchedRules, default)` | Merges the matches into one outcome: most severe decision, ordered unique reasons, freeze flag. |
| `referencedFacts(rules)` | Lists the facts the enabled rules read, so they are reported in `facts`. |

</details>

<details open>
<summary><b>Facts & features</b> — <code>src/features.js</code>, <code>src/keywords.js</code></summary>

| Function | Purpose |
|---|---|
| `getFact(name, event, ctx)` | Value of one fact for the current event (`event.*`, a built-in fact or a feature), or *missing*. |
| `computeFacts(names, event, ctx)` | All referenced facts for the response (`null` when missing). |
| `computeFeature(spec, event, ctx)` | Generic engine behind all 49 features: filter history by type, key and time window, then aggregate. |
| `builtin(name, event, ctx)` | The 8 built-in facts (`account.balance`, `txn.hour`, `counterparty.is_new`, …). |
| `getPath(obj, path)` | Reads dotted paths like `customer.id` safely. |
| `isKnownKeyword(name)` | Checks a name against the keyword table (`BUILTIN_FACTS`, `FEATURES`). |

</details>

---

## 🔄 Request → response flows

### 1. Every `POST /decide` (common path)

```mermaid
flowchart TD
    R([POST /decide]) --> J{Valid JSON object?}
    J -- no --> E1[400 MALFORMED_JSON]
    J -- yes --> V{Fields valid?}
    V -- no --> E2[400 MISSING_FIELD /<br/>INVALID_FIELD / UNKNOWN_TYPE]
    V -- yes --> S{Session exists?}
    S -- "no, and not SESSION_START" --> E3[400 UNKNOWN_SESSION]
    S -- yes / created --> AC{Accounts known?}
    AC -- no --> E4[400 UNKNOWN_ACCOUNT]
    AC -- yes --> D{Seq already seen?}
    D -- "same payload" --> OLD[Return the stored answer]
    D -- "different payload" --> E5[409 PAYLOAD_MISMATCH]
    D -- "no, but seq was skipped" --> E6[409 STALE_SEQ]
    D -- new --> O{seq == nextSeq?}
    O -- "later seq" --> BUF[Buffer it and hold the HTTP reply<br/>start gap timer]
    BUF -. "missing seq arrives,<br/>or gap timer gives up on it" .-> RUN
    O -- yes --> RUN[Process in seq order<br/>one event at a time]
    RUN --> T{Event type}
    T --> ST[SESSION_START /<br/>RULES_UPDATE]
    T --> MI[Money in]
    T --> MO[Money out]
    T --> AV[ANALYST_VERDICT]
    T --> OT[LOGIN, SIM_SWAP, DEVICE_CHANGE,<br/>PASSWORD_RESET, BENEFICIARY_ADD,<br/>SESSION_END]
    ST & MI & MO & AV & OT --> STORE[Store answer under seq<br/>append event to history]
    STORE --> OUT([HTTP response])
```

**Error rules:**

- `400` answers are never stored and do not use up the seq. The grader can resend a corrected event with the same seq.
- `422 COMPILATION_FAILED` is stored and uses up its seq.

### 2. Out-of-order delivery and the gap timer

```mermaid
sequenceDiagram
    autonumber
    participant G as Grader
    participant N as Night Watch
    G->>N: seq 1 SESSION_START
    N-->>G: 200 ACK (rules compiled)
    G->>N: seq 3 TRANSFER
    Note over N: nextSeq = 2 → buffer seq 3,<br/>hold its reply, start gap timer (1.5 s)
    G->>N: seq 2 LOGIN
    N-->>G: 200 ACK (seq 2)
    N-->>G: 200 decision (seq 3, now processed)
    G->>N: seq 5 CARD_TXN
    Note over N: seq 4 never arrives…
    Note over N: gap timer fires → give up seq 4,<br/>process seq 5
    N-->>G: 200 decision (seq 5)
    G->>N: seq 4 (late)
    N-->>G: 409 STALE_SEQ
    G->>N: seq 3 again (same payload)
    N-->>G: 200 same stored answer
```

### 3. Money-out pipeline (`TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`)

```mermaid
flowchart TD
    A([Money-out event]) --> B{Account frozen?}
    B -- yes --> X1[DECLINE · ACCOUNT_FROZEN]
    B -- no --> C{available ≥ amount?}
    C -- no --> X2[DECLINE · INSUFFICIENT_FUNDS]
    C -- yes --> D[Rule engine<br/>compute facts → evaluate live rules]
    D --> H{Decision HOLD and<br/>this hour's capacity used up?}
    H -- yes --> AP2[APPROVE · HOLD_CAPACITY_EXCEEDED]
    H -- no --> FZ{DECLINE and a matched<br/>DECLINE rule says freeze?}
    FZ -- yes --> FR[Freeze account<br/>action FREEZE]
    FZ -- no --> APPLY
    FR --> APPLY
    AP2 --> APPLY
    APPLY{Final decision} -- APPROVE --> M1["available −= amount<br/>INTERNAL: receiver += amount"]
    APPLY -- HOLD --> M2["available −= amount<br/>open a hold · hour count +1"]
    APPLY -- DECLINE --> M3[no money moves]
    M1 & M2 & M3 & X1 & X2 --> RESP([decision, reason_codes, matched_rules,<br/>actions, balance_after, facts, explanation])
```

### 4. Hold lifecycle (`ANALYST_VERDICT`)

```mermaid
stateDiagram-v2
    [*] --> Open: money-out gets HOLD, amount reserved
    Open --> Released: verdict FRAUD, amount returned to sender
    Open --> Captured: verdict LEGIT, money leaves (INTERNAL receiver credited)
    Released --> [*]
    Captured --> [*]
    note right of Released
        Any FRAUD verdict on a TRANSFER
        also marks the payee as confirmed fraud,
        so later rules can catch the same thief.
    end note
```

### 5. Rule compilation (`SESSION_START`, `RULES_UPDATE`)

```mermaid
flowchart LR
    T["Spoken rule text<br/>'If the SIM was swapped 60 minutes<br/>ago or less … hold it as an<br/>account takeover'"] --> CA{In cache?}
    CA -- yes --> OK
    CA -- no --> P[Prompt = keyword table +<br/>desk wording conventions +<br/>Night 0 examples]
    P --> LLM[(LLM<br/>DeepSeek via Token Harbor)]
    LLM --> PJ[Extract JSON]
    PJ --> VAL{Strict validation}
    VAL -- invalid --> RT[Retry with the error<br/>max 3 attempts, 6.5 s budget]
    RT --> LLM
    VAL -- valid --> OK["Compiled rule<br/>{when, then, stop}"]
    OK --> LIVE[Becomes the live ruleset]
    VAL -- "still invalid / timeout" --> F[422 COMPILATION_FAILED<br/>old ruleset stays live]
```

The LLM **only translates** rules. It never decides a transaction: decisions come from deterministic code, so the same night always gets the same answers.

---

## 🧮 How the calculations work

### Rule evaluation

1. Rules are sorted by **`priority`**; ties are broken by **rule `id`** in codepoint order.
2. Disabled rules are skipped. A rule whose `when` matches is collected, and a matching rule with **`stop: true`** ends evaluation.
3. **No match** → the ruleset's `default` (e.g. `APPROVE · NONE`).
4. **Several matches** → `combine()`:
   - **decision**: the most severe one, `DECLINE > HOLD > APPROVE`;
   - **reason_codes**: unique, in evaluation order (`NONE` dropped when another reason exists);
   - **freeze**: only if the final decision is DECLINE and a matched DECLINE rule asks for it.

### Operator semantics (exact)

| Rule | Behaviour |
|---|---|
| Missing fact | Every comparison is **false**, including `neq` and `not_in`. `not` over a missing comparison is therefore true. |
| Strict types | No coercion: `"5"` ≠ `5`, and `true` is not a number. |
| `gt` `gte` `lt` `lte` | Numbers only. |
| `in` / `not_in` | Value is (not) in a list. |
| `contains_any` | Text compare after Unicode **NFC** and lower-casing, so Bangla memos work too. |
| `is_missing` | True when the fact has no value. |

### Facts and features

- **8 built-in facts**, computed from the current event:

  | Fact | Calculation |
  |---|---|
  | `account.balance` | Balance before this transaction |
  | `txn.hour` | Hour of `ts` (Dhaka time) |
  | `txn.geo_is_home` | `geo == customer.home_geo` |
  | `txn.amount_pct_of_monthly_avg` | `floor(amount × 100 / max(1, avg_monthly_out))` |
  | `counterparty.is_new` | Payee has no `first_seen` |
  | `counterparty.first_seen_days` | Days between `first_seen` and the transaction date |
  | `counterparty.confirmed_fraud` | Payee is in the confirmed-fraud table |
  | `counterparty.mins_since_beneficiary_add` | Minutes since this customer added this payee |

- **49 features**, all computed by one generic engine `computeFeature(spec)`. Each spec says:

  | Part of the spec | Example |
  |---|---|
  | which **event types** count | `LOGIN`, or all money-out types |
  | **filter** | only failed logins; only amounts ≥ 10,000 |
  | **key** that must match the current event | `account_id`, `customer.id`, `card_id`, `device_id`, `counterparty.account_id` |
  | **time window**, both ends inclusive | 5 to 120 minutes, or the whole night |
  | whether the **current event** counts | e.g. `f.out_sum_30m_inc` |
  | **aggregate** | `count`, `sum`, `max`, `distinct`, `latest`, `minsSince` |

  Example: `f.failed_logins_45m` = the number of `LOGIN` events with `success = false` for the same `customer.id` in the last 45 minutes.

### Money arithmetic

| Event | Effect on balances |
|---|---|
| Money in | `available += amount` (always, even when frozen) |
| APPROVE | `available −= amount`; INTERNAL transfer: `receiver += amount` |
| HOLD | `available −= amount` (reserved), hold opened, `holdsByHour[hour] += 1` |
| Verdict FRAUD on a hold | `available += amount` (released back) |
| Verdict LEGIT on a hold | captured; INTERNAL transfer: `receiver += amount` |
| Hold capacity | If `holdsByHour[hour] ≥ hold_capacity_per_hour`, HOLD becomes `APPROVE · HOLD_CAPACITY_EXCEEDED` |

Because each session runs one event at a time, **30 simultaneous requests on one account can never overspend**. In the live test, exactly 6 of 30 were approved, the rest were declined for insufficient funds, and the final balance was exact.

---

## 🧪 Testing

| Level | What is covered | Result |
|---|---|---|
| **Unit + integration** (`npm test`) | Validation, ordering, gap timer, duplicates, pipeline, all features, evaluator, compiler (with a fake LLM) | ✅ **121 / 121** |
| **Night 0 replay** | The official practice night, real LLM, every answer compared with the expected answer | ✅ **7 / 7** |
| **Critical edge suite** (live URL) | Malformed JSON, missing/invalid fields, unknown session/account, duplicates, payload mismatch, stale seq, concurrency, HOLD → FRAUD / LEGIT, FREEZE, INTERNAL transfer, hold capacity | ✅ **30 / 30** |
| **Live burst** | 30 concurrent requests on one account | ✅ 6 approved, 0 overspend, max 0.78 s |

---

## 🚀 Run locally

```bash
# Node.js 22+ — no npm install needed (zero dependencies)
export LLM_API_KEY=...            # OpenAI-compatible chat completions API key
export LLM_BASE_URL=...           # default https://tokenharbor.ai/v1
export LLM_MODEL=...              # default deepseek-v4.1-flash-1017-fast
npm start                         # PORT defaults to 3000

npm test                                                  # unit tests + Night 0 replay
node scripts/replay.js http://localhost:3000 test/night0.json
node scripts/critical-tests.js http://localhost:3000      # edge-case suite against a live service
node scripts/ui-server.js 3001 http://localhost:3000      # optional local test console (ui/)
```

## ☁️ Deployment

- **Platform:** Railway. One always-on Node process with 1 replica and no sleep, because state is in memory.
- **Source:** GitHub `main` branch. Start command `npm start`; Railway provides `PORT`.
- **Environment:** `LLM_API_KEY` (required), `LLM_MODEL`, `LLM_BASE_URL`.
- The deployment was set up and verified **manually by the team**.

## 📁 Project layout

| Path | What |
|---|---|
| `src/server.js` | HTTP server (`node:http`) |
| `src/app.js`, `src/session.js` | Request flow, ordering, gap timer, idempotency, per-session state |
| `src/validate.js` | Request validation |
| `src/pipeline.js` | Money pipeline, holds, verdicts, freeze, capacity |
| `src/compiler.js`, `src/compiler-prompt.js` | LLM rule compiler |
| `src/evaluator.js` | Rule evaluation |
| `src/features.js`, `src/keywords.js` | Built-in facts and features |
| `test/` | Unit tests + Night 0 end-to-end replay |
| `scripts/` | Replay, live compile check, critical edge suite, local test console server |
| `ui/` | Local test console (browser) |
| `docs/` | Interface contract, spec extracts, video guide |

## 🛠️ Tech stack

- **Runtime:** Node.js 22+, plain ES modules, **zero npm dependencies** (`node:http`, `node:test`, global `fetch`)
- **LLM API:** [Token Harbor](https://tokenharbor.ai), an OpenAI-compatible chat completions gateway
- **Model:** `deepseek-v4.1-flash-1017-fast` (DeepSeek). It is used **only** to compile rule texts; everything else is deterministic code.
- **Hosting:** Railway

---

## 👥 Who did what

| Part | Done by |
|---|---|
| 🧭 Planning, workflow design, backend blueprint (API flow, data design, phases) | **Team** (an AI assistant was used to review the plan) |
| 💻 Code implementation, following the team's plan | **AI** coding assistants (see below) |
| 🎯 Test case design and selection | **Team** |
| 🧪 Building the selected tests, running them, comparing output with expected results | **AI** |
| ☁️ Deployment (Railway service, environment variables, public domain) | **Team, manually** |
| 🌙 At runtime: translating spoken rules into JSON rules | LLM (DeepSeek via Token Harbor) |

### AI tools used to build it

- **Claude Code (Claude Opus).** Lead coding assistant. It turned the team's plan into task specs and the interface contract, reviewed all code, and wrote features/evaluator, integration and tests.
- **Claude Code CLI via Token Harbor (DeepSeek V4.1 Flash).** Wrote the core server, ordering, idempotency, money pipeline and the LLM rule compiler.
- **Command Code (DeepSeek V4 Pro).** Did a second review pass of the core part (gap timer, validation fixes).

A step-by-step guide for the demo video (in Bangla) is in [docs/VIDEO_GUIDE.md](docs/VIDEO_GUIDE.md).

## 🙏 Credits

- [Token Harbor](https://tokenharbor.ai) OpenAI-compatible API gateway; DeepSeek models
- Node.js standard library only; no third-party packages
- Problem statement and rule language: BYTE CITY AI Hackathon, RUET CSE Fest 2K27
