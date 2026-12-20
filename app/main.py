import csv
import io
import json
import logging
import os
import time
import uuid
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from typing import Literal

import httpx
from fastapi import Depends, FastAPI, Form, Header, HTTPException, Query, UploadFile
from fastapi.responses import Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

from . import due, calls, db, llm, parser, speech
from .risk import clean_fields, missing_required, risk_flags
from .schemas import DANGER_SIGNS_ANC, VISIT_TYPES, numeric_field, public_schemas, rules_data

VisitType = Literal["anc", "child"]
log = logging.getLogger("boloregister")
STATIC_DIR = os.path.join(os.path.dirname(__file__), "..", "static")


@asynccontextmanager
async def lifespan(_app):
    db.init(seed_demo=os.getenv("SEED_DEMO", "1") == "1")
    yield


app = FastAPI(title="BoloRegister", lifespan=lifespan)


def current_worker(authorization: str = Header(default="")) -> dict:
    token = authorization.removeprefix("Bearer ").strip()
    worker = db.worker_for_token(token) if token else None
    if worker is None:
        raise HTTPException(401, "Please log in again")
    return worker


class LoginIn(BaseModel):
    worker_id: str = Field(max_length=20)
    pin: str = Field(min_length=4, max_length=8)


class ExtractIn(BaseModel):
    visit_type: VisitType
    transcript: str = Field(min_length=1, max_length=2000)
    fast: bool = False  # rules only: the phone shows these at once, then asks again without fast for the LLM check
    expect: str | None = Field(default=None, max_length=40)  # field the app just asked for: a bare number goes here


class CheckIn(BaseModel):
    visit_type: VisitType
    fields: dict


class VisitIn(BaseModel):
    id: str = Field(min_length=8, max_length=64)
    visit_type: VisitType
    transcript: str = Field(default="", max_length=2000)
    fields: dict
    engine: Literal["rules", "llm", "manual"] = "manual"
    recorded_at: str = Field(max_length=40)
    heard: dict = {}  # fields as speech first filled them; her corrections teach the per-worker dictionary


class DemoIn(BaseModel):
    role: Literal["asha", "aww", "anm"]


class SayIn(BaseModel):
    text: str = Field(min_length=1, max_length=400)
    lang: str = Field(pattern=r"^[a-z]{2}-IN$")


def _review(visit_type: str, raw: dict) -> dict:
    fields, problems = clean_fields(visit_type, raw)
    return {"fields": fields, "problems": problems, "missing": missing_required(visit_type, fields),
            "flags": risk_flags(visit_type, fields)}


@app.api_route("/api/health", methods=["GET", "HEAD"])  # UptimeRobot's free plan sends HEAD
def health():
    try:
        with db.connect() as con:
            con.execute("SELECT 1 FROM workers LIMIT 1")
    except Exception:
        log.exception("health check: database unavailable")
        raise HTTPException(503, "Database unavailable")
    return {"ok": True, "llm": llm.enabled(), "stt": speech.stt_enabled(), "tts": speech.tts_enabled(), "call": calls.enabled()}


@app.post("/api/login")
def login(body: LoginIn):
    # shortcut: no lockout after failed PINs; add per-worker rate limiting before a real pilot
    result = db.login(body.worker_id, body.pin)
    if result is None:
        raise HTTPException(401, "Wrong worker ID or PIN")
    token, worker = result
    return {"token": token, "worker": worker}


# A few past visits so a tester's home screen and register are not empty. Hindi names, as the demo workers have.
DEMO_VISITS = {
    "anc": [({"name": "रीना", "husband_name": "मनोज", "months_pregnant": 8, "bp_systolic": 146, "bp_diastolic": 94,
              "hb_g_dl": 9.1, "weight_kg": 54, "td_dose": "Td2", "next_visit": 0}, 2),
            ({"name": "पूजा", "husband_name": "सुरेश", "next_visit": 10, "months_pregnant": 5, "bp_systolic": 118, "bp_diastolic": 76, "hb_g_dl": 11.4,
              "weight_kg": 49, "td_dose": "Td1"}, 5),
            ({"name": "कमला", "husband_name": "राजू", "age_years": 17, "months_pregnant": 6, "bp_systolic": 110, "bp_diastolic": 70,
              "hb_g_dl": 7.6, "next_visit": -2}, 9)],
    "child": [({"name": "आरव", "mother_name": "सीमा", "sex": "M", "age_months": 18, "weight_kg": 8.1,
                "muac_cm": 11.2, "next_visit": 0}, 1),
              ({"name": "परी", "mother_name": "गीता", "sex": "F", "age_months": 30, "weight_kg": 12.2,
                "muac_cm": 14.1, "thr_given": True}, 4),
              ({"name": "कबीर", "mother_name": "रेखा", "sex": "M", "age_months": 9, "weight_kg": 6.9,
                "muac_cm": 12.1, "next_visit": -3}, 8)],
}
PARENT = ("husband_name", "mother_name")


