#!/usr/bin/env python3
"""Bygger ett bibliotekspaket ur den språkneutrala mastern plus en språkfil.

  index <språk>   bygger ordboksindexet ur kaikki-<språk>.jsonl (en gång, ~20 s)
  kolla <språk>   torrkörning: listar allt som avviker, skriver ingenting
  visa  <språk>   skriver ut korten som de blir (framsida | svenska | böjning), för granskning
  bygg  <språk>   skriver data/bibliotek/<paket-id>.json och uppdaterar index.json

Källor (data/bibliotek/):
  master/<lektion>.txt    id;svenska;engelska nyckelord;prio;klass     (alla språk)
  <språk>/<lektion>.txt   id;ord;svenska (bara när masterns ska bytas)  (kärnrader)
                          id;-          språket har inget eget ord för raden – inget kort
                          +;ord;svenska;prio[;klass]                   (lokala ord)
  <språk>/paket.json      id, namn, beskrivning, ikon

Börjar masterns svenska med § (landet, språket) MÅSTE språkfilen ge sin egen svenska.

Lektionerna hamnar i paketet i filnamnsordning – därav sifferprefixen (01-…, 02-…).
Klass i mastern: s substantiv · m massord (substantiv utan plural: es/fr/it/de visar
ingen böjning) · v verb · a adjektiv · f fras/flerordsuttryck ·
o övrigt (adverb, pronomen, räkneord, småord: kollas mot ordboken men får ingen form).
Egen uppgift efter ordet i språkfilen: (m) (f) (n) (pl.) genus/numerus · {böjning}
ersätter ordbokens · {-} ingen böjning alls.

Samma princip som ro-former.py: modellen väljer ordet, ordboken bestämmer formerna.
Skriptet lägger själv på genusmarkör och verbformer ur Wiktionary (kaikki.org,
CC BY-SA 4.0) och kontrollerar att ordet finns och betyder det mastern säger.

STOPPAR bygget:  kärn-id utan översättning · okänt id · dubblerad framsida ·
                 verb som saknas i ordboken (formerna går då inte att fylla i)
VARNAR bara:     ord som saknas i ordboken · betydelsen matchar inte nyckelorden ·
                 okänt ord inuti en fras

Paketen bär ALDRIG minnesregel. Det fältet är inlärarens eget knep för att minnas
ordet, inte en plats för förklaringar – en rad med ett extra fält stoppar bygget.
Behöver ett ord förklaras hör det hemma i den svenska översättningen.

Språkregler:
  uk           genusmarkör läggs på av skriptet, verb får presens + aspektpar
  es fr it de  substantiv skrivs MED bestämd artikel i språkfilen ("la mesa", "der Tisch",
               "l'eau (f)", "el agua (f)", "die Eltern (pl.)"); skriptet kontrollerar
               artikeln mot ordbokens genus och fyller i plural, verbens temaformer och
               adjektivens former. En egen {böjning} i språkfilen vinner alltid.
Dumpen ligger i gnugga/scripts/raw/ (ej i git), bredvid rumänskans.
"""
import glob, json, os, re, sys, unicodedata

ROT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIB = os.path.join(ROT, "data", "bibliotek")
RAW = os.path.join(ROT, "..", "gnugga", "scripts", "raw")
GEN = {"masculine": "m", "feminine": "f", "neuter": "n"}
POS = {"s": {"noun", "name"}, "v": {"verb"}, "a": {"adj", "verb"}}

def die(m): print("FEL: " + m, file=sys.stderr); sys.exit(1)
def ren(s): return (s or "").replace("́", "").strip()   # betoningstecknet bort
def rader(p):
    for nr, r in enumerate(open(p, encoding="utf-8"), 1):
        r = r.rstrip("\n")
        if r.strip() and not r.startswith("#"):
            yield nr, [f.strip() for f in r.split(";")]

# ---------- ordboksindex ----------
ARTIKEL = {"es": {"el": "m", "la": "f", "los": "p", "las": "p"},
           "fr": {"le": "m", "la": "f", "l'": "?", "les": "p"},
           "it": {"il": "m", "lo": "m", "la": "f", "l'": "?", "i": "p", "gli": "p", "le": "p"},
           "de": {"der": "m", "die": "f", "das": "n"}}

