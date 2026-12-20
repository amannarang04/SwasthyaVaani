"""Phone callback. She taps "Call me"; a Bolna voice agent rings her phone and fills the visit by talking.

The agent's LLM only talks. This module keeps the row, runs the same parser and risk rules as the app, writes every
sentence that reads values back, and saves only after she says yes. So a number is never guessed or reworded by an LLM.
"""
import hmac
from difflib import SequenceMatcher
import json
import logging
import os
import re
import secrets
import threading
import time
import uuid
from datetime import date, datetime, timezone

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field

from . import db, parser
from .risk import clean_fields, missing_required, risk_flags
from .schemas import DANGER_SIGNS_ANC, VISIT_TYPES, numeric_field

log = logging.getLogger("boloregister")
router = APIRouter()
BOLNA = "https://api.bolna.ai"
ASK = {"anc": ["name", "husband_name", "months_pregnant", "bp_systolic", "hb_g_dl", "weight_kg"],
       "child": ["name", "mother_name", "age_months", "weight_kg", "muac_cm"]}
CALL_TTL = 30 * 60
CALLS: dict[str, dict] = {}  # shortcut: call state lives in this process (Render runs one); move to the DB for several
_last: dict[str, float] = {}
_rung: list[float] = []
CALLS_PER_HOUR = int(os.getenv("CALLS_PER_HOUR", "30"))  # shortcut: one process; move to the DB with several
SAVING = threading.Lock()
SKIP = re.compile(r"पता नहीं|नहीं पता|नहीं मालूम|मालूम नहीं|छोड़|skip|pata nahi|nahi pata|nahin pata|maloom nahi|chhod", re.I)
NAME_CUE = re.compile(r"नाम|naam|name", re.I)
WORD = r"(?<![\w\u0900-\u097F])(?:{})(?![\w\u0900-\u097F])"  # whole words: "roko" holds "ok", "हाथ" holds "हा"
YES = re.compile(WORD.format("हाँ|हां|हा|जी|सही|ठीक|बिल्कुल|सेव|haan|han|ha|ji|sahi|theek|thik|yes|ok|okay|save"), re.I)
NOT = re.compile(WORD.format("नहीं|नही|मत|गलत|रुको|रुकिए|nahi|nahin|nhi|nai|no|not|mat|galat|ruko|roko|wait"), re.I)
NEW_ENTRY = re.compile(r"नई|नया|नहीं एंट्री|एंथी|nayi|nai entry|new", re.I)  # phone audio mangles "नई एंट्री"
OLD_ENTRY = re.compile(r"पुरानी|purani|old entry|update", re.I)  # not "बदल": a child may be called Badal
ENTRY = re.compile(r"एंट्री|इंट्री|एंथी|विज़िट|विजिट|entry|entri|visit", re.I)
NOT_A_NAME = re.compile(r"^(?:हाँ|हां|जी|नमस्ते|हेलो|hello|hi|haan|ha|ji|ok|okay|ठीक|दीदी|didi|पता|pata|patа|मालूम|maloom|malum|नहीं|nahi)(?:\s|$)|visit|विज़िट|विजिट|likhw|लिखवा|entry|एंट्री", re.I)
START = {"anc": "बताइए, किसकी विज़िट है: नाम, पति का नाम, महीना, बीपी, हीमोग्लोबिन, जो भी देखा।",
         "child": "बताइए, बच्चे का नाम, माँ का नाम, उम्र और वजन।"}
UNITS = {"years": "साल", "months": "महीने", "kg": "किलो", "cm": "सेंटीमीटर"}
MONTHS = "जनवरी फ़रवरी मार्च अप्रैल मई जून जुलाई अगस्त सितंबर अक्टूबर नवंबर दिसंबर".split()


def enabled() -> bool:
    return all(os.getenv(k) for k in ("BOLNA_API_KEY", "BOLNA_AGENT_ID", "BOLNA_TOOL_SECRET"))


def norm_phone(raw: str) -> str | None:
    m = re.fullmatch(r"(?:\+?91|0)?([6-9]\d{9})", re.sub(r"[\s\-()]", "", raw))
    return f"+91{m.group(1)}" if m else None


async def _bolna(path: str, body: dict) -> httpx.Response:
    async with httpx.AsyncClient(timeout=30) as c:  # Render runs far from Bolna; 15 s was tight
        return await c.post(f"{BOLNA}{path}", json=body, headers={"Authorization": f"Bearer {os.environ['BOLNA_API_KEY']}"})


async def start_call(worker: dict, phone: str) -> dict:
    to = norm_phone(phone)
    if not to:
        raise HTTPException(422, "Give a 10-digit Indian mobile number")
    now = time.time()
    if now - _last.get(worker["id"], 0) < 60:  # each call costs money; one a minute is plenty for one worker
        raise HTTPException(429, "One call a minute. Wait and try again.")
    _last[worker["id"]] = now  # before the await: five parallel taps must not ring five times
    _rung[:] = [t for t in _rung if now - t < 3600]
    if len(_rung) >= CALLS_PER_HOUR:  # demo logins are free, so a per-worker limit alone can't cap the bill
        raise HTTPException(429, "Too many calls right now. Try again later.")
    _rung.append(now)
    for k in [k for k, c in CALLS.items() if now - c["at"] > CALL_TTL]:
        CALLS.pop(k)
    call_id = secrets.token_hex(3)  # short, so the agent copies it back exactly; the tool secret is the real lock
    vt = "child" if worker["role"] == "aww" else "anc"
    CALLS[call_id] = {"worker": worker, "vt": vt, "fields": {}, "heard": {}, "ask": None, "skip": set(), "edit": None,
                      "said": [], "at": now}
    try:
        r = await _bolna("/call", {"agent_id": os.environ["BOLNA_AGENT_ID"], "recipient_phone_number": to,
                                   "user_data": {"call_id": call_id, "worker_name": worker["name"],
                                                 "register": VISIT_TYPES[vt]["label_hi"]}})
    except httpx.HTTPError as e:
        CALLS.pop(call_id, None)
        log.warning("bolna call failed: %s", type(e).__name__)
        raise HTTPException(502, f"Calling service unavailable ({type(e).__name__})")
    if r.status_code >= 400:
        CALLS.pop(call_id, None)
        try:
            j = r.json()
            msg = str(j.get("message") or j.get("detail") or "")  # bad key comes back as {"detail": "Invalid access token"}
        except ValueError:
            msg = ""
        log.warning("bolna refused the call: %s %s", r.status_code, msg[:200])
        if "verified" in msg.lower():
            raise HTTPException(403, "This number is not verified on the calling trial account")
        raise HTTPException(502, f"Calling service refused the call ({r.status_code}: {msg[:120]})")  # Bolna's reason, never our key
    return {"execution_id": r.json().get("execution_id"), "to": to}


