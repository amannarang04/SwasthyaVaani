# Architecture: BoloRegister

A voice-first register for ASHA and Anganwadi workers. The worker speaks a home visit in her own language (10 supported: English plus nine Indian languages, see 4.6). The app fills the register row, flags risks, saves offline, and exports the register.

This document covers the design, the speech pipeline, how it serves 150–200 concurrent workers (with measured load-test results), and what is deliberately left out.

---

## 1. Constraints that shaped the design

| Constraint | Source | Design consequence |
|---|---|---|
| The public repo must start with `docker compose up` and **no secret keys** | Hackathon rules | Speech uses the browser's built-in recogniser. Extraction uses a rule-based parser. Claude is an optional upgrade behind `ANTHROPIC_API_KEY`. |
| **150–200 concurrent workers** on modest hardware | Our target | The server does no speech work. Async API, multiple worker processes, small JSON requests. Load-tested at 200 users. |
| Low-end Android phones, patchy network | [research/evidence.md §4, §6](research/evidence.md): 66.8% of AWWs face network failures | Phone-first PWA, no build step, app shell cached offline, visits queued on the phone until sync. |
| Workers speak Hinglish and numbers in mixed forms ("58", "अट्ठावन", "साढ़े नौ", "one forty") | [research/domain.md §5](research/domain.md), [research/tech.md §1.5](research/tech.md) | Parser normalises digits, Devanagari numerals, Hindi and English number words, fractions, and self-corrections. |
| Risk decisions must be explainable and safe | Clinical context | Risk flags are deterministic rules from MoHFW, MoWCD and WHO thresholds. No model decides risk. |
| Health data of beneficiaries (DPDP Act 2023) | [research/tech.md §5](research/tech.md) | No audio stored. Per-worker data isolation. No GPS or face recognition. |

---

## 2. System overview

```mermaid
flowchart LR
  subgraph Phone["Worker's phone (PWA, vanilla JS)"]
    MIC[Mic button] --> WS[Web Speech API<br/>chosen language: hi-IN, ta-IN, ...]
    WS --> TX[Editable transcript]
    TX --> REV[Review form<br/>+ live risk flags]
    REV --> Q[(Offline queue<br/>localStorage)]
    SW[Service worker<br/>app-shell cache]
  end
  WS -. audio .-> GSPEECH[(Browser speech service<br/>Google, for Chrome)]
  subgraph Server["Docker: FastAPI + uvicorn x4"]
    API[REST API] --> EX{Extractor}
    EX -->|default, keyless| RULES[Rule parser<br/>+ per-language lexicons]
    EX -->|if ANTHROPIC_API_KEY| LLM[Claude Haiku<br/>checks the row]
    LLM -. error / busy .-> RULES
    API --> RISK[Risk rules<br/>MoHFW / MoWCD / WHO]
    API --> DB[(SQLite, WAL)]
  end
  TX -- POST /api/extract --> API
  Q -- POST /api/visits<br/>idempotent --> API
  REV -- POST /api/check --> API
```

### Components

| Component | Tech | File(s) | Responsibility |
|---|---|---|---|
| Worker app | HTML, CSS, vanilla JS, service worker | [static/](static/) | Language picker, login, mic, transcript, review form, offline queue, register view, print and CSV |
| Screen text | One JSON per language | [static/i18n/](static/i18n/) | All UI text, field labels, flag texts and example sentences. English is the default and the fallback |
| API | FastAPI, uvicorn (4 processes) | [app/main.py](app/main.py) | Auth, extract, check, save, list, CSV export, serves the app |
| Visit schemas | Python dict | [app/schemas.py](app/schemas.py) | One source of truth for fields, units, ranges, and Hindi/English spoken keywords. Other languages' keywords merge in from [app/lexicon/](app/lexicon/). The parser, LLM schema, validation and UI all read it |
| Rule parser | Python stdlib | [app/parser.py](app/parser.py) | Transcript to fields with no key and no network |
| LLM extractor (optional) | Anthropic SDK, `claude-haiku-5-5` routed to `claude-opus-5-5` | [app/llm.py](app/llm.py) | Better handling of free word order, names mid-sentence and number words |
| Validation and risk | Python | [app/risk.py](app/risk.py), [app/who_wfa.py](app/who_wfa.py) | Type and range checks, risk flags with a code plus Hindi and English text; the app shows each flag in the worker's language by its code |
| Storage and auth | SQLite (WAL), PBKDF2 | [app/db.py](app/db.py) | Workers, sessions, visits |

