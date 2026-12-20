"""Phone callback: the voice agent's tools. Bolna is faked: no key, no network, no call is placed."""
import json
import os
import tempfile

import httpx
import pytest

os.environ.setdefault("DB_PATH", os.path.join(tempfile.mkdtemp(), "test.db"))

from fastapi.testclient import TestClient  # noqa: E402

from app import calls, db  # noqa: E402
from app.main import app  # noqa: E402

SECRET = {"X-Api-Secret": "s3cret"}


@pytest.fixture
def c(monkeypatch):
    monkeypatch.setenv("BOLNA_API_KEY", "bn-test")
    monkeypatch.setenv("BOLNA_AGENT_ID", "agent-1")
    monkeypatch.setenv("BOLNA_TOOL_SECRET", "s3cret")
    calls.CALLS.clear()
    calls._last.clear()
    calls._rung.clear()
    sent = []

    async def fake_bolna(path, body):
        sent.append(body)
        return httpx.Response(200, json={"status": "queued", "execution_id": "ex-1"})

    monkeypatch.setattr(calls, "_bolna", fake_bolna)
    with TestClient(app) as client:
        r = client.post("/api/demo-login", json={"role": "asha"})
        client.headers["Authorization"] = f"Bearer {r.json()['token']}"
        client.sent = sent
        yield client


def start(c, phone="98765 43210"):
    r = c.post("/api/call", json={"phone": phone})
    assert r.status_code == 200, r.text
    return c.sent[-1]["user_data"]["call_id"]


def tool(c, path, **body):
    r = c.post(f"/api/call/{path}", json=body, headers=SECRET)
    assert r.status_code == 200, r.text
    return r.json()


def test_call_me_rings_the_number_once_a_minute(c):
    call_id = start(c)
    assert c.sent[0]["recipient_phone_number"] == "+919876543210" and len(call_id) == 6
    assert c.post("/api/call", json={"phone": "9876543210"}).status_code == 429
    assert c.post("/api/call", json={"phone": "12345"}).status_code == 422



def test_a_bad_calling_key_says_why(c, monkeypatch):
    async def refuse(path, body):
        return httpx.Response(403, json={"detail": "Invalid access token"})
    monkeypatch.setattr(calls, "_bolna", refuse)
    r = c.post("/api/call", json={"phone": "9876543210"})
    assert r.status_code == 502 and "Invalid access token" in r.json()["detail"] and "bn-test" not in r.text


def test_call_is_off_without_keys(c, monkeypatch):
    monkeypatch.delenv("BOLNA_AGENT_ID")
    assert c.post("/api/call", json={"phone": "9876543210"}).status_code == 503
    assert c.get("/api/health").json()["call"] is False


def test_tools_need_the_secret(c):
    call_id = start(c)
    assert c.post("/api/call/listen", json={"call_id": call_id, "said": "x"}).status_code == 401
    assert c.post("/api/call/listen", json={"call_id": call_id, "said": "x"}, headers={"X-Api-Secret": "no"}).status_code == 401


def test_a_whole_visit_by_voice_with_a_correction(c):
    call_id = start(c)
    r = tool(c, "listen", call_id=call_id, said="नहीं, एंथी का नहीं")  # "नई एंट्री" as the phone heard it
    assert r["say"].startswith("ठीक है, नई एंट्री।") and r["fields"] == {}
    r = tool(c, "listen", call_id=call_id, said="Reena saat mahine ki hai, BP 150 by 100")
    assert r["say"].startswith("ठीक है, ") and "बीपी 150 बटा 100" in r["say"] and "लिख लिया" in r["say"]
    assert r["say"].endswith("अब पति का नाम बताइए।") and not r["complete"]  # required: tells two Reenas apart
    r = tool(c, "listen", call_id=call_id, said="रमेश")  # a bare name answers the question, it doesn't rename her
    assert r["fields"]["name"] == "Reena" and r["fields"]["husband_name"] == "रमेश"
    assert r["say"] == "ठीक है, पति का नाम रमेश, लिख लिया। अब हीमोग्लोबिन बताइए।"
    r = tool(c, "listen", call_id=call_id, said="saade chhe")  # a bare number answers the question asked
    assert r["fields"]["hb_g_dl"] == 6.5 and r["say"] == "ठीक है, हीमोग्लोबिन साढ़े 6, लिख लिया। अब वजन बताइए।"
    r = tool(c, "listen", call_id=call_id, said="pata nahi")  # no scale today: move on, don't loop
    assert r["complete"] and "बीपी 150 बटा 100" in r["say"] and "हीमोग्लोबिन साढ़े 6" in r["say"]
    assert r["say"].endswith("क्या सब सही है?")
    assert tool(c, "save", call_id=call_id, confirmed="False")["saved"] is False  # never without her yes
    r = tool(c, "listen", call_id=call_id, said="naam Rina hai")
    assert r["fields"]["name"] == "Rina"
    assert tool(c, "save", call_id=call_id, confirmed="True", her_words="नहीं, गलत है")["saved"] is False
    assert tool(c, "save", call_id=call_id, confirmed="True", her_words="")["saved"] is False  # the model's word alone
    r = tool(c, "save", call_id=call_id, confirmed="True", her_words="हाँ सही है")
    assert r["saved"] and "बीपी ज़्यादा" in r["say"] and "(≥" not in r["say"]
    v = next(v for v in c.get("/api/visits").json() if v["engine"] == "call")
    assert v["fields"]["name"] == "Rina" and v["fields"]["hb_g_dl"] == 6.5
    assert {f["code"] for f in v["flags"]} >= {"high_bp", "severe_anaemia"}
    assert {"field": "name", "heard": "reena", "fixed": "Rina"} in c.get("/api/dictionary").json()  # spoken fix learned


