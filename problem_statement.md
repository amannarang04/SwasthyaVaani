# Problem Statement: BoloRegister

**Theme:** Healthcare access
**One line:** India's 23.7 lakh frontline health and nutrition workers spend hours a day typing and re-copying visit data into paper registers and phone apps. BoloRegister lets them say the visit once, in their own language, and get the register row filled, checked and risk-flagged.

---

## 1. Who this is for

| User | How many | What they record |
|---|---|---|
| **ASHA** (Accredited Social Health Activist), the village health worker under NHM | **10.40 lakh** (31 Dec 2025, [PIB](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2312619&lang=1&reg=48)) | Pregnancy (ANC) visits, newborn visits, immunisation, TB, NCD screening, and more |
| **Anganwadi worker (AWW)**, the nutrition and early-childhood worker under ICDS | **13.31 lakh** in position (31 Jul 2026, [PIB](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2299409)) | Child growth (weight, height, MUAC), take-home rations, pregnant women, attendance |

Together they serve hundreds of millions of people. ICDS alone serves **8.94 crore** beneficiaries ([PIB](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2299409)).

**Typical user (persona):** Sunita is an ASHA in rural Uttar Pradesh, about 40 years old, educated to Class 8–10. She uses a low-end Android phone, often her own or a shared one. She keeps four paper diaries and several government apps. She sends WhatsApp voice notes, but avoids typing in Hindi. She is paid per task, so a lost entry means a lost incentive.

---

## 2. The problem today

### 2.1 The same visit gets written down three to five times