# Spanska feminina ord på betonat a- tar el i singular.
EL_FEMININ = set("agua águila ala alba alga alma ama ancla ansia arca área arma arpa asa asma aspa aula aura ave haba habla hacha hada hambre".split())

def utan_accent(s, behall_sista=False):
    """Italienskans ordbok markerar betoning (vàdo, andàto) som inte skrivs ut."""
    ut = []
    for ord_ in s.split(" "):
        slut = ord_[-1:] if behall_sista else ""
        kropp = ord_[:-1] if behall_sista else ord_
        kropp = "".join(c for c in unicodedata.normalize("NFD", kropp) if c not in "\u0300\u0301")
        ut.append(unicodedata.normalize("NFC", kropp) + slut)
    return " ".join(ut)

def huvudformer(lang, pos, d, fs):
    """De former korten behöver: genus + plural, verbens temaformer, adjektivens former."""
    def en(*krav, exakt=False):
        for f in fs:
            t, v = f.get("tags", []), ren(f.get("form"))
            if not v or v == "-" or any(x.startswith("error") for x in t): continue
            if sorted(t) == sorted(krav) if exakt else all(k in t for k in krav): return v
        return ""
    e = {}
    if pos == "noun":
        a1 = str(((d.get("head_templates") or [{}])[0].get("args") or {}).get("1", "")).split(",")[0].replace("bysense", "")
        g = "".join(c for c in "mfn" if c in a1.split("-")[0])
        if not g:
            taggar = {t for s in d.get("senses", []) for t in s.get("tags", [])}
            g = "".join(GEN[t] for t in ("masculine", "feminine", "neuter") if t in taggar)
        e["g"] = g
        sinnen = d.get("senses", [])
        fast = bool(sinnen) and all("invariable" in s.get("tags", []) for s in sinnen)
        pl = {"": ren(d.get("word")) if fast else en("plural", exakt=True),
              "m": en("masculine", "plural", exakt=True), "f": en("feminine", "plural", exakt=True)}
        e["pl"] = {k: (utan_accent(x, True) if lang == "it" else x) for k, x in pl.items() if x}
    elif pos == "verb":
        sinnen = d.get("senses", [])
        if lang == "it" and sinnen and "impersonal" in sinnen[0].get("tags", []): return e      # piovere: ordboken ger "piovo"
        v = {"part": en("participle", "past", exakt=True)}
        if lang == "de":
            v.update(p3=en("present", "singular", "third-person", exakt=True), past=en("past", exakt=True))
        else:
            v.update(p1=en("first-person", "indicative", "present", "singular"),
                     p3=en("third-person", "indicative", "present", "singular"),
                     p1pl=en("first-person", "indicative", "present", "plural"),
                     pret1=en("first-person", "indicative", "preterite", "singular"))
        if lang == "fr":
            v["aux"] = list(dict.fromkeys(ren(f["form"]).split(" ")[0] for f in fs if sorted(f.get("tags", [])) == ["infinitive", "multiword-construction"]))
        else:
            v["aux"] = list(dict.fromkeys(a for f in fs if "auxiliary" in f.get("tags", []) and (lang == "it" or f["tags"] == ["auxiliary"])
                                          for a in utan_accent(ren(f["form"])).split(" or ")))
        if lang == "it": v = {k: (utan_accent(x) if isinstance(x, str) else x) for k, x in v.items()}
        e["v"] = {k: x for k, x in v.items() if x}
    elif pos == "adj":
        a = {"f": en("feminine", exakt=True), "mpl": en("masculine", "plural", exakt=True), "fpl": en("feminine", "plural", exakt=True),
             "pl": en("plural", exakt=True) or en("feminine", "masculine", "plural", exakt=True)}
        if lang == "it": a = {k: utan_accent(x, True) for k, x in a.items()}
        e["a"] = {k: x for k, x in a.items() if x and " " not in x}
    return e

