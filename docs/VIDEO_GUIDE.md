# Night Watch — Video Guide (দেখে দেখে video বানানোর জন্য)

> সময়: মোট ৪–৫ মিনিট। প্রতিটা অংশের পাশে আনুমানিক সময় দেওয়া আছে।
> Live URL: **https://hackathon-production-62f74755.up.railway.app**
> GitHub: **https://github.com/kafi-kustori/Hackathon**

---

## ১. শুরু — আমরা কে, কী বানিয়েছি (২০ সেকেন্ড)

**বলবেন:**
"আমরা BYTE CITY AI Hackathon, Mission 01 — Night Watch-এর জন্য Byte City Bank-এর একটা real-time fraud rule engine API বানিয়েছি। এটা Railway-তে deploy করা আছে, আর grader যে event পাঠায় প্রতিটার সঠিক decision সাথে সাথে ফেরত দেয়।"

**দেখাবেন:** browser-এ `<URL>/health` → `{"status":"ok"}`

---

## ২. সমস্যাটা কী (৪০ সেকেন্ড)

**বলবেন — চারটা কঠিন জিনিস:**

1. **Rule আসে ইংরেজি বাক্যে।** Bank-এর risk desk fraud rule মুখে বলার মতো করে লেখে, যেমন
   *"If the customer's SIM was swapped 60 minutes ago or less… hold it for the analysts as an account takeover"*।
   এটাকে exact machine rule-এ বদলাতে হয়, আর রাতের মাঝখানে rule বদলে যায় (RULES_UPDATE)।
2. **টাকার হিসাব আসল।** প্রতিটা account-এর balance, HOLD (টাকা আটকে রাখা), FREEZE, analyst-এর FRAUD/LEGIT verdict, INTERNAL transfer — সব নিখুঁত হতে হবে। একই account-এ একসাথে ~৩০টা request আসে।
3. **Event এলোমেলো আসে।** ভুল order-এ, দুইবার, দেরিতে বা একদম না। `seq` দেখে সাজাতে হয়, হারানো event-এর জন্য 1.5 সেকেন্ড অপেক্ষা করে এগোতে হয়, প্রতিটা উত্তর 8 সেকেন্ডের মধ্যে।
4. **ভুলের দাম আছে।** fraud ছেড়ে দিলে একই চোর আবার আসে; Taka saved গোনা হয়।

---

## ৩. Architecture — একটা request কীভাবে চলে (১ মিনিট)

**দেখাবেন:** GitHub-এ README-র diagram গুলো: "Architecture at a glance", "Data model", "Request → response flows"।

**বলবেন — প্রতিটা `POST /decide`:**

| ধাপ | কী হয় | ভুল হলে |
|---|---|---|
| 1. Parse | JSON পড়া | `400 MALFORMED_JSON` |
| 2. Validate | সব field, type, enum, timestamp | `400 MISSING_FIELD / INVALID_FIELD / UNKNOWN_TYPE` |
| 3. Session/Account | session আছে কি, account config-এ আছে কি | `400 UNKNOWN_SESSION / UNKNOWN_ACCOUNT` |
| 4. Idempotency | একই seq + একই payload → আগের উত্তর হুবহু; ভিন্ন payload → | `409 PAYLOAD_MISMATCH` |
| 5. Ordering | পরের seq আগে এলে buffer-এ রেখে HTTP উত্তর আটকে রাখি; হারানো seq-এর জন্য gap timeout (1.5 s), পরে এলে | `409 STALE_SEQ` |
| 6. Process | প্রতিটা session-এ এক সময়ে একটা event, seq ক্রমে | — |
| 7. Store + reply | উত্তর seq অনুযায়ী জমা, duplicate-এ একই উত্তর | — |

**টাকার event-এর ৭ ধাপের pipeline:**
money in → credit ও APPROVE → frozen? → balance কম? → **rule engine** → hold capacity → freeze → balance update।

**মূল design সিদ্ধান্ত (বলবেন):**
"প্রতিটা session-এর event আমরা seq ক্রমে একটা একটা করে চালাই। তাই ৩০টা request একসাথে এলেও কখনো overspend হয় না, আর কোনটা আগে পৌঁছাল তাতে কিছু আসে যায় না। কোনো database নেই — সব state memory-তে, তাই উত্তর মিলিসেকেন্ডে।"

---

## ৪. AI অংশ — LLM Rule Compiler (১ মিনিট) ⭐ সবচেয়ে গুরুত্বপূর্ণ

**বলবেন:**
- ইংরেজি rule → exact JSON rule (`when` / `then` / `stop`) বানাতে আমরা **LLM** ব্যবহার করি।
- **API:** Token Harbor (OpenAI-compatible chat completions gateway)
- **Model:** `deepseek-v4.1-flash-1017-fast` (DeepSeek) — Night 0-এর rule হুবহু ঠিক, compile হয় ~1–2 সেকেন্ডে।
- **Prompt-এ যা থাকে:** পুরো keyword table (সব event field, 8টা built-in fact, 49টা feature, প্রতিটার মানে), desk-এর বলার নিয়ম ("60 or less" = `lte`, "is none of" = `not_in` …), outcome শব্দ ("hold it … as an account takeover" = HOLD + ACCOUNT_TAKEOVER), আর Night 0-এর উদাহরণ।
- **নিরাপত্তা জাল:**
  - LLM-এর উত্তর কড়াভাবে **validate** করি (structure, operator, keyword, value type, decision/reason)।
  - ভুল হলে কারণসহ **retry**; network error হলেও retry।
  - একই rule text আবার এলে **cache** থেকে — LLM call লাগে না।
  - সব rule **parallel**-এ compile, পুরো ruleset-এর জন্য 6.5 সেকেন্ডের hard deadline (grader-এর সীমা 8 s)।
  - Keyword table-এ নেই এমন কিছু (যেমন "risk score") → `undefined.*` fact, যা সবসময় missing → rule কখনো ভুলভাবে match করে না।