# ---------- Tools the voice agent calls during the conversation ----------
def tool_auth(x_api_secret: str = Header(default="")):
    secret = os.getenv("BOLNA_TOOL_SECRET", "")
    if not secret or not hmac.compare_digest(x_api_secret.encode(), secret.encode()):
        raise HTTPException(401, "Bad tool secret")


SORRY = {"say": "माफ़ कीजिए, यह कॉल पुरानी हो गई। ऐप से दोबारा कॉल मँगवाइए।", "complete": False}


def _call(call_id: str) -> dict | None:
    c = CALLS.get(call_id.strip().lower())
    return c if c and time.time() - c["at"] < CALL_TTL else None


def _num(v) -> str:
    if isinstance(v, float) and v != int(v):
        whole = int(v)
        if v - whole == 0.5:  # spoken the way she says it: साढ़े छह, not छह दशमलव पाँच
            return {1: "डेढ़", 2: "ढाई"}.get(whole, f"साढ़े {whole}")
        return str(v)
    return str(int(v)) if isinstance(v, float) else str(v)


def _label(spec: dict) -> str:
    return re.sub(r"\s*\(.*?\)", "", spec["hi"]).strip()  # "हीमोग्लोबिन (Hb)" -> "हीमोग्लोबिन"


def _spec(vt: str, key: str) -> dict:
    return next(f for f in VISIT_TYPES[vt]["fields"] if f["key"] == key)


def readback(vt: str, f: dict) -> str:
    parts = []
    for spec in VISIT_TYPES[vt]["fields"]:
        k, v = spec["key"], f.get(spec["key"])
        if v is None or v is False or v in ("", []) or (k == "bp_diastolic" and f.get("bp_systolic")):
            continue
        if k == "bp_diastolic":
            parts.append(f"बीपी नीचे का {_num(v)}")
        elif k == "bp_systolic":
            parts.append(f"बीपी {_num(v)} बटा {_num(f['bp_diastolic'])}" if f.get("bp_diastolic") else f"बीपी ऊपर का {_num(v)}")
        elif spec["type"] == "multi":
            parts.append(f"{_label(spec)}: " + ", ".join(DANGER_SIGNS_ANC[x]["hi"] for x in v))
        elif spec["type"] == "bool":
            parts.append(_label(spec))
        elif spec["type"] == "date" and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(v)):
            d = date.fromisoformat(v)
            parts.append(f"{_label(spec)} {d.day} {MONTHS[d.month - 1]}")
        elif spec.get("unit") == "months" and v >= 24 and v % 12 == 0:  # she said "5 साल"; don't read back 60 months
            parts.append(f"{_label(spec)} {int(v) // 12} साल")
        else:
            parts.append(f"{_label(spec)} {_num(v)} {UNITS.get(spec.get('unit'), '')}".strip())
    return ", ".join(parts)


def _spoken_flag(text: str) -> str:
    return re.sub(r"\s*\(.*?\)", "", text).replace(" — ", ", ")  # "(≥140/90)" and dashes read badly aloud


def _next(c: dict) -> dict:
    vt = c["vt"]
    fields, _ = clean_fields(vt, c["fields"])
    c["fields"] = fields
    want = [] if c["edit"] else ASK[vt]  # changing an old entry: don't quiz her on fields it never had
    todo = [k for k in want + missing_required(vt, fields) if k not in fields and k not in c["skip"]]
    c["ask"] = todo[0] if todo else None
    c["confirming"] = c["ask"] is None  # she has just heard the whole entry read back
    if c["ask"] == "bp_systolic":
        say = "बीपी बताइए, जैसे एक सौ बीस बटा अस्सी।"
    elif c["ask"]:
        say = f"{_label(_spec(vt, c['ask']))} बताइए।"
    else:
        say = f"मैंने लिखा: {readback(vt, fields)}। क्या सब सही है?"
    return {"say": say, "complete": c["ask"] is None, "fields": fields}


class Heard(BaseModel):
    call_id: str = Field(max_length=20)
    said: str = Field(default="", max_length=1000)


def _swap(c: dict, said: str) -> dict:
    nums = [float(n) for n in re.findall(r"\d+(?:\.\d+)?", said)]  # the parser drops a number negated by "nahi"
    if len(nums) != 2:
        return {}
    hits = [k for k, v in c["fields"].items() if isinstance(v, (int, float)) and not isinstance(v, bool) and float(v) == nums[0]]
    if len(hits) > 1:  # "BP 80 nahi 90": weight is 80 too; take the field she named, else don't guess
        named = [k for k in hits if any(w in said.lower() for w in _spec(c["vt"], k).get("before", []) +
                                        (["bp", "बीपी"] if k.startswith("bp_") else []))]
        hits = named if len(named) == 1 else []
    return clean_fields(c["vt"], {hits[0]: nums[1]})[0] if hits else {}