def cmd_index_artikel(lang, dump):
    lemman, former = {}, set()
    for rad in open(dump, encoding="utf-8"):
        d = json.loads(rad)
        ord_, pos, fs = ren(d.get("word")), d.get("pos"), d.get("forms") or []
        if not ord_: continue
        former.add(ord_.lower())
        for f in fs:
            v = ren(f.get("form"))
            if v and " " not in v and v != "-" and not any(t.startswith("error") or t.endswith("-template") or t == "table-tags" for t in f.get("tags", [])):
                former.add(v.lower())
                if lang == "it": former.add(utan_accent(v, True).lower())
        sinnen = d.get("senses", [])
        if sinnen and all(s.get("form_of") for s in sinnen): continue      # ren böjningsform: räcker att den finns i former
        e = {"pos": pos, "gloss": " | ".join(g for s in sinnen for g in s.get("glosses", [])).lower()[:600]}
        e.update(huvudformer(lang, pos, d, fs))
        lemman.setdefault(ord_, []).append(e)
    return lemman, former

def cmd_index(lang):
    dump = os.path.join(RAW, f"kaikki-{lang}.jsonl")
    if not os.path.exists(dump): die(f"hittar inte {dump}")
    if lang in ARTIKEL: lemman, former = cmd_index_artikel(lang, dump)
    else: lemman, former = cmd_index_uk(dump)
    ut = os.path.join(RAW, f"{lang}-index.json")
    json.dump({"lemman": lemman, "former": sorted(former)}, open(ut, "w", encoding="utf-8"), ensure_ascii=False)
    print(f"{len(lemman)} uppslagsord, {len(former)} former → {ut}")

def cmd_index_uk(dump):
    lemman, former = {}, set()
    for rad in open(dump, encoding="utf-8"):
        d = json.loads(rad)
        ord_, pos, fs = ren(d.get("word")), d.get("pos"), d.get("forms") or []
        if not ord_: continue
        former.add(ord_.lower())
        for f in fs:
            v = ren(f.get("form"))
            if v and " " not in v and v != "-" and not any(t.startswith("error") for t in f.get("tags", [])):
                former.add(v.lower())
        e = {"pos": pos, "gloss": " | ".join(g for s in d.get("senses", []) for g in s.get("glosses", [])).lower()}
        huvud = " ".join(h.get("expansion", "") for h in d.get("head_templates", []))
        kanon = next((f.get("tags", []) for f in fs if "canonical" in f.get("tags", [])), [])
        if pos == "noun":
            m = re.search(r"\)\s+([mfn])\b", huvud)      # "• (zlit) m inan" när taggen saknas
            e["g"] = next((GEN[t] for t in kanon if t in GEN), m.group(1) if m else "")
            e["obojl"] = "indeclinable" in huvud
        if pos == "verb":
            perf = "perfective" in kanon
            e["asp"] = "pf" if perf else "impf"
            e["par"] = [ren(f["form"]) for f in fs
                        if f.get("tags") in (["imperfective"], ["perfective"])]
            tid = "future" if perf else "present"
            def form(*krav):
                return next((ren(f["form"]) for f in fs if " " not in f.get("form", " ")
                             and tid in f.get("tags", []) and all(k in f["tags"] for k in krav)), "")
            e["pres"] = [form("first-person", "singular"), form("second-person", "singular"),
                         form("third-person", "plural")]
        lemman.setdefault(ord_, []).append(e)
    return lemman, former

def ordbok(lang):
    p = os.path.join(RAW, f"{lang}-index.json")
    if not os.path.exists(p): die(f"inget index – kör: bygg-paket.py index {lang}")
    j = json.load(open(p, encoding="utf-8"))
    return j["lemman"], set(j["former"])

# ---------- språkregler ----------
def uk_genus(ord_, e):
    """Markör bara där ändelsen inte avslöjar genus – samma vana som korten redan har."""
    g, sist = e.get("g", ""), ord_[-1].lower()
    if not g: return ""
    if e.get("obojl"): return g
    # Pluralformer (люди, двері, кросівки) har inget genus att visa – ändelsen säger "plural".
    if sist in "иії" or re.search(r"(plural|singular) of|inflection of", e.get("gloss", "")): return ""
    if sist == "ь": return g
    if g == "f" and sist not in "ая": return g
    if g == "n" and sist not in "ое": return g
    if g == "m" and sist in "аяое": return g
    return ""