**দেখাবেন:** terminal-এ
```
node scripts/compile-check.js
```
→ ইংরেজি rule থেকে বানানো JSON, আর "identical to §1.7"।

**গুরুত্বপূর্ণ কথা:** LLM শুধু rule *অনুবাদ* করে। কোন transaction approve/hold/decline হবে সেটা deterministic code ঠিক করে — তাই একই রাত সবসময় একই উত্তর পায়।

---

## ৫. Rule engine আর Features (৩০ সেকেন্ড)

**বলবেন:**
- **Evaluator:** priority অনুযায়ী (সমান হলে id), `stop` মানা, disabled rule বাদ, কিছু match না করলে default।
  Operator-এর কড়া নিয়ম: missing হলে false (এমনকি `neq` ও), boolean সংখ্যা না, `contains_any` Unicode NFC + case-insensitive (Bangla memo-ও কাজ করে)।
- **Features:** keyword table-এর **49টা feature + 8টা built-in fact** — যেমন `f.failed_logins_45m`, `f.mins_since_sim_swap`, `f.out_count_10m`। রাতের history থেকে হিসাব, window-র দুই প্রান্তসহ, ঠিক key (account / customer / card / device / payee) মিলিয়ে, কোনগুলোতে current event গোনা হয় সেটা মেনে।
- Response-এ `facts`: enabled rule যেগুলো পড়ে সবগুলোর মান (missing হলে `null`)।

---

## ৬. Testing (৪০ সেকেন্ড)

**বলবেন — তিন স্তর:**

| স্তর | কী | ফলাফল |
|---|---|---|
| Unit + integration | validation, ordering, gap, duplicate, pipeline, features, evaluator, compiler | **121/121 pass** |
| Night 0 replay | অফিসিয়াল practice night, আসল LLM দিয়ে, প্রতিটা উত্তর expected-এর সাথে মিলিয়ে | **7/7 pass** |
| Critical edge suite (live URL) | team-এর বানানো test case: malformed JSON, missing/invalid field, unknown session/account, duplicate, payload mismatch, stale seq + concurrency, HOLD→FRAUD/LEGIT, FREEZE, INTERNAL transfer, hold capacity | **30/30 pass** |
| Live burst | একই account-এ 30টা request একসাথে | ঠিক 6টা approve, overspend 0, সর্বোচ্চ 0.78 s |

**দেখাবেন (একটা বেছে নিন):**
- terminal: `node scripts/critical-tests.js https://hackathon-production-62f74755.up.railway.app` → সব PASS
- অথবা local test console (`node scripts/ui-server.js 3001 <URL>` → browser-এ `localhost:3001`) → **Replay Night 0** → সব `match`

---

## ৭. Deployment (২০ সেকেন্ড)

**বলবেন:**
- **Railway**-তে একটা always-on Node.js process (1 replica, sleep বন্ধ — কারণ state memory-তে)।
- GitHub `main` branch থেকে deploy; env variable: `LLM_API_KEY`, `LLM_MODEL`।
- Deployment আমরা নিজেরা manually করেছি।
- Node.js 22+, **কোনো npm dependency নেই** — শুধু Node-এর built-in `http`, `test`, `fetch`।

---

## ৮. কে কী করেছে (২০ সেকেন্ড)

| কাজ | কে |
|---|---|
| Planning, workflow design, backend blueprint (API flow, data design) | **Team** (AI assistant দিয়ে review) |
| Plan অনুযায়ী code implementation | **AI coding assistants** — Claude Code (lead + review), Claude Code CLI via Token Harbor, Command Code |
| Test case design ও বাছাই | **Team** |
| Test case বানানো, চালানো, output-এর সাথে expected মেলানো | **AI** (team-এর বাছাই করা case অনুযায়ী) |
| Deployment (Railway, env, domain) | **Team — manually** |
| Runtime-এ rule অনুবাদ | LLM (Token Harbor → DeepSeek) |

---

## ৯. শেষ কথা (১০ সেকেন্ড)

"Night Watch spoken rule-কে exact rule-এ বদলায়, টাকার হিসাব নিখুঁত রাখে, আর এলোমেলো delivery-তেও সঠিক থাকে। ধন্যবাদ।"

---

### Video বানানোর টিপস
- Screen record: OBS বা Windows-এর `Win + Alt + R` (Xbox Game Bar)।
- ক্রম: browser (health) → README diagram → terminal (compile-check) → terminal (critical-tests) → README "Who did what"।
- YouTube-এ **Unlisted** বা Google Drive-এ **Anyone with the link** দিয়ে upload।
- ⛔ Video-তে কখনো `LLM_API_KEY` বা Railway Variables tab দেখাবেন না।