@router.post("/api/call/listen", dependencies=[Depends(tool_auth)])
def listen(body: Heard):
    c = _call(body.call_id)
    if not c:
        return SORRY
    said = body.said.strip()
    if NEW_ENTRY.search(said) and ENTRY.search(said) and c["edit"]:  # she was changing an old entry, now a new one
        c.update(edit=None, fields={}, heard={}, skip=set(), ask=None, said=[], confirming=False)
    if not c["fields"] and not c["ask"] and len(said.split()) <= 6 and not re.search(r"\d", said) and ENTRY.search(said):
        if OLD_ENTRY.search(said):  # the agent should have called find_visit; steer it there
            return {"say": "ठीक है। किसकी एंट्री बदलनी है? नाम बताइए।", "complete": False, "fields": {}}
        if NEW_ENTRY.search(said):  # her answer to the greeting, not visit details ("एंथी" would parse as a name)
            return {"say": f"ठीक है, नई एंट्री। {START[c['vt']]}", "complete": False, "fields": {}}
    if c.get("confirming") and YES.search(said) and not NOT.search(said) and not re.search(r"\d", said) \
            and len(said.split()) <= 10:  # her "हाँ, सही है" to the read-back, passed here instead of to save_visit
        fields, _ = clean_fields(c["vt"], c["fields"])
        if fields and not missing_required(c["vt"], fields):
            return {**_commit(c, fields), "complete": True, "fields": {}, "noted": "", "changed": False,
                    "problem": "", "still_needed": [], "summary": ""}
    before, asked, bad, new = dict(c["fields"]), c["ask"], {}, {}
    if said and c["ask"] and len(said.split()) <= 4 and SKIP.search(said) and not re.search(r"\d", said):
        if _spec(c["vt"], c["ask"]).get("required"):
            bad = {"_needed": c["ask"]}  # a required field can't be skipped, or save gets stuck
        else:
            c["skip"].add(c["ask"])  # she doesn't have this value today ("pata nahi" would parse as the name Pata)
    elif said:
        c["said"].append(said)
        try:
            raw = parser.extract(c["vt"], said)["fields"]
        except Exception:  # a sentence the parser can't handle: ask again rather than drop the call
            log.exception("parser failed on a call")
            raw = {}
        new, _ = clean_fields(c["vt"], raw)
        bad = {k: v for k, v in raw.items() if k not in new and k != "name"}  # heard, but impossible (48 kg child)
        for k in ("name", "husband_name", "mother_name"):
            if NOT_A_NAME.search(str(new.get(k, ""))):
                new.pop(k)  # "हाँ जी", "aaj ki visit likhwani hai", "pata nahi" parse as names
        if c["ask"] in ("husband_name", "mother_name") and c["ask"] not in new and "name" in new:
            new[c["ask"]] = new.pop("name")  # "रमेश" right after "पति का नाम?" is the husband, not a new name
        if c["ask"] and c["ask"] not in new and SKIP.search(said) and _spec(c["vt"], c["ask"]).get("required"):
            bad["_needed"] = c["ask"]  # "पति का नाम पता नहीं है": still required, so ask again and say why
        known = c["fields"].get("name")
        if "name" in new and known and c["ask"] != "name" and not NAME_CUE.search(said) \
                and db._norm(known) not in db._norm(said):
            new.pop("name")  # small talk ("aaj baarish bahut hai") also parses as a name; keep hers unless she means it
        if not new and NOT.search(said):
            new = _swap(c, said)  # "BP 150 nahi 100 hai": the field now holding 150 becomes 100
        ask = c["ask"] and _spec(c["vt"], c["ask"])
        for k, v in list(bad.items()):  # asked MUAC, she says "15 सेंटीमीटर": that's no height, it's her answer
            if ask and k != c["ask"] and ask.get("unit") and ask.get("unit") == _spec(c["vt"], k).get("unit") \
                    and "bp" not in k + c["ask"] and c["ask"] not in new:
                ok, _ = clean_fields(c["vt"], {c["ask"]: v})
                if ok:
                    new.update(ok)
                    bad.pop(k)
        if c["ask"] and not (new.keys() | raw.keys()) - {"name"} and len(said.split()) <= 4:  # "48 किलो" is no age
            n = parser.bare_number(said) if numeric_field(c["vt"], c["ask"]) else None
            if n is not None:
                ok, _ = clean_fields(c["vt"], {c["ask"]: n})
                new.update(ok) if ok else bad.update({c["ask"]: n})
        new, _ = db.apply_learned(c["worker"]["id"], new)
        for k, v in new.items():
            c["heard"].setdefault(k, v)  # first thing heard; a spoken correction later teaches her dictionary
        c["fields"].update(new)
    r = _next(c)
    vt = c["vt"]
    got = {k: v for k, v in r["fields"].items() if before.get(k) != v}
    if {"bp_systolic", "bp_diastolic"} & got.keys():  # BP is read as one value, "150 बटा 100"
        got.update({k: r["fields"][k] for k in ("bp_systolic", "bp_diastolic") if k in r["fields"]})
    if "_needed" in bad:
        bad.pop("_needed")
        how = "पूछकर" if _spec(vt, asked).get("type") == "text" else "अंदाज़ से"  # a name can't be guessed
        problem = f"{_label(_spec(vt, asked))} ज़रूरी है, {how} बता दीजिए"
    else:
        problem = "। ".join(_impossible(vt, k, v) for k, v in bad.items())
    if got:
        ack = f"ठीक है, {readback(vt, got)}, {'बदल दिया' if before.keys() & got.keys() else 'लिख लिया'}। "
    elif problem:
        ack = f"{problem}। "
    elif new:
        ack = "ठीक है, यही लिखा है। "  # she repeated a value already written
    elif asked and asked in c["skip"]:
        ack = "ठीक है, छोड़ देते हैं। "
    else:
        ack = "माफ़ कीजिए, ठीक से समझ नहीं आया। " if said else ""
    # Facts for the agent to put in its own words; `say` is one way to say them.
    return {**r, "say": ack + ("अब " if got and not r["complete"] else "") + r["say"],
            "noted": readback(vt, got), "changed": bool(before.keys() & got.keys()), "problem": problem,
            "still_needed": [_label(_spec(vt, c["ask"]))] if c["ask"] else [],
            "summary": readback(vt, r["fields"])}


def _impossible(vt: str, key: str, v) -> str:
    spec = _spec(vt, key)
    if "min" not in spec:
        return f"{_label(spec)} समझ नहीं आया"
    unit = UNITS.get(spec.get("unit"), "")
    heard = f"{int(v) // 12} साल" if spec.get("unit") == "months" and v >= 24 and v % 12 == 0 else f"{_num(v)} {unit}".strip()
    return f"{_label(spec)} {heard}? यह नहीं हो सकता, {_num(spec['min'])} से {_num(spec['max'])} {unit}".rstrip() + " के बीच होता है"


