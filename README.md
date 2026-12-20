# SwasthyaVaani

**A voice-first register for India's ASHA and Anganwadi workers.**  
Speak a home visit once — or answer step by step in Guided Q&A or an in-app Voice Call — and the register row fills itself with instant risk flags.

## Features

- **Speak all at once:** Hold or tap the mic and describe the visit in English, Hindi, Hinglish, or 8 other Indian languages. The built-in rule parser fills the register immediately (and optional Claude Haiku checks it if `ANTHROPIC_API_KEY` is set).
- **Guided Q&A (`Ask me one by one` / `सवाल पूछकर भरें`):** Asks one question at a time aloud, listens automatically for your reply, fills & highlights the register row live, and saves when you confirm.
- **In-app Voice Call (`Voice call` / `वॉइस कॉल`):** Full-screen call experience with ringing tone, timer, live chat bubbles, captured detail chips, risk alerts, mute/speaker/skip controls, and text fallback — works with zero extra API keys.
- **Optional Real Phone Callback (Bolna):** When `BOLNA_API_KEY`, `BOLNA_AGENT_ID`, and `BOLNA_TOOL_SECRET` are set, workers can also receive a real outbound Hindi phone call via Bolna AI.
- **Risk flags & offline support:** Checks BP, Hb, pre-eclampsia, danger signs, WHO child weight-for-age, MUAC, and oedema. Offline rule copy (`static/rules.js`) and service worker keep the app working without signal.
- **10 languages:** English, हिन्दी, বাংলা, मराठी, ગુજરાતી, ਪੰਜਾਬੀ, தமிழ், తెలుగు, ಕನ್ನಡ, മലയാളം.

## Run locally

```bash
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\uvicorn app.main:app --reload
```

Open **http://localhost:8000** in Chrome. (For Docker: `docker compose up --build`.)

### Demo accounts

| Role | Worker IDs | PIN |
|---|---|---|
| ASHA (pregnancy check-ups) | `asha001` – `asha150` | `1234` |
| Anganwadi worker (child growth) | `aww001` – `aww050` | `1234` |

## Deploy on Render (Free Plan)

The repo includes [render.yaml](render.yaml) (Docker, 1 worker, health check on `/api/health`).

1. Go to [render.com](https://render.com) → **New → Blueprint**.
2. Connect this GitHub repository (`amannarang04/SwasthyaVaani`).
3. Click **Apply / Deploy**. Demo accounts are seeded automatically on startup.
4. Once deployed, copy your HTTPS URL (`https://<your-app>.onrender.com`).

> Note: Render's free plan resets its local disk on restart/deploy. Add a persistent disk for a real pilot.

## Optional Environment Variables

Copy `.env.example` to `.env` for local runs (`.env` is gitignored), or add them under **Render → Environment**:

| Variable | Effect |
|---|---|
| `ANTHROPIC_API_KEY` | Optional AI check on extracted fields via Claude Haiku |
| `SARVAM_API_KEY` | Optional server speech-to-text (`saaras:v4`) and voice read-back (`bulbul`) |
| `ELEVENLABS_API_KEY` | Optional backup speech-to-text |
| `BOLNA_API_KEY`, `BOLNA_AGENT_ID`, `BOLNA_TOOL_SECRET` | Enables real outbound phone calls via Bolna AI |
| `CALLS_PER_HOUR` | Global outbound call cap per hour (default: `30`) |
| `SEED_DEMO` | Seeds demo accounts on first start (default: `1`) |

### Setting up real Bolna phone calls (after deploying)

1. Verify your mobile number in the Bolna dashboard (required on the \$5 trial plan).
2. Run `scripts/bolna_agent.py` once with your deployed HTTPS URL:
   ```powershell
   $env:BOLNA_API_KEY="your_bolna_key"
   $env:BOLNA_TOOL_SECRET="any_long_random_secret"
   $env:PUBLIC_URL="https://<your-app>.onrender.com"
   .venv\Scripts\python.exe scripts/bolna_agent.py
   ```
3. Copy the printed `BOLNA_AGENT_ID` along with `BOLNA_API_KEY` and `BOLNA_TOOL_SECRET` into **Render → Environment** and redeploy.

## Project layout

```
app/                FastAPI backend (API routes, parser, risk rules, Bolna + in-app call logic, SQLite)
static/             PWA frontend (index.html, app.js, rules.js, styles.css, sw.js, i18n/)
scripts/            bolna_agent.py (creates/updates the Bolna voice agent) + hinglish_cases.json
tests/              pytest test suite
Dockerfile          Container build for Render / Docker Compose
render.yaml         Render Blueprint configuration
```

## Tests

```bash
.venv\Scripts\pip install -r requirements-dev.txt
.venv\Scripts\pytest -q
```