@app.post("/api/demo-login")
def demo_login(body: DemoIn):
    if os.getenv("SEED_DEMO", "1") != "1":
        raise HTTPException(404, "Demo accounts are off")
    result = db.demo_login(body.role)
    if result is None:
        raise HTTPException(404, "No demo worker")
    token, worker = result
    with db.connect() as con:
        if body.role == "anm":  # her area needs a few workers with visits, or the supervisor screen is empty
            team = con.execute("SELECT id, role FROM workers WHERE village = ? AND role IN ('asha', 'aww') "
                               "ORDER BY id LIMIT 3", (worker["village"],)).fetchall()
        else:
            team = [{"id": worker["id"], "role": body.role}]
        for w in team:
            _seed_visits(con, w["id"], "child" if w["role"] == "aww" else "anc")
    return {"token": token, "worker": worker}


def _seed_visits(con, worker_id: str, vt: str) -> None:
    if con.execute("SELECT 1 FROM visits WHERE worker_id = ? LIMIT 1", (worker_id,)).fetchone() is not None:
        return
    now = datetime.now()
    rows = []
    for f, d in DEMO_VISITS[vt]:
        f = {**f, "next_visit": (now.date() + timedelta(days=f["next_visit"])).isoformat()} if "next_visit" in f else f
        rows.append((str(uuid.uuid4()), worker_id, vt, "", json.dumps(f, ensure_ascii=False),
                     json.dumps(_review(vt, f)["flags"], ensure_ascii=False), "rules",
                     (now - timedelta(days=d, hours=2)).isoformat(timespec="seconds")))
    con.executemany("INSERT OR IGNORE INTO visits (id, worker_id, visit_type, transcript, fields_json, flags_json, engine,"
                    " recorded_at) VALUES (?,?,?,?,?,?,?,?)", rows)


@app.get("/api/supervisor")
def supervisor(worker: dict = Depends(current_worker)):
    """For an ANM: the high-risk women and children of her village (newest visit of each), and who is overdue."""
    if worker["role"] != "anm":
        raise HTTPException(403, "Supervisors only")
    with db.connect() as con:
        rows = con.execute(
            "SELECT v.visit_type, v.fields_json, v.flags_json, v.recorded_at, w.name AS worker FROM visits v "
            "JOIN workers w ON w.id = v.worker_id WHERE w.village = ? AND w.role IN ('asha', 'aww') "
            "ORDER BY v.recorded_at DESC LIMIT 3000", (worker["village"],)).fetchall()
    seen, risk = set(), []
    for r in rows:  # newest first: the first visit of each person is her current state
        f = json.loads(r["fields_json"])
        k = (r["visit_type"], *due.person(f))
        if not f.get("name") or k in seen:
            continue
        seen.add(k)
        flags = json.loads(r["flags_json"])
        if any(x.get("level") == "high" for x in flags):
            risk.append({"visit_type": r["visit_type"], "fields": f, "flags": flags, "recorded_at": r["recorded_at"],
                         "worker": r["worker"]})
    late = due.due([(r["visit_type"], r["fields_json"], r["recorded_at"]) for r in rows])
    return {"village": worker["village"], "high_risk": risk[:100], "overdue": len([d for d in late if d["days_late"] > 0])}


@app.get("/api/me")
def me(worker: dict = Depends(current_worker)):
    return worker


@app.get("/api/schemas")
def schemas():
    return public_schemas()


@app.post("/api/extract")
async def extract(body: ExtractIn, worker: dict = Depends(current_worker)):
    try:  # the rules run first: they are free, and the LLM router checks its answer against them
        parsed = parser.extract(body.visit_type, body.transcript)
    except Exception:  # a sentence the parser can't handle must not block the visit: she fills the form by hand
        log.exception("parser failed")
        parsed = {"fields": {}, "unplaced": []}
    rules, _ = clean_fields(body.visit_type, parsed["fields"])
    if body.expect and body.expect not in rules and numeric_field(body.visit_type, body.expect):
        n = parser.bare_number(body.transcript)
        if n is not None:  # "साढ़े छह" right after the app asked for Hb: the answer is Hb
            rules = {**rules, body.expect: n}
    if body.expect in PARENT and body.expect not in rules and "name" in rules:  # "रमेश" right after "husband's name?"
        rules = {**{k: v for k, v in rules.items() if k != "name"}, body.expect: rules["name"]}
    got = None if body.fast else await llm.extract(body.visit_type, body.transcript, rules)
    raw, engine, model, unplaced = (got["fields"], "llm", got["model"], []) if got else (rules, "rules", None, parsed["unplaced"])
    raw, learned = db.apply_learned(worker["id"], raw)
    return {**_review(body.visit_type, raw), "engine": engine, "model": model, "unplaced": unplaced, "learned": learned}