_DEV = {**dict(zip("अआइईउऊएऐओऔ", "a a i i u u e e o o".split())), **dict(zip("ािीुूेैोौ", "a i i u u e e o o".split())),
        **dict(zip("कखगघङचछजझञटठडढणतथदधनपफबभमयरलवशषसह",
                   "k kh g gh n ch chh j jh n t th d dh n t th d dh n p f b bh m y r l v sh sh s h".split())),
        "ऋ": "ri", "ृ": "ri", "ं": "n", "ँ": "n", "ः": "", "्": "", "़": ""}
NAME_FILLER = {"जी", "ji", "दीदी", "didi", "की", "ki", "का", "ka", "के", "वाली", "wali", "वाला", "wala", "एंट्री", "entry", "मैडम"}
LATEST = re.compile(r"सबसे नई|नई वाली|आखिरी|लास्ट|latest|last|nayi wali", re.I)


def name_key(s: str) -> str:
    """How a name sounds, whatever the script or spelling: Pooja, Puja and पूजा give the same key."""
    s = "".join(_DEV.get(ch, ch) for ch in str(s).lower())
    s = re.sub(r"[^a-z]", "", s)
    for a, b in (("ee", "i"), ("ii", "i"), ("oo", "u"), ("uu", "u"), ("ai", "e"), ("au", "o"), ("w", "v"), ("z", "j"),
                 ("q", "k"), ("ph", "f"), ("x", "ks")):
        s = s.replace(a, b)
    s = re.sub(r"([kgcjtdpbs])h", r"\1", s)  # kh/k, sh/s: spelled both ways
    return re.sub(r"(.)\1+", r"\1", s.replace("a", ""))  # the short "a" is written in Kamla and dropped in कमला


def _first_key(name: str) -> str:
    words = [w for w in re.split(r"[\s,.;!?]+", str(name)) if w and w.lower() not in NAME_FILLER]
    return name_key(words[0]) if words else ""


def _describe(vt: str, f: dict, at: str) -> str:
    d = datetime.fromisoformat(at[:19])
    parts = [f"{d.day} {MONTHS[d.month - 1]}"]
    if vt == "anc" and f.get("months_pregnant"):
        parts.append(f"{_num(f['months_pregnant'])} महीने")
    if vt == "child" and f.get("age_months") is not None:
        m = f["age_months"]
        parts.append(f"{int(m) // 12} साल" if m >= 24 and m % 12 == 0 else f"{_num(m)} महीने का")
    if f.get("husband_name") or f.get("mother_name"):
        parts.append(f"पति {f['husband_name']}" if f.get("husband_name") else f"माँ {f['mother_name']}")
    return ", ".join(parts)


def _choose(vt: str, cands: list, pick: str):
    """Which entry she means, from her own words: a date, a month or age, the husband's name, an ordinal, or "latest"."""
    if not pick.strip():
        return None
    if LATEST.search(pick) or (len(cands) == 1 and YES.search(pick) and not NOT.search(pick)):
        return 0
    nums = [t.num for t in parser.tokenize(pick) if t.num is not None]
    keys = {name_key(w) for w in re.split(r"[\s,.;!?]+", pick) if w}
    hits = []
    for i, (_, f, at) in enumerate(cands):
        values = {f.get("months_pregnant"), f.get("age_months"), datetime.fromisoformat(at[:19]).day} - {None}
        other = f.get("husband_name") or f.get("mother_name")
        if any(n in values for n in nums) or (other and _first_key(other) in keys):
            hits.append(i)
    if len(hits) == 1:
        return hits[0]
    if not hits and len(nums) == 1 and 1 <= nums[0] <= min(len(cands), 3):  # "दूसरी" or "2"
        return int(nums[0]) - 1
    return None


class Find(BaseModel):
    call_id: str = Field(max_length=20)
    name: str = Field(min_length=1, max_length=80)
    pick: str = Field(default="", max_length=120)  # her answer when several entries share the name


@router.post("/api/call/find", dependencies=[Depends(tool_auth)])
def find_visit(body: Find):
    c = _call(body.call_id)
    if not c:
        return SORRY
    wid, vt = c["worker"]["id"], c["vt"]
    if c["fields"] and not c["edit"]:
        return {"found": False, "say": f"पहले {c['fields'].get('name', 'इस')} की एंट्री पूरी कर लेते हैं। "
                f"मैंने लिखा: {readback(vt, c['fields'])}। क्या इसे सेव कर दूँ?"}
    name = db.apply_learned(wid, {"name": body.name})[0]["name"]
    want = _first_key(name)
    with db.connect() as con:
        rows = [(r["id"], json.loads(r["fields_json"]), r["recorded_at"]) for r in con.execute(
            "SELECT id, fields_json, recorded_at FROM visits WHERE worker_id = ? AND visit_type = ? "
            "ORDER BY recorded_at DESC LIMIT 300", (wid, vt))]
    cands = [r for r in rows if want and _first_key(r[1].get("name", "")) == want]
    close = not cands  # nothing sounds the same: offer names that sound close, never open one unasked
    if close:
        cands = [r for r in rows if want and SequenceMatcher(None, want, _first_key(r[1].get("name", ""))).ratio() >= 0.75]
    if not cands:
        names = list(dict.fromkeys(r[1].get("name", "") for r in rows if r[1].get("name")))[:5]
        known = f" आपकी हाल की एंट्री इन नामों से हैं: {', '.join(names)}।" if names else ""
        return {"found": False, "choices": [], "say": f"{name} नाम की कोई एंट्री नहीं मिली।{known} नाम दोबारा बताइए, या नई एंट्री करें।"}
    seen, uniq = set(), []
    for r in cands:  # same name, day, month and husband: one entry to her, so offer only the newest copy
        k = (_first_key(r[1].get("name", "")), _describe(vt, r[1], r[2]))
        if k not in seen:
            seen.add(k)
            uniq.append(r)
    cands = uniq
    i = _choose(vt, cands, body.pick)
    if i is None and len(cands) == 1 and not close:
        i = 0
    if i is None:
        shown = cands[:3]
        ords = ["पहली", "दूसरी", "तीसरी"]
        choices = [f"{f.get('name', '')}, {_describe(vt, f, at)}" for _, f, at in shown]
        more = f" इनसे पुरानी {len(cands) - 3} और हैं।" if len(cands) > 3 else ""
        head = (f"ठीक {name} नहीं मिला, मिलता-जुलता नाम है" if close else f"{name} नाम की {len(cands)} एंट्री हैं") + "। "
        listed = " ".join(f"{ords[k]}: {ch}।" for k, ch in enumerate(choices))
        ask = "यही बदलनी है?" if len(shown) == 1 else "कौन सी बदलनी है? तारीख, महीना, पति का नाम, या पहली-दूसरी बता दीजिए।"
        return {"found": False, "choices": choices, "say": f"{head}{listed}{more} {ask}"}
    hit_id, fields, at = cands[i]
    c.update(edit=hit_id, fields=fields, heard={}, skip=set(), ask=None, said=[], confirming=False)
    return {"found": True, "choices": [], "say": f"{fields['name']} की पिछली एंट्री, {_describe(vt, fields, at)}: {readback(vt, fields)}। क्या बदलना है?"}