def uk_verb(e):
    if not all(e.get("pres") or [""]): return ""
    par = e.get("par") or []
    etikett = "perf." if e["asp"] == "impf" else "imperf."
    return ", ".join(e["pres"]) + (f" · {etikett} {par[0]}" if par else "")

# ---------- es, fr, it, de: artikeln står i språkfilen, ordboken kontrollerar och böjer ----------
def glosa(p, poster_, ord_, stam, varn):
    if p["en"] and poster_ and not any(k in e["gloss"] for e in poster_ for k in p["en"]):
        varn.append(f"{stam}: '{ord_}' ({p['sv']}) – ordboken säger: {poster_[0]['gloss'][:90]}")

def okanda(ord_, lemman, former, stam, varn):
    """Varnar för ord i en fras som ordboken inte känner. l'eau, un'amica, j'ai delas vid apostrofen."""
    def finns(t): return t.lower() in former or t in lemman
    for t in re.findall(r"[^\W\d_]+(?:'[^\W\d_]+)*", ord_):
        if finns(t): continue
        delar = t.split("'")
        if len(delar) > 1 and finns(delar[-1]) and all(finns(d + "'") or any(finns(d + v) for v in "eaoi") for d in delar[:-1]): continue
        varn.append(f"{stam}: '{t}' i \"{ord_}\" finns inte i ordboken")

def dela_artikel(lang, ord_):
    for a in sorted(ARTIKEL[lang], key=len, reverse=True):
        if a.endswith("'") and ord_.startswith(a): return a, ord_[len(a):]
        if ord_.startswith(a + " "): return a, ord_[len(a) + 1:]
    return "", ord_

def substantiv(lang, p, ord_, mark, lemman, former, stam, fel, varn):
    front = ord_ + (f" ({mark})" if mark else "")
    art, kärna = dela_artikel(lang, ord_)
    def poster(o): return [e for e in lemman.get(o, []) if e["pos"] in POS["s"]]
    if ", " in ord_ and not mark:                     # par: "el español, la española"
        okanda(ord_, lemman, former, stam, varn); return front, ""
    if not art:
        if mark: fel.append(f"{stam}: '{front}' – markör utan artikel")
        if any(e["pos"] == "noun" for e in lemman.get(ord_, [])): varn.append(f"{stam}: '{ord_}' ({p['sv']}) är ett substantiv utan artikel")
        elif ord_ not in lemman: okanda(ord_, lemman, former, stam, varn) if " " in ord_ else varn.append(f"{stam}: '{ord_}' ({p['sv']}) finns inte i ordboken")
        glosa(p, lemman.get(ord_, []), ord_, stam, varn)
        return front, ""
    if ARTIKEL[lang][art] == "p" or "pl." in mark:
        if lang == "de" and art != "die": fel.append(f"{stam}: '{front}' – plural heter die")
        if not poster(kärna): okanda(kärna, lemman, former, stam, varn)
        else: glosa(p, poster(kärna), kärna, stam, varn)
        return front, ""
    g = ARTIKEL[lang][art]
    if g == "?":
        if mark not in ("m", "f"): fel.append(f"{stam}: '{front}' – l' visar inte genus, skriv (m) eller (f) efter ordet"); return front, ""
        g = mark
    elif mark == "f" and lang == "es" and art == "el": g = "f"          # el agua (f)
    elif lang == "es" and art == "la" and kärna in EL_FEMININ:
        fel.append(f"{stam}: '{front}' – heter el {kärna} (f)"); return front, ""
    elif mark: fel.append(f"{stam}: '{front}' – artikeln visar redan genus, ta bort markören"); return front, ""
    subst = poster(kärna)
    if not subst:
        if " " in kärna or "-" in kärna:
            okanda(kärna, lemman, former, stam, varn)
            huvud = [e for e in poster(re.split(r"[\s-]", kärna)[0]) if e.get("g")]
            if lang != "de" and huvud and not any(g in e["g"] for e in huvud):
                varn.append(f"{stam}: '{front}' – huvudordet är ({huvud[0]['g']}) i ordboken")
        else:
            # Tyska sammansättningar: sista ledet bestämmer genus (die Bordkarte ← die Karte).
            led = next((kärna[i:].capitalize() for i in range(1, len(kärna) - 2) if poster(kärna[i:].capitalize())), "") if lang == "de" else ""
            if led and not any(g in e.get("g", "") for e in poster(led)):
                varn.append(f"{stam}: '{front}' ({p['sv']}) finns inte i ordboken, och sista ledet {led} är ({poster(led)[0].get('g', '')})")
            else: varn.append(f"{stam}: '{kärna}' ({p['sv']}) finns inte i ordboken" + (f" – genus stämmer med {led}" if led else ""))
        return front, ""
    glosa(p, subst, kärna, stam, varn)
    subst = [e for e in subst if any(k in e["gloss"] for k in p["en"])] or subst      # homografer: el/la capital
    med_g = [e for e in subst if e.get("g")]
    if med_g and not any(g in e["g"] for e in med_g):
        fel.append(f"{stam}: '{front}' ({p['sv']}) är ({'/'.join(sorted({e['g'] for e in med_g}))}) i ordboken"); return front, ""
    if p.get("mass"): return front, ""      # massord (klass m): ingen plural att visa
    pl = next((e["pl"].get(g) or e["pl"].get("") for e in subst if g in e.get("g", "") and (e["pl"].get(g) or e["pl"].get(""))), "")
    if not pl: return front, ""
    if lang == "es": return front, f"{'un' if art == 'el' else 'una'} {kärna}, dos {pl}"
    if lang == "fr": return front, f"{'un' if g == 'm' else 'une'} {kärna}, des {pl}"
    if lang == "it": return front, {"il": "un ", "lo": "uno ", "la": "una "}.get(art, "un " if g == "m" else "un'") + f"{kärna}, due {pl}"
    return front, f"{art} {kärna}, die {pl}"