_stt_calls: dict[str, deque] = defaultdict(deque)
STT_PER_MINUTE = 20
MAX_AUDIO_BYTES = 3_000_000  # ~30 s of compressed speech is well under 1 MB


@app.post("/api/stt")
async def stt(audio: UploadFile, lang: str = Form("auto"), worker: dict = Depends(current_worker)):
    if not speech.stt_enabled():
        raise HTTPException(503, "Server speech recognition is not configured")
    if lang != "auto" and not (len(lang) == 5 and lang.endswith("-IN") and lang[:2].isalpha()):
        raise HTTPException(422, "Unknown language")
    # shortcut: per-process rate limit; use a shared store with several server processes
    calls, now = _stt_calls[worker["id"]], time.monotonic()
    while calls and now - calls[0] > 60:
        calls.popleft()
    if len(calls) >= STT_PER_MINUTE:
        raise HTTPException(429, "Too many recordings in a minute")
    calls.append(now)
    data = await audio.read(MAX_AUDIO_BYTES + 1)
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(413, "Recording too long")
    if len(data) < 800:
        raise HTTPException(422, "Recording too short")
    t0 = time.perf_counter()
    try:
        heard = await speech.transcribe(data, audio.content_type or "", lang,
                                        speech.KEYTERMS + db.known_names(worker["id"]))
    except speech.SpeechError as e:
        log.warning("speech recognition failed: %s", e)
        raise HTTPException(502, "Speech service unavailable")
    return {**heard, "ms": round((time.perf_counter() - t0) * 1000)}


@app.post("/api/tts")
async def tts(body: SayIn, worker: dict = Depends(current_worker)):
    if not speech.tts_enabled() or body.lang not in speech.TTS_LANGS:
        raise HTTPException(503, "Voice reply is not available")
    try:
        audio = await speech.speak(body.text, body.lang)
    except (httpx.HTTPError, KeyError, ValueError, IndexError, TypeError) as e:
        log.warning("text to speech failed: %s", type(e).__name__)
        raise HTTPException(502, "Voice reply unavailable")
    return Response(audio, media_type="audio/mpeg")


@app.post("/api/check")
def check(body: CheckIn, worker: dict = Depends(current_worker)):
    return _review(body.visit_type, body.fields)


@app.post("/api/visits")
def save_visit(body: VisitIn, worker: dict = Depends(current_worker)):
    review = _review(body.visit_type, body.fields)  # never trust client-side values or flags
    with db.connect() as con:
        new = con.execute(
            "INSERT OR IGNORE INTO visits (id, worker_id, visit_type, transcript, fields_json, flags_json, engine,"
            " recorded_at) VALUES (?,?,?,?,?,?,?,?)",
            (body.id, worker["id"], body.visit_type, body.transcript, json.dumps(review["fields"], ensure_ascii=False),
             json.dumps(review["flags"], ensure_ascii=False), body.engine, body.recorded_at))
        row = con.execute("SELECT * FROM visits WHERE id = ? AND worker_id = ?", (body.id, worker["id"])).fetchone()
    if row is None:  # id taken by another worker's record
        raise HTTPException(409, "Duplicate record id")
    if body.heard and new.rowcount == 1:  # a sync retried after a lost reply must not teach the same correction twice
        db.learn(worker["id"], body.heard, review["fields"])
    return _row(row)


def _row(r) -> dict:
    return {"id": r["id"], "visit_type": r["visit_type"], "transcript": r["transcript"],
            "fields": json.loads(r["fields_json"]), "flags": json.loads(r["flags_json"]), "engine": r["engine"],
            "recorded_at": r["recorded_at"], "synced_at": r["synced_at"]}


def _visits(worker_id: str, visit_type: str | None, limit: int) -> list[dict]:
    sql, args = "SELECT * FROM visits WHERE worker_id = ?", [worker_id]
    if visit_type:
        sql, args = sql + " AND visit_type = ?", args + [visit_type]
    with db.connect() as con:
        rows = con.execute(sql + " ORDER BY recorded_at DESC LIMIT ?", args + [limit]).fetchall()
    return [_row(r) for r in rows]


