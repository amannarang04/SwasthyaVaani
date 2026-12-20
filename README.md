<div align="center">

<img src="docs/hero.svg" width="100%" alt="BoloRegister: a health worker says the visit in English, Hindi or Tamil, and the register row fills itself with a High BP flag">

# BoloRegister (बोलो रजिस्टर)

**A voice-first register for India's ASHA and Anganwadi workers.**<br>
Say the home visit once, in your own language. The register row fills itself, and risks are flagged before she leaves the house.

**Live app:** [boloregister.onrender.com](https://boloregister.onrender.com) (free hosting: the first load can take about a minute)<br>
**Pitch deck (Round 3 finale, PDF):** [BoloRegister_pitch_deck.pdf](BoloRegister_pitch_deck.pdf)<br>
**Try it:** tap "Try it as an ASHA worker". No sign-up, no API key.

[![No API key needed](https://img.shields.io/badge/API%20key-not%20needed-0e7a4b)](#run-it-one-command-no-keys)
[![docker compose up](https://img.shields.io/badge/docker%20compose-up-a1125a?logo=docker&logoColor=white)](#run-it-one-command-no-keys)
[![10 languages](https://img.shields.io/badge/languages-10-a1125a)](#languages)
[![208 tests passing](https://img.shields.io/badge/tests-208%20passing-0e7a4b)](#develop-and-verify)
[![Python 3.12](https://img.shields.io/badge/python-3.12-172036?logo=python&logoColor=white)](requirements.txt)
[![FastAPI](https://img.shields.io/badge/FastAPI-SQLite-172036?logo=fastapi&logoColor=white)](app/main.py)

</div>

## See it work

<table>
  <tr>
    <th>English: speak, check, save</th>
    <th>हिन्दी: chosen on the first screen</th>
  </tr>
  <tr>
    <td><img src="docs/demo-en.gif" width="320" alt="Sign in, record a pregnancy visit by voice, see High BP, anaemia and danger-sign flags, save the visit"></td>
    <td><img src="docs/demo-hi.gif" width="320" alt="Pick Hindi, sign in, say the visit in Hindi, see the register row and risk flags in Hindi"></td>
  </tr>
</table>

In these recordings the speech is scripted, so you can follow the flow. In Chrome, you speak into the mic and see the same thing.

## Why this exists

India has **23.7 lakh** ASHA and Anganwadi workers. They spend hours every week copying the same visit into paper registers and phone apps:

- ASHAs spend **8–10+ hours a week** on reporting, in a role designed for 10–15 hours a week.
- Anganwadi workers keep **9 registers** and spend **51 minutes a day** on them.
- A note like *"BP 150/100, Hb 6.5, swelling on the face"* has three referral triggers. On paper, nobody checks them until a supervisor reads the register, sometimes weeks later.

BoloRegister turns one spoken sentence into a checked, risk-flagged register row. Sources and the full problem: [problem_statement.md](problem_statement.md).

## Run it (one command, no keys)

```bash
git clone https://github.com/KartikGupta2007/BoloRegister.git
cd BoloRegister
docker compose up --build
```

Open **http://localhost:8000** in **Chrome**, and sign in with a demo account:

| Role | Worker IDs | PIN |
|---|---|---|
| ASHA (pregnancy check-ups) | `asha001` to `asha150` | `1234` |
| Anganwadi worker (child growth checks) | `aww001` to `aww050` | `1234` |

If port 8000 is in use, run `PORT=8001 docker compose up --build` and open http://localhost:8001.

**Try it**

1. Pick a language on the first screen. You can change it later from the header.
2. Tap **Record a visit**.
3. Hold the mic while you talk, or tap it once to talk hands-free and tap again to stop. You can also tap an example sentence.
4. Check the filled register row and the risk flags. Fix any value, then tap **Save visit**.
5. Tap **Open register** to see the register, print it, or download it as CSV.

The mic needs `https://` or `localhost`. On a phone, use the deployed link or an HTTPS tunnel; a plain `http://<laptop-ip>:8000` gets no mic access. In Chrome, speech is turned into text by Google's speech service, so use demo names only.

## How it works

```mermaid
flowchart LR
    A["Worker speaks<br/>10 languages"] --> S["Speech to text<br/>Sarvam, ElevenLabs,<br/>or the browser"]
    S --> B["Transcript<br/>she can edit"]
    B --> D["Rule parser<br/>fills the row at once"]
    D --> F["Register row<br/>+ risk flags"]
    B -.->|"optional key"| E["Claude Haiku<br/>checks the row"]
    E -.-> F
    F --> R["App reads it back<br/>and asks for what is missing"]
    R -->|"she answers by voice"| F
    F --> G["She checks, saves<br/>works offline"]
    G --> H[("Register<br/>print, CSV")]
```

- **Phone app:** one HTML page, plain JavaScript, a service worker for offline use. No build step.
- **Server:** FastAPI and SQLite in one Docker container. PINs hashed with PBKDF2, and each worker sees only their own visits.
- **Speech:** with `SARVAM_API_KEY` set, the phone records the visit and the server writes it down with Sarvam saaras:v4 in code-mix mode, so English words like BP and Hb stay in Latin letters. ElevenLabs Scribe takes over if Sarvam fails. Without a key, the browser's own speech recognition is used.
- **Extraction:** the keyless rule parser fills the row at once. With `ANTHROPIC_API_KEY` set, Claude Haiku 5.5 then checks the row through a tool call, in the background, with a 6-second limit. Values it changes flash once. It never overwrites a field she edited. The rule parser's row stands on any error.
- **Read-back:** the app says the name and any serious risk sign, then asks for the first missing key value ("Tell me the haemoglobin"). She taps **Answer** and says "saade chhe": a bare number goes to the field the app asked for. "Save" saves the visit. Voice comes from Sarvam Bulbul, or the phone's own voice, or text only.
- **Learns her names:** when she corrects a name that speech got wrong, the server remembers it for her. The next time speech hears the same name, it fills her spelling and shows "From your earlier correction". Exact matches only, so Sunita never becomes Sunaina. Her names are also sent to Sarvam as key terms.
- **Checks:** the server validates every value again and works out the risk flags. Flags are prompts for the worker, not diagnoses.

Design, data model and scaling: [architecture.md](architecture.md).

## Works with keyboard dictation

Speak into the visit's text box with any dictation keyboard (Gboard voice typing on Android, iPhone dictation, or [Wispr Flow](https://wisprflow.ai) on a laptop) and the row fills by itself: when a whole sentence lands at once, the app parses it after 0.7 s without a tap. Our own mic, offline speech and the phone call work without any of them.

## A mic that keeps going when speech does not

Health workers talk while they measure, pause, correct themselves, and lose network. The mic is built for that, in the spirit of Wispr Flow:

| What happens | What the app does |
|---|---|
| She pauses, or Chrome ends the session after a silence | Keeps listening. Words said just before the cut are kept. |
| The network drops | Says "Weak connection", retries 3 times, and keeps every word. If it never comes back, she can continue or type. |
| "um", "अं", stutters like "58 58", Android repeating a phrase | Removed before the parser sees them. |
| She says something wrong | "Scratch that" or "मिटा दो" removes the last part. The **Undo last part** button works in every language. |
| She corrects herself out loud | "weight 52 no 54" gives 54. "Sunita, sorry, Sunaina" gives Sunaina. "BP 120 by 80, no wait, 130 by 90" gives 130/90. |
| A sentence nothing can make sense of | The form opens empty for her to fill. The server never fails on garbled speech; a fuzz test sends it 1,500 random sentences per register. |
| No sound for 30 seconds in hands-free mode | Stops listening and says why. |
| Mic blocked or busy | Says exactly that. Typing always works. |
| No internet at all | The parser and risk rules also run on the phone ([static/rules.js](static/rules.js), checked against the server's by [tests/test_rules_js.py](tests/test_rules_js.py)). The row fills, danger signs show, the phone's own voice reads it back, and her name corrections apply. Speech uses Chrome's on-device recogniser where its language pack is installed (desktop Chrome, Hindi and English); otherwise the recording waits on the phone, or she types. Saved visits wait on the phone, still appear in her register, and are sent when the signal returns. |
| No signal while recording (server speech) | The recording is kept on the phone. When the signal returns, it is written down and waits on the home screen for her to check. Nothing is saved without her. |
| The speech service fails | Sarvam, then ElevenLabs, then the browser's recogniser for 2 minutes, then typing. The recording is kept. |
| She says nothing | "Did not hear you". An empty recording is never sent. |
| Recording runs past 28 seconds | Stops, keeps what she said, and she can add more. |

## Fill a visit on a phone call

For a keypad phone, or no data pack: she taps **Fill by phone call**, and a Hindi voice agent ([Bolna](https://bolna.ai)) rings her back. It asks "new entry or change an old one?", takes the visit in conversation, accepts corrections at any point ("BP 150 nahi 100 hai"), reads the whole row back and saves only after her own yes.

The voice model only talks. Every value goes through our server ([app/calls.py](app/calls.py)): the same rule parser, range checks ("weight 48 kg for a child? It must be 1 to 30 kg"), and her name dictionary. The server refuses to save without a full read-back followed by her yes, and refusals such as "सेव मत करो" never count as yes. We added that lock after a speech-to-speech model invented a whole visit in testing; the live agent is speech to text (Sarvam saaras:v4), GPT-5.6 and an ElevenLabs voice. First word in about 0.5 to 1 s; about ₹8 a minute on the trial plan.

Names match by sound in any script (Pooja, Puja and पूजा are one name). When several entries share a name, the agent reads out what tells them apart (date, month, husband's or mother's name, both of which are now required) and she picks one by voice. She can also ask "आज किसकी विज़िट है?" to hear who is due.

## Due today, and the ANM's view

The home screen lists who is due for a visit, overdue first, from each woman's or child's newest visit; it works offline. An ANM ("Try as ANM supervisor") sees the high-risk women and children of her whole village, with which worker saw them, and how many visits are overdue. Workers cannot see each other's records.

To turn it on, set the `BOLNA_*` settings below and run `PUBLIC_URL=https://<your-app> .venv/bin/python scripts/bolna_agent.py` once. The trial plan calls only phone numbers verified in the Bolna dashboard.

## Risk flags

<details>
<summary><b>Pregnancy check-up (ASHA)</b></summary>

| Flag | Rule | What the app tells her |
|---|---|---|
| Severe pre-eclampsia | Lower BP 110 or more with urine albumin 3+ | Send to the FRU now |
| Pre-eclampsia | BP 140/90 or more with urine albumin 2+ | Refer to the PHC today |
| High BP | BP 140/90 or more | Measure again and refer to the PHC medical officer |
| Anaemia | Hb below 5, below 7, 7 to 9.9, 10 to 10.9 | From hospital admission now, to 2 IFA tablets a day |
| Danger signs | Bleeding, swelling of face or hands, severe headache, blurred vision, fever, fits, baby moving less | Send her to hospital now |
| Age risk | Under 18 or over 35 | Mark as a high-risk pregnancy |
| Td vaccine | Month 4 or later with no dose recorded | Check her MCP card |

</details>

<details>
<summary><b>Child growth check (Anganwadi)</b></summary>

| Flag | Rule | What the app tells her |
|---|---|---|
| Underweight | Weight-for-age below −2 SD or −3 SD (WHO tables, by sex, 0–60 months) | Extra nutrition, or a PHC check within 3 to 5 days |
| Severe malnutrition (SAM) | Swelling in both feet, or MUAC below 11.5 cm | Refer to the NRC |
| Moderate malnutrition (MAM) | MUAC 11.5 to 12.5 cm | Extra nutrition and follow-up visits |

</details>

Thresholds and their sources: [architecture.md §5](architecture.md#5-risk-rules) and [research/domain.md](research/domain.md).

## Languages

The app opens in English. The worker can switch the screens and the speech to:

English, हिन्दी, বাংলা, मराठी, ગુજરાતી, ਪੰਜਾਬੀ, தமிழ், తెలుగు, ಕನ್ನಡ, മലയാളം

- **Screens:** [static/i18n/](static/i18n/), one JSON file per language. English fills any missing text.
- **Speech:** Chrome's recogniser in that language (`hi-IN`, `ta-IN`, …). The record screen can use a different speech language from the screen language.
- **Understanding:** the keyless parser reads Hindi, Hinglish and English built in, and every other language through the word lists in [app/lexicon/](app/lexicon/). Workers can mix in English words (BP, weight, kg) in any language.
- **Tests:** every example sentence shown in the app is a test case in [tests/lang_cases/](tests/lang_cases/).

**Add a language:** add `static/i18n/<code>.json` (same keys as `en.json`), `app/lexicon/<code>.json` (format in [app/lexicon/README.md](app/lexicon/README.md)), `tests/lang_cases/<code>.json`, and one line in `LANGS` in [static/app.js](static/app.js).

## Deploy for free

The repo includes a [render.yaml](render.yaml) for Render's free plan: Docker, 1 worker process, health check on `/api/health`.

1. On [render.com](https://render.com), choose **New → Blueprint** and pick this repo.
2. On [UptimeRobot](https://uptimerobot.com), add an **HTTP(s)** monitor for `https://<your-app>.onrender.com/api/health`, every 5 minutes. This stops the free service from going to sleep. The route answers `GET` and `HEAD`, and returns 503 if the database is down.

The free plan's disk is wiped on every restart or deploy. The demo accounts come back on their own, but saved visits are lost. For a real pilot, add a persistent disk.

## Settings

All optional. The app starts with no `.env` file. To change a setting, copy `.env.example` to `.env`.

| Variable | Default | Effect |
|---|---|---|
| `ANTHROPIC_API_KEY` | empty | Claude Haiku 5.5 checks each row the rule parser filled. Empty means the keyless rule parser only. |
| `LLM_ESCALATE` | empty | `1` sends unsure rows on to Claude Opus 5.5 (see the benchmark below; off by default because it changed no answer) |
| `SARVAM_API_KEY` | empty | Server speech to text (saaras:v4) and voice read-back (bulbul). Empty means the browser's speech recognition. |
| `ELEVENLABS_API_KEY` | empty | Backup speech to text (Scribe v2) when Sarvam fails |
| `BOLNA_API_KEY`, `BOLNA_AGENT_ID`, `BOLNA_TOOL_SECRET` | empty | All three turn on the phone callback. The agent id comes from `scripts/bolna_agent.py`. |
| `CALLS_PER_HOUR` | `30` | Calls placed per hour across all workers, on top of one call a minute per worker |
| `PORT` | `8000` | Host port for `docker compose` |
| `WORKERS` | `4` | uvicorn worker processes (`render.yaml` sets 1) |
| `SEED_DEMO` | `1` | Creates the 200 demo workers on first start |

## Model routing and benchmark

With `ANTHROPIC_API_KEY` set, extraction runs as a tool call: `fill_register_row`, with a strict JSON schema built from the register's fields. The rule parser runs first, because it is free. Claude Haiku 5.5 then fills the row. With `LLM_ESCALATE=1`, Claude Opus 5.5 fills it again only when Haiku:

- disagrees with the rule parser on a field the parser found;
- marks part of the note as unclear;
- gives a value outside the field's range;
- makes no tool call.

[`scripts/bench_models.py`](scripts/bench_models.py) scores every engine on 32 labelled Hinglish visit notes ([`scripts/hinglish_cases.json`](scripts/hinglish_cases.json)). 11 notes are clear. 21 are hard: Hindi number words in Latin letters ("ek sau chalis by nabbe"), corrections ("52 nahi 54"), misheard words ("bee pee 140 bye 90"), relative dates and negations. Results from 7 Dec 2026, 170 expected fields:

| Engine | Field accuracy | Rows fully right | Invented fields | Median latency | p90 latency | Cost per 1,000 visits |
|---|---|---|---|---|---|---|
| Rule parser (no key) | 90.0% | 22/32 | 1 | 2 ms | 2 ms | $0.00 |
| Haiku 5.5 | 100.0% | 32/32 | 0 | 3.03 s | 7.31 s | $0.47 |
| Sonnet 5.5 | 100.0% | 32/32 | 0 | 3.00 s | 3.62 s | $8.34 |
| Opus 5.5 | 100.0% | 32/32 | 0 | 3.86 s | 4.86 s | $16.95 |
| Router: Haiku 5.5, Sonnet 5.5 when unsure | 100.0% | 32/32 | 0 | 4.68 s | 7.31 s | $2.91 |
| Router: Haiku 5.5, Opus 5.5 when unsure | 100.0% | 32/32 | 0 | 4.70 s | 8.19 s | $5.61 |

**What it shows.** On these notes, Haiku alone is as accurate as Opus at about 1/36 of the cost. The router sent 9 of 32 notes to the bigger model (1 of 11 clear, 8 of 21 hard) and changed no answer, because Haiku was already right. Each of those escalations came from a rule-parser mistake (the parser gets 10 of these notes wrong) or from Haiku marking something unclear. Routing pays only on notes the small model gets wrong, so the next test set needs real speech-recognition output, longer visits and mixed scripts.

Limits: the notes were typed for this benchmark, not recorded in the field. Latency comes from one run with 4 calls at a time. The router rows reuse the single-model calls, so the whole run cost $0.82.

## Develop and verify

```bash
python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/uvicorn app.main:app --reload                        # http://localhost:8000
.venv/bin/pytest -q                                            # 208 tests: parser, risk rules, API, routing, speech, phone call tools, 10 languages, garbled speech, Python vs JS parser on 3,851 cases (needs node)
TEST_LANGS=ta,te .venv/bin/pytest -q tests/test_languages.py   # one or more languages only
.venv/bin/python scripts/eval_parser.py -v                     # parser accuracy on 25 research visit notes
.venv/bin/python scripts/bench_models.py -v                    # rules vs Haiku, Sonnet, Opus and the router on 32 Hinglish notes
.venv/bin/python scripts/loadtest.py --base http://localhost:8000 --users 200 --duration 60 --think 3
```

| Measure | Result |
|---|---|
| Parser field accuracy | **98.2%** (112 of 114 fields) on 25 Hindi and Hinglish visit notes. Optimistic: the parser was tuned on the patterns they exposed. |
| 32 Hinglish notes ([benchmark](#model-routing-and-benchmark)) | Rule parser **90.0%** (153 of 170 fields); Haiku, Sonnet and Opus 5.5 **100.0%** |
| 200 workers at once, 60× a realistic visit rate | **0 errors**, extract p95 under 10 ms |
| Garbled speech | 1,500 random sentences per register, no crash |

## Project layout

```
app/                FastAPI server
  main.py           API routes, auth, health check
  parser.py         keyless rule parser
  lexicon/          word lists for 9 Indian languages
  llm.py            optional Claude extractor with model routing
  speech.py         optional server speech: Sarvam, ElevenLabs, voice read-back
  calls.py          optional phone callback: places the call, runs the voice agent's tools, saves on her yes
  risk.py           risk rules; who_wfa.py has the WHO weight-for-age tables
  db.py             SQLite, PIN hashing, demo workers, per-worker name corrections
static/             phone app: index.html, app.js, rules.js (offline copy of the parser), styles.css, sw.js, i18n/
tests/              pytest, including tests/lang_cases/ for every language
scripts/            loadtest.py, eval_parser.py, bench_models.py, bolna_agent.py (creates the voice agent)
research/           evidence, domain rules, speech technology, worker pain, market notes
finale/             Pitch decks: full (20 slides) and Round 2 (11 slides)
docs/               README images
```

## Status

This is a Round 2 prototype for Build for Bharat with one core flow: speak a visit, check it, save it, and print the register. It is not connected to Poshan Tracker, RCH or Ni-kshay, and it has not been tested with real workers. AI wrote the translations and language word lists; they need review by native speakers.