HJALPVERB = {"de": ("sein", "haben"), "fr": ("être", "avoir"), "it": ("essere", "avere")}

def reflexiv(lang, ord_, lemman):
    """levantarse → levantar, alzarsi → alzare, se lever → lever, sich setzen → setzen."""
    bas = ""
    if lang == "es" and ord_.endswith("se"): bas = ord_[:-2]
    elif lang == "it" and ord_.endswith("si"): bas = ord_[:-2] + "e"
    elif lang == "fr" and re.match(r"^(se |s')\S+$", ord_): bas = ord_[2:].strip() if ord_.startswith("s'") else ord_[3:]
    elif lang == "de" and re.match(r"^sich \S+$", ord_): bas = ord_[5:]
    return bas if bas and any(e["pos"] == "verb" for e in lemman.get(bas, [])) else ""

def verbform(lang, e, refl, hj=""):
    v = e.get("v") or {}
    aux = hj or (v.get("aux") or [""])[0]
    if lang != "es" and len(v.get("aux") or []) > 1 and not hj and not refl: return ""      # språkfilen väljer hjälpverb
    har = lambda *k: all(v.get(x) for x in k)
    if lang == "es" and har("p1", "p3", "pret1", "part"):
        me, se = ("me ", "se ") if refl else ("", "")
        return f"{me}{v['p1']}, {se}{v['p3']} · {me}{v['pret1']} · {v['part']}"
    if lang == "fr" and har("p1", "p1pl", "part"):
        stum = re.match(r"^[aeiouyâêîôûéèëïœh]", v["p1"]) and not re.match(r"^(hais|heurte|hurle|hausse|hoche)", v["p1"])
        if refl: return f"je {'m’' if stum else 'me '}{v['p1']}, nous nous {v['p1pl']} · je me suis {v['part']}".replace("’", "'")
        return f"{'j’' if stum else 'je '}{v['p1']}, nous {v['p1pl']} · {'je suis' if aux == 'être' else 'j’ai'} {v['part']}".replace("’", "'")
    if lang == "it" and har("p1", "p1pl", "part"):
        if refl: return f"mi {v['p1']}, ci {v['p1pl']} · mi sono {v['part']}"
        return f"{v['p1']}, {v['p1pl']} · {'sono' if aux == 'essere' else 'ho'} {v['part']}"
    if lang == "de" and har("p3", "past", "part"):
        hj = "ist" if aux == "sein" else "hat"
        if refl:
            sich = lambda x: " ".join(x.split(" ")[:1] + ["sich"] + x.split(" ")[1:])
            return f"{sich(v['p3'])} · {sich(v['past'])} · hat sich {v['part']}"
        return f"{v['p3']} · {v['past']} · {hj} {v['part']}"
    return ""