@app.get("/api/visits")
def list_visits(visit_type: VisitType | None = None, limit: int = Query(100, le=1000),
                worker: dict = Depends(current_worker)):
    return _visits(worker["id"], visit_type, limit)


@app.get("/api/visits.csv")
def export_csv(visit_type: VisitType, worker: dict = Depends(current_worker)):
    spec = VISIT_TYPES[visit_type]["fields"]
    buf = io.StringIO()
    buf.write("﻿")  # BOM so Excel shows Devanagari correctly
    w = csv.writer(buf)
    w.writerow(["तारीख / Date"] + [f"{f['hi']} / {f['en']}" for f in spec] + ["जोखिम / Risk flags"])
    for v in reversed(_visits(worker["id"], visit_type, 1000)):
        cells = []
        for f in spec:
            val = v["fields"].get(f["key"], "")
            if f["key"] == "danger_signs":
                val = ", ".join(DANGER_SIGNS_ANC[k]["en"] for k in val)
            elif isinstance(val, bool):
                val = "Yes" if val else ""
            cells.append(val)
        w.writerow([v["recorded_at"][:10]] + cells + ["; ".join(fl["en"] for fl in v["flags"])])
    name = f"register-{visit_type}-{worker['id']}.csv"
    return StreamingResponse(iter([buf.getvalue()]), media_type="text/csv; charset=utf-8",
                             headers={"Content-Disposition": f'attachment; filename="{name}"'})


class CallIn(BaseModel):
    phone: str = Field(max_length=20)


class LocalCallStartIn(BaseModel):
    visit_type: VisitType
    lang: str = Field(default="en", max_length=10)
    fields: dict = {}


class LocalCallReplyIn(BaseModel):
    call_id: str = Field(max_length=32)
    said: str = Field(default="", max_length=1000)
    skip: bool = False
    fields: dict | None = None


class LocalCallEndIn(BaseModel):
    call_id: str = Field(max_length=32)


@app.post("/api/call")  # "Call me": the voice agent rings her and fills the visit by talking (app/calls.py)
async def call_me(body: CallIn, worker: dict = Depends(current_worker)):
    if not calls.enabled():
        raise HTTPException(503, "Phone calls are not set up")
    return await calls.start_call(worker, body.phone)


@app.post("/api/local-call/start")
def local_call_start(body: LocalCallStartIn, worker: dict = Depends(current_worker)):
    return calls.start_local_call(worker, body.visit_type, body.lang, body.fields)


@app.post("/api/local-call/reply")
async def local_call_reply(body: LocalCallReplyIn, worker: dict = Depends(current_worker)):
    c = calls._get_local_call(body.call_id, worker)
    text = body.said.strip()
    llm_fields = None
    # When the deterministic rule parser doesn't extract anything useful, let the optional LLM parse it
    # (confirmation yes/no, skips, and bare numbers are handled deterministically inside apply_local_reply).
    if (
        llm.enabled()
        and text
        and not body.skip
        and not c.get("confirming")
        and not calls.SKIP_LOCAL.search(text)
    ):
        try:
            rule_raw = parser.extract(c["vt"], text)["fields"]
        except Exception:
            rule_raw = {}
        cleaned_rule, _ = clean_fields(c["vt"], rule_raw)
        asked = c.get("ask")
        # If the user said a bare number or short name for the asked field, skip the LLM call to keep replies instant.
        bare = asked and numeric_field(c["vt"], asked) and parser.bare_number(text) is not None
        short_name = asked in ("name", "husband_name", "mother_name") and len(text.split()) <= 3 and not any(ch.isdigit() for ch in text)
        if not cleaned_rule and not bare and not short_name and len(text.split()) >= 2:
            got = await llm.extract(c["vt"], text, cleaned_rule)
            if got:
                llm_fields = got.get("fields")
    return calls.apply_local_reply(
        body.call_id,
        worker,
        body.said,
        skip=body.skip,
        fields_override=body.fields,
        llm_fields=llm_fields,
    )


@app.post("/api/local-call/end")
def local_call_end(body: LocalCallEndIn, worker: dict = Depends(current_worker)):
    calls.end_local_call(body.call_id, worker)
    return {"ok": True}


app.include_router(calls.router)


@app.get("/api/dictionary")
def dictionary(worker: dict = Depends(current_worker)):
    return db.corrections(worker["id"])  # the phone keeps a copy so her corrections apply offline too


@app.get("/rules.json")  # outside /api/ so the service worker caches it with the app
def rules_json():
    return rules_data()  # the parser's words and limits for static/rules.js, the phone's offline copy


app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