def test_she_can_correct_anything_any_time_even_after_small_talk(c):
    call_id = start(c)
    tool(c, "listen", call_id=call_id, said="Sunita, BP 150 by 100, Hb 6.5")
    tool(c, "listen", call_id=call_id, said="aaj baarish bahut ho rahi hai")  # small talk must not rename her
    r = tool(c, "listen", call_id=call_id, said="bp 150 nahi 100 hai")  # "not 150, it's 100"
    assert r["fields"]["name"] == "Sunita" and r["fields"]["bp_systolic"] == 100
    assert r["say"].startswith("ठीक है, बीपी 100 बटा 100, बदल दिया।")
    for hb in ("Hb 7 nahi 8 hai", "nahi nahi Hb 9 hai"):  # as many times as she needs
        r = tool(c, "listen", call_id=call_id, said=hb)
    assert r["fields"]["hb_g_dl"] == 9
    assert tool(c, "listen", call_id=call_id, said="Sunita nahi Sunitha hai")["fields"]["name"] == "Sunitha"


def test_an_impossible_value_is_explained_not_ignored(c, monkeypatch):
    monkeypatch.setattr(calls, "ASK", {**calls.ASK, "anc": ["name", "hb_g_dl"]})
    call_id = start(c)
    tool(c, "listen", call_id=call_id, said="Kamla")
    r = tool(c, "listen", call_id=call_id, said="48")  # Hb can't be 48: say why and ask again, don't loop on "samjha nahi"
    assert "48" in r["problem"] and "नहीं हो सकता" in r["say"] and r["still_needed"] == ["हीमोग्लोबिन"]
    r = tool(c, "listen", call_id=call_id, said="9")
    assert r["fields"]["hb_g_dl"] == 9 and r["noted"] == "हीमोग्लोबिन 9" and r["problem"] == ""
    r = tool(c, "listen", call_id=call_id, said="Hb 48 hai")
    assert r["fields"]["hb_g_dl"] == 9 and r["problem"]  # the good value stays


def test_a_number_for_another_field_never_fills_the_question(c, monkeypatch):
    monkeypatch.setattr(calls, "ASK", {**calls.ASK, "anc": ["name", "age_years", "hb_g_dl"]})
    call_id = start(c)
    tool(c, "listen", call_id=call_id, said="Kamla")
    r = tool(c, "listen", call_id=call_id, said="Hb 48")  # asked her age; 48 belongs to Hb (and is impossible)
    assert "age_years" not in r["fields"] and r["problem"]


def test_a_unit_answer_goes_to_the_question_asked(c):
    c.headers["Authorization"] = "Bearer " + c.post("/api/demo-login", json={"role": "aww"}).json()["token"]
    call_id = start(c)
    tool(c, "listen", call_id=call_id, said="बच्चे का नाम ऋत्विक")
    assert tool(c, "listen", call_id=call_id, said="सीमा")["fields"]["mother_name"] == "सीमा"
    r = tool(c, "listen", call_id=call_id, said="उसकी उम्र 5 साल है")
    assert r["fields"]["age_months"] == 60 and r["noted"] == "उम्र 5 साल"
    tool(c, "listen", call_id=call_id, said="18 किलो है")
    r = tool(c, "listen", call_id=call_id, said="15 सेंटीमीटर")  # asked MUAC; "cm" alone parses as height
    assert r["fields"]["muac_cm"] == 15 and "height_cm" not in r["fields"] and r["problem"] == ""