class Due(BaseModel):
    call_id: str = Field(max_length=20)


@router.post("/api/call/due", dependencies=[Depends(tool_auth)])
def due_visits(body: Due):
    from .due import due  # due imports name_key from here
    c = _call(body.call_id)
    if not c:
        return SORRY
    with db.connect() as con:
        rows = con.execute("SELECT visit_type, fields_json, recorded_at FROM visits WHERE worker_id = ?",
                           (c["worker"]["id"],)).fetchall()
    late = due([(r["visit_type"], r["fields_json"], r["recorded_at"]) for r in rows])
    if not late:
        return {"due": [], "say": "आज किसी की विज़िट बाकी नहीं है।"}
    def one(d):
        other = d["husband_name"] and f"पति {d['husband_name']}" or d["mother_name"] and f"माँ {d['mother_name']}"
        when = f"{d['days_late']} दिन देर से" if d["days_late"] else "आज"
        return f"{d['name']}{f' ({other})' if other else ''}, {when}"
    names = "; ".join(one(d) for d in late[:5])
    more = f" और {len(late) - 5} और।" if len(late) > 5 else ""
    return {"due": late[:5], "say": f"आज {len(late)} विज़िट बाकी हैं: {names}।{more}"}


class Report(BaseModel):
    call_id: str = Field(max_length=20)
    ask: str = Field(default="", max_length=200)  # her request: "3 नाम बताओ", "खतरे वाली", "इस हफ्ते कितनी"


RISKY = re.compile(r"खतर|जोखिम|रिस्क|risk|high|danger|khatr|serious|गंभीर", re.I)


@router.post("/api/call/report", dependencies=[Depends(tool_auth)])
def report(body: Report):
    """Her register, spoken: how many visits, and the newest N people (only high-risk ones if she asks)."""
    from .due import person
    c = _call(body.call_id)
    if not c:
        return SORRY
    with db.connect() as con:
        rows = con.execute("SELECT visit_type, fields_json, flags_json, recorded_at FROM visits WHERE worker_id = ? "
                           "ORDER BY recorded_at DESC LIMIT 2000", (c["worker"]["id"],)).fetchall()
    nums = [t.num for t in parser.tokenize(body.ask) if t.num is not None]
    n = int(min(max(nums[0], 1), 10)) if nums else 3
    risky = bool(RISKY.search(body.ask))
    today = date.today().isoformat()
    week = sum(r["recorded_at"][:10] >= date.fromordinal(date.today().toordinal() - 6).isoformat() for r in rows)
    seen, people = set(), []
    for r in rows:  # newest visit of each person
        f = json.loads(r["fields_json"])
        k = (r["visit_type"], *person(f))
        if not f.get("name") or k in seen:
            continue
        seen.add(k)
        flags = [x for x in json.loads(r["flags_json"]) if x.get("level") == "high"]
        if risky and not flags:
            continue
        other = f.get("husband_name") and f"पति {f['husband_name']}" or f.get("mother_name") and f"माँ {f['mother_name']}"
        d = datetime.fromisoformat(r["recorded_at"][:19])
        line = f"{f['name']}{f' ({other})' if other else ''}, {d.day} {MONTHS[d.month - 1]}"
        if flags:
            line += ": " + ", ".join(x["hi"] for x in flags[:2])
        people.append(line)
    total_risk = sum(1 for r in rows if any(x.get("level") == "high" for x in json.loads(r["flags_json"])))
    head = (f"आपकी कुल {len(rows)} एंट्री हैं, आज {sum(r['recorded_at'][:10] == today for r in rows)}, "
            f"इस हफ्ते {week}। ज़्यादा जोखिम वाली {total_risk}।")
    if not people:
        return {"people": [], "say": head + (" अभी कोई ज़्यादा जोखिम वाली नहीं।" if risky else "")}
    kind = "ज़्यादा जोखिम वाली" if risky else "हाल की"
    listed = "; ".join(people[:n])
    return {"people": people[:n], "say": f"{head} {kind} {min(n, len(people))}: {listed}।"}


class Confirm(BaseModel):
    call_id: str = Field(max_length=20)
    confirmed: bool = False
    her_words: str = Field(default="", max_length=300)  # her reply to the read-back, checked here, not by the model