- *"Now we do everything twice — once online, and again on paper."* (Netradipa Patil, ASHA, Maharashtra, [New Lines, Mar 2026](https://newlinesmag.com/reportage/indias-digital-health-push-is-overworking-its-front-line-women/))
- *"The entry of a single name has to be done in five registers."* (ASHA, Maharashtra, [Furtado et al. 2025](https://pmc.ncbi.nlm.nih.gov/articles/PMC11979585/))
- One ASHA juggles **seven apps** plus WhatsApp groups, Google Sheets and Excel files (New Lines, one worker's account).
- Anganwadi workers keep **9 registers** (16 in Tamil Nadu). Only **66 of 780 districts** have dropped all of them ([Scroll, May 2026](https://scroll.in/article/1092864/apps-were-meant-to-streamline-anganwadi-data-but-theyre-depriving-some-workers-of-benefits)). So digital entry has been added on top of paper, not instead of it.

### 2.2 Data entry eats the time meant for care

- Community health workers spend an estimated **50 million hours a month** on data collection across 40+ information systems ([Khushi Baby, via Yale SPH, Aug 2025](https://ysph.yale.edu/news-article/khushi-baby-looks-ahead-after-a-decade-of-impact-in-india/)).
- ASHAs spend **8–10+ hours a week** on reporting and registers alone, in a role designed for 10–15 hours a week ([RTH Resources, 2024](https://rthresources.in/conversations-on-health-policy/the-asha-program-in-times-of-universal-health-coverage-old-tensions-in-a-new-context/)).
- Anganwadi workers spend **51 minutes a day** on paper registers, and **83%** exceed the 30 minutes the ministry expects ([BMC Health Services Research, n=554](https://pmc.ncbi.nlm.nih.gov/articles/PMC7722292/)).
- Facial-recognition steps add up to **3 hours a day** for many Anganwadi workers ([Decode, n=163, Mar 2026](https://www.decodeinternet.in/decode/indias-facial-recognition-drive-on-hungry-children-is-erasing-them-30906)).
- *"The net result is that I never get to see the children in the Anganwadi Centre."* (AWW, Chhattisgarh, Scroll)

### 2.3 The apps fail where the workers are

- **66.8%** of Anganwadi workers face network failures on Poshan Tracker, and **31.5%** report beneficiaries excluded after failed e-KYC (Right to Food Campaign survey of 185 centres in 8 states, [reported by Decode, Nov 2026](https://www.decodeinternet.in/decode-explains/one-in-three-anganwadi-workers-report-exclusions-due-to-failed-e-kyc-survey-finds-32514)).
- Poshan Tracker keeps only **3 days** of data offline and locks data entry from **10 pm to 7 am** ([MoWCD letter](https://wcd.gov.in/documents/uploaded/letter-updation%20and%20developments%20in%20Poshan%20Tracker%20Application%20and%20Dashboard%20enhancements-reg.pdf)). Odisha workers report staying until 10 pm to finish uploads ([OdishaTV, 23 Nov 2026](https://odishatv.in/odisha/odisha-anganwadi-workers-protest-in-bhubaneswar-demand-govt-employee-status-and-salary-hike-12834581)).
- The health-ID app *"logs off every 15 minutes… There's no save option, so once the app logs off, we need to restart all over again"* (Patil, New Lines).

### 2.4 Typing in Hindi is the bottleneck, so families do the entry

- In a Rajasthan field study, ASHAs sent **470 voice notes** but only **251 typed messages**, and said Hindi "half letters" (conjuncts) are hard to type ([ASHABot, CHI 2025](https://doi.org/10.48550/arxiv.2409.10913)).
- Field researchers report ASHAs who *"never typed anything on their phones"* and used voice dictation or WhatsApp voice notes instead ([George Institute, 2025](https://www.georgeinstitute.org/news-and-media/news/building-ai-solutions-based-on-essential-needs-not-just-hype-part-2)).
- Sons, husbands or daughters often do the data entry for them (Scroll, New Lines, [Wadhwani AI](https://www.wadhwaniai.org/decoding-user-competence-for-health-vaani-through-persona-mapping/)). Of six AWWs met in one Chhattisgarh block, only one used the app herself. That is a usability failure and a privacy problem.

### 2.5 Risk signals get lost in the paperwork

A visit note like "BP 150/100, Hb 6.5, swelling on the face" contains three referral triggers: hypertension, severe anaemia, and a danger sign. On paper, nobody checks the combination until the ANM or supervisor reviews the register, sometimes weeks later. One supervisor can cover up to 92 centres against a norm of 25 (Scroll, West Bengal).

---

## 3. Why voice

The worker already *says* the visit out loud, to the family, to herself, or into a WhatsApp voice note to her supervisor. The task we replace is typing it into a form. Voice fits because:

1. Speaking a 15-second sentence is faster than filling 12 fields on a small screen, especially in Devanagari.
2. Workers already prefer voice notes to typing (ASHABot study above).
3. Workers naturally speak in Hinglish ("BP 120 by 80, wajan 58, TT 2 lag gaya"). Voice handles that better than any Hindi keyboard.
4. It brings the worker herself back into the loop, instead of a family member.

---

## 4. What already exists, and the gap

| Existing tool | What it does | What it does not do |
|---|---|---|
| Poshan Tracker (MoWCD) | National AWW app: growth, rations, attendance | No voice entry. 3-day offline limit. No public API |
| State ASHA apps, Ni-kshay, RCH portal | One programme or one state each | Add to the app count. No voice entry |
| Khushi Baby CHIP | Offline platform for 85,000 health workers in Rajasthan | Tap-and-form entry. Paused its LLM assistant over reliability |
| ASHABot, Wadhwani HealthVaani | Voice and text **question answering** for workers | Do not record visits or fill registers |
| ARMMAN FormBharo | Voice agent that fills a form over a **phone call with mothers** | Not a worker's register |
| Bhashini voice documentation | Clinical notes for **doctors** at AIIMS and JIPMER | No ASHA or AWW pilot found |

Sources and details: [research/evidence.md §3](research/evidence.md).

**Gap:** existing apps make workers type into forms, and existing voice AI only answers questions. We found no deployed tool that listens to a visit in Hinglish, fills the register row, flags risks, works offline, and exports the paper register that 714 of 780 districts still keep. (We searched news, NGO, government and research sources through Nov 2026; a private pilot may exist.)

---

## 5. What we are building in Round 2

**One core flow, end to end:**

> The worker taps the mic and says the visit → the app shows the transcript → it fills the register fields → it flags risks (high BP, anaemia, danger signs, malnutrition) → she corrects anything wrong → she saves, even offline → the visit appears in her register, which she can print or export as CSV.

Two register types, chosen because they are the most common and the most risk-sensitive:

1. **ASHA antenatal (ANC) home visit:** name, husband's name, age, month of pregnancy, weight, BP, Hb, urine albumin, Td dose, IFA and calcium tablets, danger signs, next visit date.
2. **Anganwadi child growth visit:** child's name, mother's name, sex, age, weight, height, MUAC, oedema, take-home ration, next visit date.

Risk rules come from MoHFW, MoWCD and WHO guidelines (BP ≥140/90, Hb <11/<7/<5, pre-eclampsia, WHO weight-for-age −2/−3 SD, MUAC <11.5/<12.5 cm, bilateral oedema). Sources: [research/domain.md](research/domain.md).

**Languages:** the app opens in English, and the worker can switch the screens and the speech to Hindi, Bengali, Marathi, Gujarati, Punjabi, Tamil, Telugu, Kannada or Malayalam. English health words (BP, weight, kg) can be mixed into any of them, as workers do.

**Out of scope for Round 2:** syncing into Poshan Tracker or Ni-kshay (no public API), supervisor dashboards, ABDM integration, Odia, Assamese, Urdu and dialects such as Bhojpuri, and storing audio.

---

## 6. How we will know it works

| Metric | Prototype result | Pilot target |
|---|---|---|
| Field accuracy of the keyless parser | **98.2%** (112/114 fields) on 25 Hindi/Hinglish visit notes written by a separate research pass. It scored 84.8% before we fixed the general patterns those notes exposed, so treat 98.2% as optimistic. | ≥95% on real worker speech, after correction |
| Languages the parser understands | **10** (English + 9 Indian languages); all 126 test sentences, including every example shown in the app, parse to the expected fields. The sentences and word lists were written by AI, not taken from real workers. | Native-speaker review, then ≥90% on recorded speech per language |
| Time to record one visit | 15–30 s of speech plus review | Under 1 minute, against several minutes typing |
| Entries made by the worker herself, not a relative | Not measured | Increase over baseline |
| High-risk cases flagged at the visit | Every rule above fires at save time | 100% of rule-matching visits flagged |
| Concurrent users on one small server | **200 users, 0 errors, p95 under 6 ms** (load test in [architecture.md](architecture.md)) | One district on one box |

---

## 7. Assumptions, dependencies and risks

- **Speech recognition quality.** The keyless path uses the browser's speech recognition (Chrome sends audio to Google's service). Rural accents and noise will cause errors. Every value stays editable before saving, and the app never auto-submits. A separate study (FormBharo) saw form completion drop by up to about 41 points on real speech, so field testing is essential.
- **ASHAs often read BP and Hb off the woman's MCP card** rather than measuring them; the ANM measures. The app records what the worker says either way.
- **No government API.** We position BoloRegister as replacing the paper diary and producing the register page, not as syncing into Poshan Tracker. Any write access would come through a state government, which is how Poshan Tracker's API is already shared with 10 states.
- **"App number eight."** Workers already have too many apps. The tool must replace paper, not add work: one screen, voice first.
- **Data protection.** The DPDP Rules' main duties apply from 13 May 2027. We keep no audio, store only the fields, and keep data per worker. Whether ASHAs and AWWs fall under the Act's healthcare or childcare exemptions needs legal advice.
- **No surveillance features.** No GPS, no attendance tracking, no face recognition. These caused protests and court cases.

---

## 8. Launch plan

1. **Now to 3 months: shadow mode.** The app writes nothing into government systems. It produces the printable register page and CSV, so no API is needed.
2. **Pilot with an NGO partner in one block:** 20–50 ASHAs or AWWs, through an NGO with district permission (the Khushi Baby and ASHABot model). Measure minutes per entry, error rate against paper, and who does the entry.
3. **District sign-off:** present results to the District Health Society or ICDS District Programme Officer, and ask for the printout to be accepted as the register.
4. **State budget line:** propose it in the next NHM Programme Implementation Plan. Large Hindi-belt ASHA cadres: UP (1.67 lakh), Bihar (90,000), Chhattisgarh (72,000), MP (69,000), Rajasthan (53,000) ([NHSRC](https://www.nhsrcindia.org/asha-map-table)).
5. **Later:** state API access, ABDM certification, more registers (newborn visits, immunisation), and on-device speech for fully offline use.

Full evidence, quotes, and buyer analysis: [research/evidence.md](research/evidence.md).