def adjform(ord_, e):
    a = e.get("a") or {}
    if a.get("f") and a.get("mpl") and a.get("fpl"): return f"{ord_}, {a['f']}, {a['mpl']}, {a['fpl']}"
    if a.get("pl") and not a.get("f"): return f"{ord_}, {a['pl']}"
    return ""

def artikelkort(lang, p, ord_, mark, egen_form, lemman, former, stam, fel, varn):
    """Framsida och böjning för ett kort på es/fr/it/de."""
    if "’" in ord_ or "ʼ" in ord_: fel.append(f"{stam}: '{ord_}' – skriv rak apostrof (')")
    kl = p["kl"]
    if kl == "s" or (mark and dela_artikel(lang, ord_)[0]):      # markör på ett ord med artikel: substantiv, vad mastern än säger
        front, form = substantiv(lang, p, ord_, mark, lemman, former, stam, fel, varn)
        return front, "" if egen_form == "-" else egen_form or form
    if mark: fel.append(f"{stam}: '{ord_} ({mark})' – markör hör bara hemma på substantiv")
    if kl == "v":
        bas = reflexiv(lang, ord_, lemman)
        verb = [e for e in lemman.get(bas or ord_, []) if e["pos"] == "verb"]
        if verb:
            glosa(p, [e for e in lemman.get(ord_, []) if e["pos"] == "verb"] or verb, ord_, stam, varn)
            val = HJALPVERB.get(lang, ())
            hj = egen_form if egen_form in val else ""
            if hj: egen_form = ""
            form = egen_form or next((f for f in (verbform(lang, e, bool(bas), hj) for e in verb) if f), "")
            if not form and val and not bas and any(len((e.get("v") or {}).get("aux") or []) > 1 for e in verb):
                varn.append(f"{stam}: verbet '{ord_}' har två hjälpverb i ordboken – skriv {{{val[0]}}} eller {{{val[1]}}} efter ordet")
            elif not form and (bas or " " not in ord_): varn.append(f"{stam}: verbet '{ord_}' saknar temaformer i ordboken – ge egen {{böjning}}")
            return ord_, form
        if re.search(r"[\s-]", ord_): okanda(ord_, lemman, former, stam, varn)       # ir de compras, Rad fahren
        elif not egen_form: fel.append(f"{stam}: verbet '{ord_}' ({p['sv']}) finns inte i ordboken – kontrollera stavningen eller ge egen {{böjning}}")
        return ord_, egen_form
    if re.search(r"[\s.!?…¿¡,]", ord_) or ord_ not in lemman:
        okanda(ord_, lemman, former, stam, varn)
        return ord_, egen_form
    poster_ = [e for e in lemman[ord_] if e["pos"] in POS.get(kl, set())] or lemman[ord_]
    glosa(p, lemman[ord_], ord_, stam, varn)
    form = egen_form
    if kl == "a" and lang != "de" and not form: form = next((f for f in (adjform(ord_, e) for e in poster_ if e["pos"] == "adj") if f), "")
    return ord_, form