def test_her_yes_through_listen_saves_once(c):
    call_id = start(c)
    r = tool(c, "listen", call_id=call_id, said="Reena, pati Ramesh, 6 mahine, BP 120 by 80, HB saade nau, wajan 48")
    assert r["complete"]
    r = tool(c, "listen", call_id=call_id, said="हाँ सही है, ये डैशबोर्ड पे दिखेगा ना?")
    assert r["saved"] and r["say"].startswith("सेव हो गया")
    assert tool(c, "save", call_id=call_id, confirmed="true", her_words="haan")["saved"]  # the agent saves again: no-op
    assert sum(v["engine"] == "call" and v["fields"]["name"] == "Reena" for v in c.get("/api/visits").json()) == 1


def test_a_spoken_swap_does_not_also_answer_the_question(c):
    c.headers["Authorization"] = "Bearer " + c.post("/api/demo-login", json={"role": "aww"}).json()["token"]
    call_id = start(c)
    tool(c, "listen", call_id=call_id, said="नाम सोनू, उम्र 2 साल")
    tool(c, "listen", call_id=call_id, said="वजन 12 किलो")
    r = tool(c, "listen", call_id=call_id, said="12 नहीं 11")  # asked MUAC next
    assert r["fields"]["name"] == "सोनू" and r["fields"]["weight_kg"] == 11 and "muac_cm" not in r["fields"]


def test_change_an_old_entry_keeps_history(c):
    call_id = start(c)
    r = tool(c, "find", call_id=call_id, name="कमला")  # seeded demo visit: age 17, Hb 7.6
    assert r["found"] and r["say"].startswith("कमला की पिछली एंट्री") and r["say"].endswith("क्या बदलना है?")
    tool(c, "listen", call_id=call_id, said="Hb saade nau")
    assert tool(c, "save", call_id=call_id, confirmed="true", her_words="haan")["saved"]
    rows = [v for v in c.get("/api/visits").json() if v["fields"].get("name") == "कमला"]
    assert len(rows) == 1 and rows[0]["fields"]["hb_g_dl"] == 9.5  # changed in place, not a second row
    with db.connect() as con:
        before, after = con.execute("SELECT before_json, after_json FROM visit_edits WHERE visit_id = ?",
                                    (rows[0]["id"],)).fetchone()
    assert json.loads(before)["hb_g_dl"] == 7.6 and json.loads(after)["hb_g_dl"] == 9.5
    assert tool(c, "find", call_id=call_id, name="Nobody")["found"] is False


def test_unknown_call_gets_a_spoken_answer(c):
    assert "दोबारा कॉल" in tool(c, "listen", call_id="ffffff", said="hello")["say"]


def test_review_findings_stay_fixed(c):
    call_id = start(c)
    r = tool(c, "listen", call_id=call_id, said="हाँ जी नमस्ते")  # a greeting is not her name
    assert "name" not in r.get("fields", {})
    tool(c, "listen", call_id=call_id, said="Sunita, pati Ramesh, 7 mahine, BP 120 by 80, Hb 11, wajan 80")
    assert tool(c, "listen", call_id=call_id, said="BP 80 nahi 90 hai")["fields"]["weight_kg"] == 80  # never the wrong field
    for no in ["सेव मत करो", "जी नही", "roko", "no ji"]:  # refusals never save
        assert not tool(c, "save", call_id=call_id, confirmed="true", her_words=no)["saved"], no
    r = tool(c, "find", call_id=call_id, name="कमला")  # an unsaved entry is never dropped or overwritten
    assert not r["found"] and "Sunita" in r["say"]
    assert tool(c, "save", call_id=call_id, confirmed="true", her_words="हाँ सही है")["saved"]
    tool(c, "listen", call_id=call_id, said="Pooja, pati Suresh")
    r = tool(c, "listen", call_id=call_id, said="2 minute rukiye, card dekhti hoon abhi")  # chat is not a value
    assert set(r["fields"]) == {"name", "husband_name"}
    r = c.post("/api/extract", json={"visit_type": "anc", "transcript": "रमेश", "expect": "husband_name", "fast": True}).json()
    assert r["fields"] == {"husband_name": "रमेश"} and "husband_name" not in r["missing"]  # the app's answer, same rule