@router.post("/api/call/save", dependencies=[Depends(tool_auth)])
def save(body: Confirm):
    c = _call(body.call_id)
    if not c:
        return SORRY
    if not c["fields"] and time.time() - c.get("saved_at", 0) < 60:  # listen already saved on her "हाँ"
        return {"saved": True, "say": c["saved_say"]}
    vt = c["vt"]
    fields, _ = clean_fields(vt, c["fields"])
    missing = missing_required(vt, fields)
    if missing:
        label = _label(_spec(vt, missing[0]))
        return {"saved": False, "say": f"{label} अभी बाकी है। {label} बताइए।"}
    words = body.her_words.strip()
    if not (body.confirmed and c.get("confirming") and YES.search(words) and not NOT.search(words)):
        c["confirming"] = True  # a voice model once saved a visit nobody said; only her own "हाँ" after this counts
        return {"saved": False, "say": f"मैंने लिखा: {readback(vt, fields)}। क्या सब सही है?"}
    return _commit(c, fields)


def _commit(c: dict, fields: dict) -> dict:
    with SAVING:
        if not c["fields"]:  # a parallel retry already saved this entry
            return {"saved": True, "say": c.get("saved_say", "सेव हो गया।")}
        return _write(c, fields)


def _write(c: dict, fields: dict) -> dict:
    vt, wid = c["vt"], c["worker"]["id"]
    flags = risk_flags(vt, fields)
    with db.connect() as con:
        if c["edit"]:
            old = con.execute("SELECT fields_json FROM visits WHERE id = ? AND worker_id = ?", (c["edit"], wid)).fetchone()
            before = json.loads(old["fields_json"]) if old else {}
            nv = str(fields.get("next_visit") or "")[:10]
            if nv and nv == str(before.get("next_visit") or "")[:10] and nv <= date.today().isoformat():
                fields = {k: v for k, v in fields.items() if k != "next_visit"}  # she has just seen her: that due date is met
            # updated on a call today: the row moves to today; the old values stay in visit_edits
            con.execute("UPDATE visits SET fields_json = ?, flags_json = ?, engine = 'call', recorded_at = ? WHERE id = ? AND worker_id = ?",
                        (json.dumps(fields, ensure_ascii=False), json.dumps(flags, ensure_ascii=False),
                         datetime.now(timezone.utc).isoformat(), c["edit"], wid))
            con.execute("INSERT INTO visit_edits (visit_id, worker_id, before_json, after_json, via) VALUES (?,?,?,?,'call')",
                        (c["edit"], wid, old["fields_json"] if old else "{}", json.dumps(fields, ensure_ascii=False)))
        else:
            con.execute("INSERT INTO visits (id, worker_id, visit_type, transcript, fields_json, flags_json, engine, recorded_at)"
                        " VALUES (?,?,?,?,?,?,'call',?)",
                        (str(uuid.uuid4()), wid, vt, " | ".join(c["said"])[:2000], json.dumps(fields, ensure_ascii=False),
                         json.dumps(flags, ensure_ascii=False), datetime.now(timezone.utc).isoformat()))
    db.learn(wid, c["heard"], fields)
    high = [_spoken_flag(f["hi"]) for f in flags if f["level"] == "high"]
    c.update(fields={}, heard={}, skip=set(), ask=None, edit=None, said=[])
    say = "सेव हो गया।" + (f" ध्यान दें: {'। '.join(high)}।" if high else "") + " कोई और एंट्री करनी है?"
    c.update(saved_say=say, saved_at=time.time(), confirming=False)
    return {"saved": True, "say": say}


# ---------- In-app interactive Voice Call & Guided Q&A (works without Bolna keys) ----------
UNITS_EN = {"years": "years", "months": "months", "kg": "kg", "cm": "cm", "g/dL": "g/dL", "mmHg": "mmHg"}
QUESTIONS = {
    "hi": {
        "anc": {
            "name": "महिला का नाम बताइए।",
            "husband_name": "उनके पति का नाम बताइए।",
            "months_pregnant": "गर्भ का कौन सा महीना चल रहा है?",
            "bp_systolic": "बीपी कितना है? जैसे एक सौ बीस बटा अस्सी।",
            "hb_g_dl": "हीमोग्लोबिन कितना है?",
            "weight_kg": "वजन कितने किलो है?",
        },
        "child": {
            "name": "बच्चे का नाम बताइए।",
            "mother_name": "माँ का नाम बताइए।",
            "age_months": "बच्चे की उम्र बताइए (महीने या साल में)।",
            "weight_kg": "बच्चे का वजन कितने किलो है?",
            "muac_cm": "बाँह का घेरा (MUAC) कितने सेंटीमीटर है?",
        },
    },
    "en": {
        "anc": {
            "name": "What is the woman's name?",
            "husband_name": "What is her husband's name?",
            "months_pregnant": "Which month of pregnancy is she in?",
            "bp_systolic": "What is her BP? For example, 120 by 80.",
            "hb_g_dl": "What is her haemoglobin (Hb)?",
            "weight_kg": "What is her weight in kg?",
        },
        "child": {
            "name": "What is the child's name?",
            "mother_name": "What is the mother's name?",
            "age_months": "How old is the child, in months or years?",
            "weight_kg": "What is the child's weight in kg?",
            "muac_cm": "What is the child's MUAC (arm circumference) in cm?",
        },
    },
}
SKIP_LOCAL = re.compile(
    r"पता नहीं|नहीं पता|नहीं मालूम|मालूम नहीं|छोड़|अगला|स्किप|skip|next|pass|pata nahi|nahi pata|nahin pata|"
    r"maloom nahi|chhod|don'?t know|do not know|not sure|unknown|no idea",
    re.I,
)
LOCAL_YES = re.compile(WORD.format("हाँ|हां|हा|जी|सही|ठीक|बिल्कुल|सेव|haan|han|ha|ji|sahi|theek|thik|yes|yeah|yup|ok|okay|save|confirm|correct|right|done|sure"), re.I)


def _label_lang(spec: dict, lang: str) -> str:
    return re.sub(r"\s*\(.*?\)", "", spec["hi"] if lang == "hi" else spec["en"]).strip()