# ---------- bygge ----------
def las(lang):
    lemman, former = ordbok(lang)
    fel, varn, lektioner, utan = [], [], [], []
    sedda = {}
    for mfil in sorted(glob.glob(os.path.join(BIB, "master", "*.txt"))):
        stam = os.path.basename(mfil)
        sfil = os.path.join(BIB, lang, stam)
        if not os.path.exists(sfil): continue        # lektionen inte översatt än
        namn = re.search(r"^# namn:\s*(.+)$", open(mfil, encoding="utf-8").read(), re.M)
        if not namn: die(f"{stam}: saknar '# namn:'-rad")
        master = {}
        for nr, f in rader(mfil):
            if len(f) != 5 or f[3] not in "123" or f[4] not in "svafom": die(f"master/{stam}:{nr}: väntade id;svenska;en;prio;klass")
            if f[0] in master: die(f"master/{stam}:{nr}: id '{f[0]}' finns två gånger")
            master[f[0]] = {"sv": f[1], "en": [k for k in f[2].lower().split("|") if k], "p": int(f[3]), "kl": "s" if f[4] == "m" else f[4], "mass": f[4] == "m"}
        over, lokala = {}, []
        for nr, f in rader(sfil):
            if any(f[5 if f[0] == "+" else 3:]):
                fel.append(f"{lang}/{stam}:{nr}: för många fält – paketen bär ingen minnesregel"); continue
            f += [""] * 5
            if f[0] == "+":
                if not f[1] or not f[2] or f[3] not in ("1", "2", "3") or f[4] not in ("", "s", "v", "a", "f", "o", "m"):
                    fel.append(f"{lang}/{stam}:{nr}: lokal rad ska vara +;ord;svenska;prio[;klass]")
                else: lokala.append({"ord": f[1], "sv": f[2], "p": int(f[3]), "kl": "s" if f[4] == "m" else f[4] or ("f" if " " in f[1] else "s"), "mass": f[4] == "m", "en": []})
            elif f[0] not in master: fel.append(f"{lang}/{stam}:{nr}: okänt id '{f[0]}'")
            elif f[0] in over: fel.append(f"{lang}/{stam}:{nr}: id '{f[0]}' finns två gånger")
            elif not f[1]: fel.append(f"{lang}/{stam}:{nr}: '{f[0]}' saknar ord")
            else: over[f[0]] = {"ord": f[1], "sv": f[2]}
        kort = []
        poster = [dict(m, id=i, **{k: v for k, v in over[i].items() if v or k != "sv"}) if i in over else None
                  for i, m in master.items()]
        for i, p in zip(master, poster):
            if p is None: fel.append(f"{lang}/{stam}: kärn-id '{i}' ({master[i]['sv']}) saknar översättning")
            elif p["ord"] == "-": utan.append(f"{stam}: {i} ({master[i]['sv']})")
            elif p["sv"].startswith("§"): fel.append(f"{lang}/{stam}: '{i}' ({p['sv']}) måste få egen svenska i språkfilen")
        for p in [p for p in poster if p and p["ord"] != "-"] + [dict(l, id="+") for l in lokala]:
            # Egen uppgift i språkfilen – "ord (n)" eller "ord {böjning}". Genus gäller bara
            # när ordboken saknar ordet; säger ordboken något annat är det ett fel.
            egen = re.match(r"^(.*?)(?:\s+\((m|f|n|pl\.|m pl\.|f pl\.)\))?(?:\s*\{(.+)\})?$", p["ord"])
            ord_, egen_g, egen_form = egen.group(1).strip(), egen.group(2) or "", egen.group(3) or ""
            front, form = ord_, ""
            flerord = bool(re.search(r"[\s\-.!?…]", ord_))      # även enordsrepliker: "Можна?"
            if lang in ARTIKEL:
                front, form = artikelkort(lang, p, ord_, egen_g, egen_form, lemman, former, stam, fel, varn)
            elif p["kl"] == "f" or flerord:
                for t in re.findall(r"[^\W\d_]+(?:[’'ʼ][^\W\d_]+)?", ord_):
                    if t.lower() not in former and t not in lemman:
                        varn.append(f"{stam}: '{t}' i \"{ord_}\" finns inte i ordboken")
            else:
                poster_ = [e for e in lemman.get(ord_, []) if p["kl"] == "f" or e["pos"] in POS.get(p["kl"], set())] or lemman.get(ord_, [])
                if not poster_:
                    okollat = " – egen uppgift, okontrollerad" if egen_g or egen_form else ""
                    (fel if p["kl"] == "v" and not egen_form else varn).append(f"{stam}: '{ord_}' ({p['sv']}) finns inte i ordboken{okollat}")
                    if egen_g: front = f"{ord_} ({egen_g})"
                    form = egen_form
                else:
                    if p["en"] and not any(k in e["gloss"] for e in lemman[ord_] for k in p["en"]):
                        varn.append(f"{stam}: '{ord_}' ({p['sv']}) – ordboken säger: {lemman[ord_][0]['gloss'][:90]}")
                    if lang == "uk" and p["kl"] == "s":
                        # Homografer (сім'я: familj f, frö n): ta posten vars glosa träffar nyckelorden.
                        subst = [e for e in poster_ if e["pos"] == "noun"]
                        subst = [e for e in subst if any(k in e["gloss"] for k in p["en"])] or subst
                        g = next((uk_genus(ord_, e) for e in subst), "")
                        if g: front = f"{ord_} ({g})"
                        facit = next((e["g"] for e in subst if e.get("g")), "")
                        if egen_g and facit and egen_g != facit: fel.append(f"{stam}: '{ord_}' är ({facit}) i ordboken, språkfilen säger ({egen_g})")
                    if lang == "uk" and p["kl"] == "v":
                        # En egen {böjning} vinner över ordboken: dess aspektpar är ibland fel
                        # (знати → зазнати) och opersonliga verb får bara streck (означати).
                        form = egen_form or next((uk_verb(e) for e in poster_ if e["pos"] == "verb" and uk_verb(e)), "")
                        if not form: fel.append(f"{stam}: verbet '{ord_}' saknar presensformer i ordboken")
            if front.lower() in sedda: fel.append(f"{stam}: framsidan '{front}' finns redan i {sedda[front.lower()]}")
            sedda[front.lower()] = stam
            k = {"f": front, "b": p["sv"], "p": p["p"]}
            if form: k["form"] = form
            kort.append(k)
        lektioner.append({"namn": namn.group(1).strip(), "kort": kort})
    return lektioner, fel, varn, utan