def test_find_matches_any_script_and_asks_which_when_names_repeat(c):
    def visit(name, husband, month, day):
        c.post("/api/visits", json={"id": f"v-{name}-{month}-{day}", "visit_type": "anc", "recorded_at": f"2026-12-{day:02d}T10:00:00",
                                    "fields": {"name": name, "husband_name": husband, "months_pregnant": month}}).raise_for_status()
    visit("Anita", "Ramesh", 7, 10)
    visit("अनीता", "सुरेश", 4, 11)
    call_id = start(c)
    assert tool(c, "find", call_id=call_id, name="Kamla", pick="")["found"]  # seeded as कमला
    calls.CALLS[call_id].update(edit=None, fields={})
    r = tool(c, "find", call_id=call_id, name="अनीता जी", pick="")
    assert not r["found"] and len(r["choices"]) == 2 and "पति सुरेश" in r["say"] and "पति Ramesh" in r["say"]
    r = tool(c, "find", call_id=call_id, name="अनीता", pick="रमेश वाली")  # Anita, written in English letters
    assert r["found"] and calls.CALLS[call_id]["fields"]["months_pregnant"] == 7
    calls.CALLS[call_id].update(edit=None, fields={})
    assert tool(c, "find", call_id=call_id, name="Anita", pick="4 महीने वाली")["found"]
    assert calls.CALLS[call_id]["fields"]["husband_name"] == "सुरेश"
    calls.CALLS[call_id].update(edit=None, fields={})
    assert tool(c, "find", call_id=call_id, name="अनीता", pick="दूसरी")["found"]  # newest first, so the second is Ramesh's
    assert calls.CALLS[call_id]["fields"]["husband_name"] == "Ramesh"
    r = tool(c, "find", call_id=call_id, name="ज़ीनत", pick="")
    assert not r["found"] and "हाल की एंट्री" in r["say"] and "अनीता" in r["say"]


def test_due_list_on_the_call_and_the_supervisor_view(c):
    from datetime import date, timedelta
    late = (date.today() - timedelta(days=2)).isoformat()
    c.post("/api/visits", json={"id": "visit-due-1", "visit_type": "anc", "recorded_at": "2026-12-01T10:00:00",
                                "fields": {"name": "Sita", "husband_name": "Ram", "months_pregnant": 6, "next_visit": late}}).raise_for_status()
    c.post("/api/visits", json={"id": "visit-due-2", "visit_type": "anc", "recorded_at": "2026-12-02T10:00:00",  # her newer visit
                                "fields": {"name": "सीता", "husband_name": "राम", "months_pregnant": 6,
                                           "next_visit": (date.today() + timedelta(days=9)).isoformat()}}).raise_for_status()
    call_id = start(c)
    r = tool(c, "due", call_id=call_id)
    names = [d["name"] for d in r["due"]]
    assert "Sita" not in names and "सीता" not in names  # her newest visit isn't due yet, in either script
    assert "रीना" in names and "कमला" in names and r["say"].startswith("आज ")  # seeded: due today, 2 days late
    assert next(d for d in r["due"] if d["name"] == "कमला")["days_late"] == 2
    assert c.get("/api/supervisor").status_code == 403  # an ASHA can't see the whole village
    c.headers["Authorization"] = "Bearer " + c.post("/api/demo-login", json={"role": "anm"}).json()["token"]
    sup = c.get("/api/supervisor").json()
    assert sup["high_risk"] and all(any(f["level"] == "high" for f in r["flags"]) for r in sup["high_risk"])
    assert sup["overdue"] >= 1 and all(r["worker"] for r in sup["high_risk"])


def test_she_can_ask_for_a_report_on_the_call(c):
    call_id = start(c)
    r = tool(c, "report", call_id=call_id, ask="मेरी 2 महिलाओं के नाम बताओ")
    assert len(r["people"]) == 2 and r["say"].startswith("आपकी कुल ")  # seeded: रीना, पूजा, कमला
    r = tool(c, "report", call_id=call_id, ask="खतरे वाली कौन कौन हैं")
    assert r["people"] and all(":" in p for p in r["people"]) and "पूजा" not in " ".join(r["people"])  # पूजा is fine