def _readback_lang(vt: str, f: dict, lang: str) -> str:
    if lang == "hi":
        return readback(vt, f)
    parts = []
    for spec in VISIT_TYPES[vt]["fields"]:
        k, v = spec["key"], f.get(spec["key"])
        if v is None or v is False or v in ("", []) or (k == "bp_diastolic" and f.get("bp_systolic")):
            continue
        if k == "bp_diastolic":
            parts.append(f"BP lower {v}")
        elif k == "bp_systolic":
            parts.append(f"BP {v}/{f['bp_diastolic']}" if f.get("bp_diastolic") else f"BP upper {v}")
        elif spec["type"] == "multi":
            parts.append(f"{_label_lang(spec, 'en')}: " + ", ".join(DANGER_SIGNS_ANC[x]["en"] for x in v))
        elif spec["type"] == "bool":
            parts.append(_label_lang(spec, "en"))
        elif spec["type"] == "date" and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(v)):
            parts.append(f"{_label_lang(spec, 'en')} {v}")
        elif spec.get("unit") == "months" and v >= 24 and v % 12 == 0:
            parts.append(f"{_label_lang(spec, 'en')} {int(v) // 12} years")
        else:
            unit = UNITS_EN.get(spec.get("unit"), "")
            parts.append(f"{_label_lang(spec, 'en')} {v} {unit}".strip())
    return ", ".join(parts)


def _impossible_lang(vt: str, key: str, v, lang: str) -> str:
    if lang == "hi":
        return _impossible(vt, key, v)
    spec = _spec(vt, key)
    if "min" not in spec:
        return f"Could not understand {_label_lang(spec, 'en')}"
    unit = UNITS_EN.get(spec.get("unit"), "")
    return f"{_label_lang(spec, 'en')} {v} {unit} is out of range ({spec['min']} to {spec['max']} {unit}).".replace("  ", " ")


def _local_question(vt: str, key: str, lang: str) -> str:
    return QUESTIONS.get(lang, QUESTIONS["en"]).get(vt, {}).get(key) or (
        f"{_label_lang(_spec(vt, key), lang)} बताइए।" if lang == "hi" else f"Tell me the {_label_lang(_spec(vt, key), 'en')}."
    )


def _local_progress(vt: str, fields: dict, skip: set) -> dict:
    keys = ASK[vt]
    done = sum(1 for k in keys if k in fields or k in skip)
    return {"done": done, "total": len(keys), "keys": keys}


def _local_state(c: dict, ack: str = "", got: list[str] | None = None, saved: bool = False, problem: str = "") -> dict:
    vt, lang = c["vt"], c["lang"]
    fields, _ = clean_fields(vt, c["fields"])
    c["fields"] = fields
    flags = risk_flags(vt, fields)
    missing = missing_required(vt, fields)
    want = ASK[vt]
    todo = [k for k in want + missing if k not in fields and k not in c["skip"]]
    c["ask"] = todo[0] if todo else None
    c["confirming"] = c["ask"] is None and not saved
    if saved:
        question = ""
    elif c["ask"]:
        question = _local_question(vt, c["ask"], lang)
    else:
        summary = _readback_lang(vt, fields, lang)
        question = (
            f"मैंने लिखा: {summary}। क्या सब सही है? सेव करने के लिए हाँ बोलिए।"
            if lang == "hi"
            else f"I noted: {summary}. Is everything right? Say yes to save."
        )
    say = " ".join(p for p in (ack.strip(), question.strip()) if p)
    return {
        "call_id": c["id"],
        "visit_type": vt,
        "lang": lang,
        "say": say,
        "ack": ack.strip(),
        "question": question.strip(),
        "ask": c["ask"],
        "complete": c["ask"] is None,
        "confirming": c["confirming"],
        "saved": saved,
        "problem": problem,
        "got": got or [],
        "fields": fields,
        "flags": flags,
        "missing": missing,
        "progress": _local_progress(vt, fields, c["skip"]),
    }


def _get_local_call(call_id: str, worker: dict) -> dict:
    c = _call(call_id)
    if not c or not c.get("local") or c["worker"]["id"] != worker["id"]:
        raise HTTPException(404, "Call session expired. Start again.")
    return c


def start_local_call(worker: dict, vt: str, lang: str = "en", initial_fields: dict | None = None) -> dict:
    now = time.time()
    for k in [k for k, v in CALLS.items() if now - v["at"] > CALL_TTL]:
        CALLS.pop(k, None)
    call_id = f"l-{secrets.token_hex(4)}"
    use_lang = "hi" if str(lang).lower().startswith("hi") else "en"
    fields, _ = clean_fields(vt, initial_fields or {})
    c = {
        "id": call_id,
        "local": True,
        "worker": worker,
        "vt": vt,
        "lang": use_lang,
        "fields": fields,
        "heard": dict(fields),
        "ask": None,
        "skip": set(),
        "edit": None,
        "said": [],
        "at": now,
        "confirming": False,
    }
    CALLS[call_id] = c
    greeting = (
        f"नमस्ते {worker['name']} जी। {VISIT_TYPES[vt]['label_hi']} दर्ज करते हैं।"
        if use_lang == "hi"
        else f"Hello {worker['name']}. Let's record this {VISIT_TYPES[vt]['label_en'].lower()}."
    )
    return _local_state(c, ack=greeting)