No frontend framework, no build step, no ORM, no message queue. Each of those would add install and failure surface without serving the one core flow.

---

## 3. The core flow

```mermaid
sequenceDiagram
  actor W as ASHA worker
  participant P as Phone app
  participant S as Speech service (browser)
  participant A as API
  participant D as SQLite
  W->>P: Tap mic, speak the visit
  P->>S: Audio stream (hi-IN)
  S-->>P: "सुनीता 7 महीने बीपी 150/100 वजन 58..."
  P->>A: POST /api/extract {visit_type, transcript}
  A->>A: Rule parser (or Claude) → fields
  A->>A: Validate ranges → risk rules
  A-->>P: fields, missing, problems, flags
  P->>W: Pre-filled form + red/amber flags
  W->>P: Correct a value
  P->>A: POST /api/check (debounced) → updated flags
  W->>P: Save
  P->>A: POST /api/visits {client UUID, fields}
  A->>A: Re-validate, recompute flags (never trust client)
  A->>D: INSERT OR IGNORE (UUID = idempotent)
  A-->>P: Saved visit with flags
  Note over P,A: If offline or 5xx: kept in phone queue, retried on `online` event and app open
```

### API

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /api/login` | none | Worker ID + PIN → session token |
| `GET /api/schemas` | none | Field definitions for the UI |
| `POST /api/demo-login` | none | Session for a random demo worker of a role, seeded with 3 past visits. Off when `SEED_DEMO` is not 1 |
| `POST /api/extract` | token | Transcript → fields, flags, missing fields, unplaced numbers, engine used, names fixed from her dictionary. `fast: true` returns the rule parser's row only; `expect` names the field a bare number answers |
| `POST /api/stt` | token | Audio (multipart) → transcript, language, engine, ms. Sarvam, then ElevenLabs. 20 per minute per worker, 3 MB cap |
| `POST /api/tts` | token | Text → MP3 read-back (Sarvam Bulbul), cached by text |
| `POST /api/check` | token | Re-validate edited fields and recompute flags |
| `POST /api/visits` | token | Save a visit. Idempotent on the client-generated UUID. `heard` (what speech filled) teaches her dictionary |
| `GET /api/visits` | token | This worker's visits only |
| `GET /api/visits.csv` | token | Register export (UTF-8 with BOM so Excel shows Devanagari) |
| `GET /api/dictionary` | token | Her name corrections, for the phone's offline copy |
| `GET /rules.json` | none | Lexicons, field limits and WHO tables for the phone's copy of the parser (`static/rules.js`). Outside `/api/` so the service worker caches it |
| `GET /api/health` | none | Liveness, and whether the LLM, server speech and voice read-back are enabled |

---

## 4. Speech and extraction pipeline

### 4.1 Speech to text: browser Web Speech API (default, keyless)

Verified facts that shaped the client code ([research/tech.md §1](research/tech.md)):

| Fact | Consequence in the code |
|---|---|
| Chrome desktop and Android support `hi-IN` and the other Indian locales used here. Firefox has no cloud recogniser. Safari needs Siri enabled. | Mic shows a "use Chrome or type" message where unsupported. The transcript box always accepts typing. |
| Android Chrome **ignores `continuous`** and ends after about 1 s of silence. Desktop ends after about 15 s. | The client restarts recognition on `end` until the worker taps stop, and appends to the existing text ([static/app.js](static/app.js), `listenOnce`). |
| `hi-IN` returns Devanagari **with digits** ("वजन 58", "120/80", "9.5"). English loanwords come back in Devanagari ("फीवर", "विजिट"). | The parser keyword lists include Devanagari loanwords. Hindi number words are still supported for other engines. |
| "बटा" (as in 120 बटा 80) was misheard as "बात". | "बात" is accepted as a BP separator between two numbers. |
| Needs a **secure context**: HTTPS, or `localhost`. | Testing from a phone needs an HTTPS URL (a deployed link or a tunnel), not the laptop's LAN IP. |
| Audio goes to Google's speech service. There is no data-processing contract for this use. | The record screen tells the worker this, and the demo uses synthetic names only. With `SARVAM_API_KEY`, audio goes to Sarvam (servers in India) instead, and the record screen says so (4.4). Production needs a data-processing contract or a self-hosted engine (4.5). |

### 4.1b Mic behaviour (hold to talk, or tap for hands-free)

Modelled on dictation apps like Wispr Flow: speaking must never "break" the visit.

| Situation | What happens | Where |
|---|---|---|
| Hold the mic | Push-to-talk; letting go stops and fills the register | `static/app.js`, pointer handlers |
| Quick tap | Hands-free until the next tap. Stops by itself after 30 s of silence | `onTick` |
| A pause, or Chrome ending its session (Android: ~1 s of silence) | Recognition restarts; parts join the same transcript; words still unfinished at the break are kept | `listen`, `onend` |
| Network blip (`network` error) | Retries 3 times with backoff while showing "weak connection"; if it never returns, everything said so far is kept and the worker can continue or type | `onend` |
| Android repeating the session's text, stutters, "um" / "अं" | Repeats are merged, doubled words and fillers dropped, on the phone and again in the parser | `addFinal`, `tidy`, `parser.tokenize` |
| A mistake | "Scratch that" / "मिटा दो" or the Undo button removes the last part; spoken corrections ("58 nahi 56", "Sunita, sorry, Sunaina", "BP 120 by 80, no wait, 130 by 90") keep the corrected value | `addFinal`, `parser._backtrack` |
| Mic blocked or busy, language not supported | Clear message; typing always works | `onerror` |
| A sentence the parser cannot handle | `/api/extract` never fails on it: the form opens empty for manual entry. A fuzz test feeds 1,500 random garbled sentences per register | `app/main.py`, `tests/test_robustness.py` |

### 4.2 Rule parser (default extractor, no key)

[app/parser.py](app/parser.py), about 560 lines, stdlib only, plus one word list per language in [app/lexicon/](app/lexicon/). It is number-centric: every number in the transcript goes into at most one field.

1. **Normalise:** lowercase; native digits of nine Indian scripts to ASCII (५८, ৫৮, ௫௮ → 58); drop nukta; chandrabindu to anusvara.
2. **Tokenise and merge numbers:**
   - Hindi words 1–99 and ordinals: अट्ठावन → 58, छठा → 6.
   - English words: "fifty five" → 55, "one forty" → 140.
   - Fractions: साढ़े नौ → 9.5, डेढ़ साल → 18 months.
   - Hundreds: एक सौ बीस → 120.
   - Decimals: दस point पांच → 10.5.
   - Mixed units: 9 किलो 400 ग्राम → 9.4.
   - Self-corrections: "58 नहीं 56", "12.5 nahi nahi 11.5" → keep the last number.
3. **Special patterns first:**
   - BP: "120/80", "120 बटा 80", "bp 120 80", "upar 120 neeche 80".
   - Td dose: "टीटी 2", "pehla tika", "booster".
   - Urine albumin: "2 प्लस", "nil".
   - Child age: "2 साल 3 महीने", "डेढ़ साल".
   - Dates: "15 तारीख", "5 दिसंबर", "10 दिन बाद", "अगले हफ्ते".
   - Date of birth: "जन्म 10 जनवरी 2025" → age, not next visit.
4. **Place every remaining number**, in this order:
   1. the keyword just before it ("वजन 58");
   2. the unit just after it ("58 किलो");
   3. a keyword just after it ("30 iron ki goli").

   Numbers it cannot place are returned as `unplaced`, and the UI asks the worker to put them in the right box.
5. **Names:**
   - After a cue: "पति का नाम रमेश", "माँ पूजा".
   - The "X की बेटी" pattern gives the mother's name.
   - Otherwise, the leading words of the note.
   - "माँ का दूध" is rejected as a name because a possessive must be followed by "नाम".
6. **Phrases with negation:** "सूजन नहीं" and "कोई सूजन नहीं" do not record swelling.

**Measured accuracy:** [scripts/eval_parser.py](scripts/eval_parser.py) scores the parser on 25 Hindi and Hinglish visit notes, with expected values, written by a separate research pass ([research/domain.md §5](research/domain.md)). It scored **84.8%** on first contact. After we fixed the general patterns those notes exposed (English numbers, upar/neeche BP, "nahi nahi", date of birth, calcium vs iron tablets), it scores **98.2% (112/114 fields), with 0 spurious fields**. The 2 misses are names spoken mid-sentence. This is the rules' known limit, and the LLM path handles it. These notes are typed, not real ASR output from rural speech, so treat the number as an upper bound.

### 4.3 Claude extractor (optional, `ANTHROPIC_API_KEY`)

- **Extraction is a tool call.** The tool `fill_register_row` has a strict JSON schema generated from [app/schemas.py](app/schemas.py), with every field nullable, plus an `unclear` list where the model quotes what it could not place. `tool_choice` stays `auto`, because Opus 5.5 rejects forced tool use; the prompt asks for the call and `strict: true` guarantees the schema. `effort: low` keeps latency down.
- **Live path (Round 3).** The phone asks for the rule parser's row first (`fast: true`) and shows it within one round trip. It then asks again without `fast`; Haiku's row arrives in about 3 s, with a 6 s limit on the phone. Values Haiku changes flash once and are counted in a receipt line ("AI checked it in 2.5 s and changed 1"). Fields she edited by hand or answered by voice are never overwritten.
- **Routing.** The rule parser runs first, because it is free. Then `claude-haiku-5-5` fills the row. With `LLM_ESCALATE=1`, its row is used unless one of these is true; then `claude-opus-5-5` fills the row again. Escalation is off by default because the benchmark below shows it changed no answer at 12 times the cost:
  - it disagrees with the rule parser on a field the parser found (two independent extractors agreeing is the confidence signal);
  - its `unclear` list is not empty;
  - a value fails the range checks;
  - it made no tool call, or it refused.
  Fields that only the model found do not trigger escalation: free word order is where it beats the rules. The escalation log names fields, never values. Opus has server-side refusal fallback on (`fallbacks: "default"`); Haiku has none.
- **Benchmark.** [scripts/bench_models.py](scripts/bench_models.py) runs the rule parser, Haiku 5.5, Sonnet 5.5, Opus 5.5 and two routers (Haiku, then Sonnet or Opus) on 32 labelled Hinglish notes in [scripts/hinglish_cases.json](scripts/hinglish_cases.json). It reports field accuracy, rows fully right, invented fields, median and p90 latency, and cost per 1,000 visits from the API's token counts. The router rows reuse the same API calls, so one run cost $0.82. The notes are typed, not real speech-recognition output.
- **Result (7 Dec 2026).** Rule parser 90.0% of 170 fields; Haiku 5.5, Sonnet 5.5 and Opus 5.5 all 100.0%. Cost per 1,000 visits: Haiku $0.47, Sonnet $8.34, Opus $16.95, router to Opus $5.61. The router escalated 9 of 32 notes and changed no answer, because Haiku was already right. On this set Haiku alone is the best choice; routing needs notes the small model gets wrong to pay off. Full table in the [README](README.md#model-routing-and-benchmark).
- The prompt forbids guessing: a field is null unless it was said.
- **Failure is never fatal.** Any of these falls back to the rule parser, and the response says which engine and model ran:
  - rate limit, API error, or network error;
  - neither model gives a usable tool call (refusal, `max_tokens`, or no call);
  - no LLM slot free within 3 s.
- **Concurrency cap:** 16 in-flight calls per worker process (`LLM_MAX_CONCURRENCY`), so a burst of 200 users cannot pile up unbounded requests.
- The model only extracts. Validation and risk flags run on its output exactly as on the rule parser's.

### 4.4 Server speech (Round 3, optional `SARVAM_API_KEY`)

- **Capture.** `MediaRecorder` with echo cancellation and noise suppression; webm/opus on Android, mp4 on iPhone, uploaded as-is. A level meter (Web Audio `AnalyserNode`) rejects recordings with no speech before upload. Recording stops at 28 s, because Sarvam's real-time API takes 30 s per request.
- **Transcription.** `saaras:v4`, `mode=codemix`, language `unknown` (auto-detect) by default. Key terms: register words (BP, Hb, IFA, MUAC, Td) and up to 35 names from her own corrections and visits. ElevenLabs Scribe v2 takes over on any Sarvam error or after 7 s. After a server failure, the phone uses the browser's recogniser for 2 minutes.
- **Nothing lost.** With no signal, or when every engine fails, the recording goes to IndexedDB under a UUID. On `online` and at app start, waiting recordings are transcribed and shown on the home screen as "Ready to check". She opens each one, checks it, and saves it; nothing is saved without her. The recording is deleted only when the visit is saved or queued.
- **Read-back.** After each fill: name, serious risk signs, then a question for the first missing key value (ANC: name, month, BP, Hb, weight; child: name, age, weight, MUAC). Text from the UI language's strings; audio from Sarvam `bulbul:v3`, cached per text, else the phone's `speechSynthesis` voice if one exists for the language, else text only. The first tap plays a silent clip so iPhones allow audio later.
- **Voice patch.** **Answer** records her reply and stops 1.4 s after she stops talking. Only that reply is parsed; a single number goes to the field that was asked for ("साढ़े छह" after "Tell me the Hb" gives Hb 6.5). One to three words containing "save" (in any of the 10 scripts) save the visit.
- **Her dictionary.** Table `corrections(worker_id, field, heard, fixed, count)`. On save, names (woman, husband, mother) that differ from what speech filled are stored. On extract, an exact case-insensitive match is replaced and listed under `learned`. No fuzzy matching: Sunita and Sunaina are different women.
- **No internet.** [static/rules.js](static/rules.js) is the parser and risk rules in JavaScript; its data (lexicons, field limits, WHO tables) comes from `GET /rules.json`, built from the same Python modules, so words and limits are never copied by hand. [tests/test_rules_js.py](tests/test_rules_js.py) runs every test sentence through both and requires identical rows and flags. With no signal, or when the server takes over 2.5 s, the phone fills the row, applies her dictionary (a copy from `GET /api/dictionary`, updated on each save) and computes the flags itself. Speech uses Chrome's on-device recogniser (`processLocally`) when its language pack was installed on an earlier mic tap; otherwise the recording waits in IndexedDB, or she types. The read-back prefers a voice that works offline (`localService`).
- **Fallback demo.** `?safe=1` forces browser speech, rules only and no audio, in case the venue network fails.

### 4.4b Phone callback (Round 3, optional `BOLNA_*`)

- **Start.** `POST /api/call` (logged-in worker, 10-digit number) asks Bolna to call her with `worker_name` and a short `call_id`. Limits: one call a minute per worker, set before the outbound request so parallel taps ring once, and `CALLS_PER_HOUR` in total.
- **Roles.** Bolna runs speech to text (Sarvam saaras:v4, Hindi, medical key terms), the language model (GPT-5.6, which only talks) and the voice. The server owns the row. The agent calls three tools on `/api/call/*`, each checked against `X-Api-Secret`: `listen` (her words), `find_visit` (an old entry by name) and `save_visit`.
- **listen.** Parses her words with the rule parser and `clean_fields`, applies her dictionary, and returns facts: what was noted or changed, any impossible value with its valid range, the next question, and a suggested sentence. It handles "nahi, X hai" corrections, a bare number for the field just asked (short replies only), a unit answer for the asked field ("15 सेंटीमीटर" for MUAC), greetings that are not names, and "पता नहीं" (skips optional fields only).
- **Save lock.** A save needs a complete row, a read-back, and then her own reply: a whole-word yes and no refusal ("मत", "नहीं", "roko"). Her yes may arrive through `listen` or `save_visit`; a lock and the empty-row check make a retried save a no-op. Edits update the row and write `visit_edits`.
- **Why the lock is on the server.** A realtime speech-to-speech model invented a visit in testing and saved it without her yes. Since then nothing the model says can save on its own.
- **State.** Call state lives in process memory for 30 minutes (one Render process); `shortcut:` noted in the code for several processes.

### 4.5 Other speech options considered

| Option | Why | Cost and capacity ([research/tech.md](research/tech.md) §2, §3, Recommendation) |
|---|---|---|
| **Vosk `small-hi-0.22`** in a second container | Keyless, self-hosted, audio stays in our infrastructure, works on any browser via `MediaRecorder` | 42 MB, Apache-2.0, WER about 21–25%. Estimated about 2.3 vCPU-s per 15 s clip. One 4-vCPU box serves 200 workers at normal load; up to 3 boxes at a burst where every worker records in the same minute |
| **Sarvam `saaras:v4`**, `codemix` mode | Best Hinglish evidence; English in Latin script plus digits | ₹0.49 per minute; about ₹14,700 per 30 days for 200 workers × 20 clips × 15 s |
| IndicConformer / IndicWhisper | Best open-model accuracy (WER about 10–14%) | Needs a GPU to serve 200 users |
| Chrome on-device `hi-IN` (`processLocally`) | Offline speech on desktop Chrome | Used when there is no signal and the pack is installed (4.4). Not available on Android Chrome; quality untested |

### 4.6 Languages

The app opens in English. A worker picks her language on the sign-in screen or from the header; the choice is saved on the phone.

| Layer | How it works | Files |
|---|---|---|
| Screen text | One JSON file per language with the same keys as `en.json`: buttons, field labels, flag titles and actions, example sentences. Missing keys fall back to English. A test fails if any language misses a key or drops a `{placeholder}`. | [static/i18n/](static/i18n/) |
| Speech | Web Speech API in the chosen locale (`en-IN`, `hi-IN`, `bn-IN`, `mr-IN`, `gu-IN`, `pa-IN`, `ta-IN`, `te-IN`, `kn-IN`, `ml-IN`). The record screen can pick a different speech language from the screen language. If the browser has no recogniser for a locale, the worker is told to type or switch. | [static/app.js](static/app.js) |
| Parsing | All lexicons are merged into one parser at start-up, so the parser needs no language flag and code-mixed speech ("எடை 58 kg, BP 120/80") works. Each lexicon lists number words, units, field keywords, symptom phrases, and negation, including negation glued onto a word in Dravidian languages (வீக்கமில்லை, "no swelling"). | [app/lexicon/](app/lexicon/) |
| Risk flags | The server returns flag codes. The app shows each flag's title and action in the worker's language. | [app/risk.py](app/risk.py) |
| Tests | Every example sentence in every language is a parser test with expected fields. | [tests/lang_cases/](tests/lang_cases/), [tests/test_languages.py](tests/test_languages.py) |

Limits: the word lists and translations were written by AI agents and checked only by these tests. Native speakers must review them before a pilot, and accuracy on real speech in each language is not yet measured.

---

## 5. Risk rules

All rules live in [app/risk.py](app/risk.py). Each flag has a stable code. The app shows its title and action in the worker's language from [static/i18n/](static/i18n/); the server also stores Hindi and English text for the CSV and supervisors. Thresholds and sources are in [research/domain.md §2 and §4](research/domain.md).

| Visit | Rule | Level |
|---|---|---|
| ANC | BP ≥140/90 → hypertension; plus urine albumin ≥2+ → pre-eclampsia; diastolic ≥110 plus albumin ≥3+ → severe pre-eclampsia | high |
| ANC | Hb <5 → hospitalise; <7 → severe anaemia (high-risk pregnancy) | high |
| ANC | Hb 7–9.9 → moderate anaemia; Hb 10–10.9 → mild anaemia | medium |
| ANC | Any danger sign (bleeding, swelling of face/hands, severe headache, blurred vision, fever, convulsions, reduced foetal movement) | high |
| ANC | Age <18 or >35 | medium |
| ANC | Month ≥4 with no Td dose recorded | low |
| Child | Weight-for-age below −3 SD / −2 SD (WHO tables, 0–60 months, by sex) | high / medium |
| Child | Bilateral oedema → SAM | high |
| Child | MUAC <11.5 cm → SAM; 11.5–12.4 cm → MAM (6–59 months; an extra flag, since MoWCD's 2023 protocol screens with weight-for-height) | high / medium |

---

## 6. Data model and offline sync

```sql
workers  (id PK, name, role 'asha'|'aww', village, pin_salt, pin_hash)
sessions (token_hash PK, worker_id FK, created_at)          -- 30-day expiry
visits   (id PK  -- client UUID, worker_id FK, visit_type, transcript,
          fields_json, flags_json, engine, recorded_at, synced_at)
INDEX visits_by_worker (worker_id, visit_type, recorded_at DESC)
```

- **Offline first.** The service worker caches the app shell (network-first, cache fallback). A visit that cannot be saved, because the phone is offline or the server returned 5xx, goes into the phone's queue. The header shows "N सिंक बाकी". The queue is flushed when the `online` event fires, when the app opens, and every 30 s while visits wait (a weak signal may never fire `online`). Each queued visit carries its worker ID, so a shared phone never sends one under another login. Queued visits show in the register with their flags, computed on the phone. The last copy of the register is kept on the phone for offline viewing and cleared on logout.
- **Idempotent sync.** The phone generates the visit's UUID. The server uses `INSERT OR IGNORE`, so a retry after a lost response never creates a duplicate. A UUID owned by another worker returns `409`, never their data.
- **`recorded_at` vs `synced_at`.** The register uses the time the worker spoke, not the time it synced.
- **Limits.** localStorage holds about 5 MiB, which is thousands of visits. The planned upgrade is an IndexedDB outbox with Background Sync ([research/tech.md §4](research/tech.md)).

---

## 7. Scaling to 150–200 concurrent workers

### 7.1 Load model

A real worker records perhaps 15–20 visits a day. For 200 workers that is about 4,000 visits a day. Even if they all fall in a 4-hour window, that is **0.3 visits per second**.

Each visit is 3 requests: extract, save, and a list refresh. **The server never touches audio.** Speech recognition runs in the browser, so per-visit server work is a few milliseconds of parsing and one SQLite insert.

### 7.2 Measured results

The test is [scripts/loadtest.py](scripts/loadtest.py), run with `--users 200`.

- **Phase 1:** 200 demo workers log in at the same moment.
- **Phase 2:** each worker loops extract → save → list. "think 3 s" means an average 3-second pause between visits, about **60 times** the realistic rate above. "think 0" is a no-pause stress test.

Setup: Apple M3, 8 cores. The client runs on the same machine, across 8 processes; one asyncio process could not generate this load itself. Server: 4 uvicorn workers.

| Run | Throughput | extract p50 / p95 / p99 | save p50 / p95 / p99 | Errors |
|---|---|---|---|---|
| Native, 200 users, think 3 s | 206 req/s | 2.6 / 5.6 / 9.0 ms | 2.2 / 5.9 / 9.4 ms | **0** |
| Docker (`docker compose up`), 200 users, think 3 s | 209 req/s | 3.9 / 8.2 / 23.5 ms | 4.0 / 9.2 / 23.5 ms | **0** |
| Native stress, 200 users, think 0 | 757 req/s | 198 / 823 / 1205 ms | 163 / 768 / 1192 ms | **0** |
| Docker stress, 200 users, think 0 | 837 req/s | 28 / 108 / 159 ms | 155 / 2879 / 5883 ms | 2 of 16,743 (1 save timed out on the SQLite write lock; 1 dropped connection) |
| Login burst: 200 logins in the same second | — | p95 0.9–1.5 s (PBKDF2 hashing is CPU-bound by design) | — | 0 |

**Reading the results:**

- At **60× realistic load**, 200 workers see single-digit-millisecond responses with no errors. That is far more headroom than 150–200 workers need.
- The **first bottleneck is the SQLite single writer**. It appears only in the no-pause stress test, at about 280 writes per second sustained, which is about 1,000× the realistic write rate. Even then, the phone's retry queue keeps those visits; 5xx responses are queued, not lost.
- The **login burst** is slow on purpose: PIN hashing is deliberately expensive. Sessions last 30 days, so real logins are rare.

### 7.3 What makes it scale

1. **No server-side speech.** This is the single biggest factor. A self-hosted speech engine would cost about 2.3 vCPU-seconds per clip (4.5). Sarvam (4.4) moves that cost to an API at ₹0.49 per minute.
2. **4 uvicorn worker processes.** Sync endpoints run in the threadpool; the LLM call is async and capped by a semaphore.
3. **SQLite in WAL mode.** Readers never block the writer. `busy_timeout` is 15 s. Indexed per-worker queries.
4. **Small, idempotent requests**, plus a client retry queue that also covers 5xx responses.
5. **Graceful LLM degradation.** When the model is busy or failing, the rules answer instantly.

### 7.4 Beyond one box (thousands of workers)

| Step | Trigger | Change |
|---|---|---|
| 1 | Sustained writes over about 100/s, or more than one server | Swap SQLite for Postgres. All SQL is in [app/db.py](app/db.py) plus three short queries in [app/main.py](app/main.py), so the switch is small |
| 2 | One box saturated | Run N API containers behind a load balancer. The app is stateless; sessions live in the DB |
| 3 | Self-hosted speech (DPDP, or offline) | A separate Vosk or IndicConformer service, scaled on its own per the capacity table in 4.5 |
| 4 | State rollout | A district-level deployment in an Indian region, plus state API integration for Poshan Tracker and RCH |

---

## 8. Security and privacy

- **Auth.** Worker ID + PIN. PINs are hashed with PBKDF2-SHA256 (100k rounds); only SHA-256 hashes of session tokens are stored; sessions expire after 30 days. Every visit query filters by the logged-in worker.
- **Server-side validation.** Every save is re-validated and its flags are recomputed. Out-of-range or unknown fields are dropped. Client flags are ignored.
- **No markup injection.** The UI builds DOM nodes; it never uses `innerHTML` with user or transcript text.
- **No audio stored**, on the phone or the server. Only the transcript and the fields are kept.
- **No surveillance features.** No GPS, no attendance tracking, no face recognition. These caused protests and court cases ([research/evidence.md §6](research/evidence.md)).
- **Known shortcuts, marked in the code:**
  - The demo accounts share PIN 1234 and one salt.
  - There is no PIN lockout or rate limit yet.
  - The browser speech service sends audio to Google, so use demo names only (4.1).
- **DPDP Act.** The main duties apply from 13 May 2027. Before a real pilot, the app needs:
  - a privacy notice and a consent flow;
  - a contracted speech processor (Sarvam, Bhashini, or self-hosted);
  - a breach process: notify affected people, and report to the Data Protection Board within 72 hours and to CERT-In within 6 hours;
  - hosting in India.

---

## 9. Repository layout and how to verify

```
app/            FastAPI app: main.py, parser.py, llm.py, speech.py, calls.py, risk.py, schemas.py, db.py, who_wfa.py, lexicon/
static/         Phone app: index.html, app.js, rules.js, styles.css, sw.js, i18n/
tests/          pytest: parser cases, risk rules, end-to-end API flow, 10 languages, garbled-speech fuzzing
scripts/        loadtest.py (200 concurrent users), eval_parser.py (accuracy on research utterances),
                bench_models.py (rules vs Claude models vs router on Hinglish notes)
research/       evidence.md (problem), domain.md (fields, thresholds, utterances), tech.md (speech, compliance)
Dockerfile, docker-compose.yml, render.yaml
docs/           README images
```

```bash
docker compose up --build                             # http://localhost:8000, no keys needed
pip install -r requirements-dev.txt && pytest -q      # 208 tests
python scripts/eval_parser.py                         # parser field accuracy
python scripts/bench_models.py                        # accuracy, latency, cost per model (needs a key for the models)
python scripts/loadtest.py --base http://localhost:8000 --users 200 --duration 60 --think 3
```

---

## 10. Deliberately not built (Round 2 scope)

- Sync into Poshan Tracker, Ni-kshay or RCH: no public API. The printable register and CSV stand in for it.
- Supervisor (ANM or LS) dashboard of flagged cases across workers.
- Self-hosted speech (Vosk), and the IndexedDB outbox for audio recorded offline.
- Reading values back aloud for confirmation (TTS). Today, confirmation is visual.
- Visit-to-visit rules, such as monthly weight gain and growth faltering. These need the previous visit, which is stored but not yet used.
- Odia, Assamese, Urdu (right-to-left layout) and dialects such as Bhojpuri and Awadhi. A new language is one UI file and one lexicon file (4.6).