def test_updating_an_old_entry_on_a_call_dates_it_today(c):
    from app import db
    from app.calls import _write
    with db.connect() as con:
        wid = con.execute("SELECT id FROM workers LIMIT 1").fetchone()["id"]
        con.execute("INSERT INTO visits (id, worker_id, visit_type, transcript, fields_json, flags_json, engine, recorded_at)"
                    " VALUES ('v-old-edit-1', ?, 'anc', '', ?, '[]', 'rules', '2026-11-28T10:00:00')",
                    (wid, json.dumps({"name": "रीना", "next_visit": "2026-12-05"}, ensure_ascii=False)))
    _write({"vt": "anc", "worker": {"id": wid}, "edit": "v-old-edit-1", "heard": {}, "said": []},
           {"name": "रीना", "weight_kg": 60, "next_visit": "2026-12-05"})
    with db.connect() as con:
        r = con.execute("SELECT fields_json, recorded_at FROM visits WHERE id = 'v-old-edit-1'").fetchone()
    assert r["recorded_at"][:10] >= "2026-12-13" and "next_visit" not in json.loads(r["fields_json"])  # seen today: not overdue


def test_pata_nahi_is_not_a_name():
    from app.calls import NOT_A_NAME
    assert NOT_A_NAME.search("पता") and NOT_A_NAME.search("pata nahi") and not NOT_A_NAME.search("पूजा")


def test_pata_nahi_for_a_required_name_asks_again(c):
    call_id = start(c, "98111 22334")
    tool(c, "listen", call_id=call_id, said="नई एंट्री")
    r = tool(c, "listen", call_id=call_id, said="Reena saat mahine ki hai")
    assert r["say"].endswith("अब पति का नाम बताइए।")
    for said in ("पता नहीं", "पति का नाम तो पता नहीं है जी"):  # short and long: neither saves "पता" as a name
        r = tool(c, "listen", call_id=call_id, said=said)
        assert "husband_name" not in r["fields"] and "पति का नाम ज़रूरी है, पूछकर बता दीजिए" in r["say"]


def test_local_call_qa_flow_english_and_save(c):
    r = c.post("/api/local-call/start", json={"visit_type": "anc", "lang": "en"})
    assert r.status_code == 200, r.text
    d = r.json()
    cid = d["call_id"]
    assert d["ask"] == "name" and "woman's name" in d["question"].lower()

    r = c.post("/api/local-call/reply", json={"call_id": cid, "said": "Sunita"}).json()
    assert r["fields"]["name"] == "Sunita" and r["ask"] == "husband_name"

    r = c.post("/api/local-call/reply", json={"call_id": cid, "said": "Ramesh"}).json()
    assert r["fields"]["husband_name"] == "Ramesh" and r["ask"] == "months_pregnant"

    # Skip a required field should refuse and ask again
    r = c.post("/api/local-call/reply", json={"call_id": cid, "skip": True}).json()
    assert r["ask"] == "months_pregnant" and "required" in r["problem"].lower()

    # Multi-field answer fills remaining values at once
    r = c.post("/api/local-call/reply", json={"call_id": cid, "said": "7 months, BP 150 by 100, Hb 6.5"}).json()
    assert r["fields"]["months_pregnant"] == 7 and r["fields"]["bp_systolic"] == 150 and r["fields"]["hb_g_dl"] == 6.5
    assert r["ask"] == "weight_kg"

    # Skipping optional weight moves to read-back confirmation
    r = c.post("/api/local-call/reply", json={"call_id": cid, "skip": True}).json()
    assert r["complete"] is True and r["confirming"] is True and "150/100" in r["question"]

    # Saying "no" does not save
    r = c.post("/api/local-call/reply", json={"call_id": cid, "said": "no wait"}).json()
    assert r["saved"] is False

    # Saying "yes" saves the visit and flags high risk
    r = c.post("/api/local-call/reply", json={"call_id": cid, "said": "yes save"}).json()
    assert r["saved"] is True and r["visit"]["id"] and "Alert" in r["say"]


def test_local_call_qa_flow_hindi_and_end(c):
    r = c.post("/api/local-call/start", json={"visit_type": "child", "lang": "hi"})
    assert r.status_code == 200, r.text
    d = r.json()
    cid = d["call_id"]
    assert d["ask"] == "name" and "बच्चे का नाम" in d["question"]
    r = c.post("/api/local-call/reply", json={"call_id": cid, "said": "आरव"}).json()
    assert r["fields"]["name"] == "आरव" and r["ask"] == "mother_name"
    assert c.post("/api/local-call/end", json={"call_id": cid}).status_code == 200
    assert c.post("/api/local-call/reply", json={"call_id": cid, "said": "सीमा"}).status_code == 404