def apply_local_reply(
    call_id: str,
    worker: dict,
    said: str,
    skip: bool = False,
    fields_override: dict | None = None,
    llm_fields: dict | None = None,
) -> dict:
    c = _get_local_call(call_id, worker)
    c["at"] = time.time()
    vt, lang = c["vt"], c["lang"]
    if fields_override is not None:
        cleaned_ov, _ = clean_fields(vt, fields_override)
        c["fields"] = cleaned_ov

    text = said.strip()
    if (
        c.get("confirming")
        and not skip
        and text
        and LOCAL_YES.search(text)
        and not NOT.search(text)
        and not re.search(r"\d", text)
        and len(text.split()) <= 10
    ):
        fields, _ = clean_fields(vt, c["fields"])
        if fields and not missing_required(vt, fields):
            return _commit_local(c, fields)

    before = dict(c["fields"])
    asked = c["ask"]
    bad: dict = {}
    new: dict = {}

    if skip and asked:
        if _spec(vt, asked).get("required"):
            bad["_needed"] = asked
        else:
            c["skip"].add(asked)
    elif text and asked and len(text.split()) <= 5 and SKIP_LOCAL.search(text) and not re.search(r"\d", text):
        if _spec(vt, asked).get("required"):
            bad["_needed"] = asked
        else:
            c["skip"].add(asked)
    elif text:
        c["said"].append(text)
        try:
            raw = parser.extract(vt, text)["fields"]
        except Exception:
            log.exception("parser failed on local call")
            raw = {}
        new, _ = clean_fields(vt, raw)
        bad = {k: v for k, v in raw.items() if k not in new and k != "name"}
        for k in ("name", "husband_name", "mother_name"):
            if NOT_A_NAME.search(str(new.get(k, ""))):
                new.pop(k)
        if asked in ("husband_name", "mother_name") and asked not in new and "name" in new:
            new[asked] = new.pop("name")
        if asked == "name" and "name" not in new and not new and not bad and 1 <= len(text.split()) <= 3 and not re.search(r"\d", text):
            cleaned_name = re.sub(r"[.!?,।]+$", "", text).strip()
            if cleaned_name and not NOT_A_NAME.search(cleaned_name) and not SKIP_LOCAL.search(cleaned_name):
                new["name"] = cleaned_name
        if asked and asked not in new and SKIP_LOCAL.search(text) and _spec(vt, asked).get("required"):
            bad["_needed"] = asked
        known = c["fields"].get("name")
        if "name" in new and known and asked != "name" and not NAME_CUE.search(text) and db._norm(known) not in db._norm(text):
            new.pop("name")
        if not new and NOT.search(text):
            new = _swap(c, text)
        ask_spec = asked and _spec(vt, asked)
        for k, v in list(bad.items()):
            if ask_spec and k != asked and ask_spec.get("unit") and ask_spec.get("unit") == _spec(vt, k).get("unit") \
                    and "bp" not in k + asked and asked not in new:
                ok, _ = clean_fields(vt, {asked: v})
                if ok:
                    new.update(ok)
                    bad.pop(k)
        if asked and not (new.keys() | raw.keys()) - {"name"} and len(text.split()) <= 5:
            n = parser.bare_number(text) if numeric_field(vt, asked) else None
            if n is not None:
                ok, _ = clean_fields(vt, {asked: n})
                new.update(ok) if ok else bad.update({asked: n})
        if not new and llm_fields:
            ok_llm, _ = clean_fields(vt, llm_fields)
            new.update(ok_llm)
        new, _ = db.apply_learned(c["worker"]["id"], new)
        for k, v in new.items():
            c["heard"].setdefault(k, v)
        c["fields"].update(new)

    got_keys = [k for k, v in c["fields"].items() if before.get(k) != v]
    got_map = {k: c["fields"][k] for k in got_keys}
    if {"bp_systolic", "bp_diastolic"} & got_map.keys():
        got_map.update({k: c["fields"][k] for k in ("bp_systolic", "bp_diastolic") if k in c["fields"]})

    problem = ""
    if "_needed" in bad:
        bad.pop("_needed")
        lbl = _label_lang(_spec(vt, asked), lang)
        problem = f"{lbl} ज़रूरी है, बता दीजिए।" if lang == "hi" else f"{lbl} is required, please tell me."
    elif bad:
        problem = " ".join(_impossible_lang(vt, k, v, lang) for k, v in bad.items())

    if got_map:
        rb = _readback_lang(vt, got_map, lang)
        updated = bool(before.keys() & got_map.keys())
        ack = (f"ठीक है, {rb}, {'बदल दिया' if updated else 'लिख लिया'}।" if lang == "hi"
               else f"Got it, {rb} {'updated' if updated else 'noted'}.")
    elif problem:
        ack = problem
    elif new:
        ack = "ठीक है, यही लिखा है।" if lang == "hi" else "Okay, that's already noted."
    elif asked and asked in c["skip"]:
        ack = "ठीक है, छोड़ देते हैं।" if lang == "hi" else "Okay, skipping that."
    elif text:
        ack = "माफ़ कीजिए, समझ नहीं आया। दोबारा बताइए।" if lang == "hi" else "Sorry, I didn't catch that. Please try again."
    else:
        ack = ""

    return _local_state(c, ack=ack, got=got_keys, problem=problem)


def _commit_local(c: dict, fields: dict) -> dict:
    vt, wid, lang = c["vt"], c["worker"]["id"], c["lang"]
    flags = risk_flags(vt, fields)
    visit_id = str(uuid.uuid4())
    recorded_at = datetime.now(timezone.utc).isoformat()
    with SAVING:
        with db.connect() as con:
            con.execute(
                "INSERT INTO visits (id, worker_id, visit_type, transcript, fields_json, flags_json, engine, recorded_at)"
                " VALUES (?,?,?,?,?,?,'call',?)",
                (visit_id, wid, vt, " | ".join(c["said"])[:2000], json.dumps(fields, ensure_ascii=False),
                 json.dumps(flags, ensure_ascii=False), recorded_at),
            )
    db.learn(wid, c["heard"], fields)
    high = [_spoken_flag(f["hi"] if lang == "hi" else f["en"]) for f in flags if f["level"] == "high"]
    if lang == "hi":
        ack = "सेव हो गया।" + (f" ध्यान दें: {'। '.join(high)}।" if high else " कोई खतरा नहीं दिखा।")
    else:
        ack = "Visit saved." + (f" Alert: {'; '.join(high)}." if high else " No high-risk signs.")
    CALLS.pop(c["id"], None)
    return {
        "call_id": c["id"],
        "visit_type": vt,
        "lang": lang,
        "say": ack,
        "ack": ack,
        "question": "",
        "ask": None,
        "complete": True,
        "confirming": False,
        "saved": True,
        "problem": "",
        "got": [],
        "fields": fields,
        "flags": flags,
        "missing": [],
        "progress": _local_progress(vt, fields, c["skip"]),
        "visit": {"id": visit_id, "visit_type": vt, "fields": fields, "flags": flags, "recorded_at": recorded_at},
    }


def end_local_call(call_id: str, worker: dict) -> None:
    c = CALLS.get(call_id)
    if c and c.get("local") and c["worker"]["id"] == worker["id"]:
        CALLS.pop(call_id, None)