def rapport(lektioner, fel, varn, utan):
    for l in lektioner:
        n = [sum(1 for k in l["kort"] if k["p"] == i) for i in (1, 2, 3)]
        print(f"  {l['namn']}: {len(l['kort'])} kort, prio {n[0]}/{n[1]}/{n[2]}, "
              f"{sum(1 for k in l['kort'] if k.get('form'))} med böjning")
    for v in varn: print("  VARNING  " + v)
    for f in fel: print("  FEL      " + f)
    print(f"\n{len(fel)} fel, {len(varn)} varningar, {len(utan)} kärnrader utan kort (-)")

def cmd_visa(lang):
    for l in las(lang)[0]:
        print(f"\n== {l['namn']}")
        for k in l["kort"]: print(f"  {k['p']} {k['f']} | {k['b']}" + (f" | {k['form']}" if k.get("form") else ""))

def cmd_bygg(lang, skriv):
    meta = json.load(open(os.path.join(BIB, lang, "paket.json"), encoding="utf-8"))
    lektioner, fel, varn, utan = las(lang)
    rapport(lektioner, fel, varn, utan)
    if not skriv: return
    if fel: die("bygget stoppat – rätta felen ovan")
    if not lektioner: die("inga lektioner att bygga")
    json.dump(dict(meta, lektioner=lektioner), open(os.path.join(BIB, meta["id"] + ".json"), "w", encoding="utf-8"), ensure_ascii=False)
    ip = os.path.join(BIB, "index.json")
    idx = json.load(open(ip, encoding="utf-8"))
    rad = dict(meta, lektioner=len(lektioner), ord=sum(len(l["kort"]) for l in lektioner))
    idx["paket"] = [p for p in idx["paket"] if p["id"] != meta["id"]] + [rad]
    json.dump(idx, open(ip, "w", encoding="utf-8"), ensure_ascii=False)
    print(f"skrev {meta['id']}.json och index.json")

if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) != 2 or a[0] not in ("index", "kolla", "visa", "bygg"): die(__doc__)
    cmd_index(a[1]) if a[0] == "index" else cmd_visa(a[1]) if a[0] == "visa" else cmd_bygg(a[1], a[0] == "bygg")
