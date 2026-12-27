// Övriga buggar som hänt: senaste ämnet per profil, uppslagets parning,
// kort/pass-migreringen och gestlogiken på kortet.
import { funktion, konstant, las } from "./hamta.mjs";
import { grupp, test, testAsync, lika, sant } from "./rapport.mjs";
import { sandlada } from "./hamta.mjs";

grupp("Senaste ämnet (kallstart)");

function amnen(anvandare, lagrat, innehall) {
  let store = { "flippa-last-subject": lagrat };
  return sandlada(
    ["setLastSubject", "lastSubjectId", "lastSubject"].map((n) => funktion("app.js", n)),
    {
      currentUser: anvandare, content: innehall,
      localStorage: { getItem: (k) => store[k] ?? null },
      lsSet: (k, v) => { store[k] = v; },
      loadLS: (k) => { try { return JSON.parse(store[k] || "{}"); } catch { return {}; } },
      LAST_SUBJECT_KEY: "flippa-last-subject",
    });
}

test("gammalt globalt format läses fortfarande", () => {
  const { lastSubject } = amnen("tom", "ro1", [{ id: "ro1", owner: "tom" }]);
  lika(lastSubject().id, "ro1");
});

test("en profils ämne öppnas inte för en annan", () => {
  // Enheten delas. Hedvigs spanska ska inte dyka upp för Wille.
  const { lastSubject } = amnen("wille", '{"hedvig":"es1"}', [{ id: "es1", owner: "hedvig" }]);
  lika(lastSubject(), null);
});

test("raderat ämne ger ämneslistan, inte en krasch", () => {
  const { lastSubject } = amnen("tom", '{"tom":"borta"}', [{ id: "ro1", owner: "tom" }]);
  lika(lastSubject(), null);
});

grupp("Slå upp – parning av svar");

function uppslag(traffar) {
  const { slaUppViaAI } = sandlada([funktion("app.js", "slaUppViaAI")], {
    AI_PROXY: "https://x",
    auth: { currentUser: { getIdToken: async () => "t" } },
    fetch: async () => ({ ok: true, json: async () => ({ traffar }) }),
    subjectLang: () => "es-ES", langLabel: () => "spanska",
    genderPromptNote: () => "", currentSubject: {},
  });
  return slaUppViaAI;
}

await testAsync("svar i omkastad ordning paras mot rätt ord", async () => {
  const f = uppslag([{ ord: "snabb", oversattning: "rápido", prio: 2 },
                     { ord: "hund", oversattning: "perro", prio: 1 }]);
  const r = await f(["hund", "snabb"], "sv2for", "es-ES", "spanska");
  lika(r.map((x) => x.foreign), ["perro", "rápido"]);
});

await testAsync("ett okänt ord kastar inte bort de andra träffarna", async () => {
  const f = uppslag([{ ord: "hund", oversattning: "perro", prio: 1 },
                     { ord: "qwertz", oversattning: "" }]);
  const r = await f(["hund", "qwertz"], "sv2for", "es-ES", "spanska");
  lika(r.length, 2);
  lika(r[1].foreign, "");          // tom rad att fylla i, inte en gissning
});

await testAsync("helt tomt svar kastar så reservvägen tar över", async () => {
  const f = uppslag([]);
  let kastade = false;
  try { await f(["a"], "sv2for", "es-ES", "spanska"); } catch { kastade = true; }
  sant(kastade, "utan kast används aldrig MyMemory");
});

grupp("Kort/pass");

function kortPass() {
  const sel = { _v: "",
    set value(x) { this._v = ["5","10","15","20","30","50"].includes(String(x)) ? String(x) : ""; },
    get value() { return this._v; } };
  let sparat = null;
  const { settSessionLimit } = sandlada([funktion("app.js", "settSessionLimit")], {
    sessionLimitSel: sel, lsSet: (k, v) => { sparat = v; }, SESSION_LIMIT_KEY: "k",
  });
  return { settSessionLimit, sel, sparat: () => sparat };
}

test('gammalt "Alla" (0) migreras till 50 – inte tom ruta', () => {
  // En tom <select> betydde obegränsat pass utan att det syntes någonstans.
  const k = kortPass();
  k.settSessionLimit("0", true);
  lika(k.sel.value, "50");
  lika(k.sparat(), "50", "det migrerade värdet måste sparas, annars migreras det varje start");
});

test("ett giltigt värde ur en backup behålls", () => {
  const k = kortPass();
  k.settSessionLimit("20", true);
  lika(k.sel.value, "20");
});

test("nytt värde på ny enhet sparas inte förrän man valt", () => {
  const k = kortPass();
  k.settSessionLimit("5", false);
  lika(k.sel.value, "5");
  lika(k.sparat(), null);
});

grupp("Prompter");

test("böjningsinstruktionen nämner oräkneliga ord", () => {
  // Annars kom "un sangue, due sangui" tillbaka – påhittad plural av ett oräkneligt ord.
  const w = las("worker/src/index.js");
  sant(/oräkneliga/i.test(w), "ORAKNELIGT saknas i workerns prompt");
});

test("adjektiv ska ge en formserie, inte tom böjning", () => {
  const w = las("worker/src/index.js");
  sant(/ADJEKTIV/.test(w) && /serie/i.test(w), "adjektivregeln saknas i workerns prompt");
  sant(/AI_ADJ_EXAMPLES/.test(las("app.js")), "adjektivexemplen saknas i appens prompt");
});

test("gästkontot släpps inte in på den betalda modellen", () => {
  const w = las("worker/src/index.js");
  sant(/LEKTION_PROFILER/.test(w), "profilgrinden saknas i workern");
  sant(!/guest/.test(las("worker/wrangler.toml").match(/LEKTION_PROFILER = "([^"]*)"/)[1]),
       "guest får inte stå i LEKTION_PROFILER");
});

grupp("Pausade ord (experimentellt)");

function paus(profil) {
  let store = {};
  const g = sandlada(
    ["pausordPa", "pausadeOrd", "ordPausat", "setOrdPausat", "toggleOrdPaus", "kortAktivt"]
      .map((n) => funktion("app.js", n)),
    {
      PAUSORD_KEY: "p", PAUSORD_PROFILER: ["tom"], currentUser: profil,
      unitUser: () => profil, cardKeyOf: (c) => c.front,
      prioAllowed: () => true,
      loadLS: (k) => { try { return JSON.parse(store[k] || "{}"); } catch { return {}; } },
      lsSet: (k, v) => { store[k] = v; },
    });
  return g;
}

test("paus-rostern är den vi tror – och gästen står inte med", () => {
  const lista = JSON.parse(las("app.js").match(/const PAUSORD_PROFILER = (\[[^\]]*\]);/)[1].replace(/'/g, '"'));
  lika(lista.includes("tom"), true, "tom ska ha paus");
  lika(lista.includes("maria"), true, "maria ska ha paus");
  lika(lista.includes("lucas"), true, "lucas ska ha paus");
  lika(lista.includes("guest"), false, "gästen ska INTE få paus i stället för stjärnan");
});

test("paus är AV för andra profiler – gästerna behåller stjärnan", () => {
  const g = paus("guest");
  g.setOrdPausat({ front: "casă" }, true);
  lika(g.ordPausat({ front: "casă" }), false, "pausen får inte gälla profiler utanför listan");
  lika(g.kortAktivt({ front: "casă" }), true);
});

test("ett pausat ord är inte aktivt", () => {
  const g = paus("tom");
  lika(g.kortAktivt({ front: "casă" }), true);
  g.setOrdPausat({ front: "casă" }, true);
  lika(g.ordPausat({ front: "casă" }), true);
  lika(g.kortAktivt({ front: "casă" }), false, "pausat ord får inte komma med i pass");
});

test("återupptagning släpper in ordet igen", () => {
  const g = paus("tom");
  lika(g.toggleOrdPaus({ front: "casă" }), true);
  lika(g.toggleOrdPaus({ front: "casă" }), false);
  lika(g.kortAktivt({ front: "casă" }), true);
});

test("pausen nycklas på ORDET, inte på kortets id", () => {
  // Samma ord i två lektioner ska pausas tillsammans – som SRS och favoriter.
  const g = paus("tom");
  g.setOrdPausat({ front: "casă", id: "a" }, true);
  lika(g.ordPausat({ front: "casă", id: "b" }), true);
});

test("varje urvalsställe går via kortAktivt eller ordPausat", () => {
  // Missas ett ställe smiter pausade ord in i just det passet.
  const kod = las("app.js");
  const rader = kod.split("\n")
    .filter((r) => /isDueNow\(c, dirMode, now\)/.test(r) && !/kortAktivt|ordPausat/.test(r));
  lika(rader.map((r) => r.trim().slice(0, 50)), [], "urval utan pauskontroll");
});

grupp("Event-tracking");

// count.js läses async från nätet, app.js ur cachen. Det som loggas vid start
// (aret/oppnad/start) skickades därför innan skriptet fanns, och föll tyst bort.
function trackLada(user, goat) {
  const timers = [], skickat = [];
  const window = { goatcounter: goat };
  const ladda = () => { window.goatcounter = Object.assign(window.goatcounter || {}, { count: (o) => skickat.push(o.event ? o.path : "INTE-EVENT") }); };
  const lada = sandlada([
    konstant("app.js", "TRACK_KO_MAX"), konstant("app.js", "TRACK_KO_VANTA_MS"), konstant("app.js", "TRACK_KO_FORSOK"),
    konstant("app.js", "TRACK_KO"),
    funktion("app.js", "trackRedo"), funktion("app.js", "trackSkicka"), funktion("app.js", "trackTomKo"), funktion("app.js", "track"),
  ], { window, currentUser: user, GC_ENDPOINT: "x", fetch: () => { throw new Error("fetch ska inte användas här"); },
       setTimeout: (f) => { timers.push(f); return timers.length; } });
  const tick = () => { const f = timers.shift(); if (f) f(); return !!f; };
  return { ...lada, timers, skickat, ladda, tick };
}

test("events före count.js köas och skickas när skriptet laddats", () => {
  const l = trackLada("lucas", undefined);
  l.track("aret/oppnad/start");
  l.track("aret/klar");
  lika(l.skickat.join(" "), "", "inget kan skickas än");
  lika(l.timers.length, 1, "en väntan räcker, hur många events som än köas");
  l.tick();
  lika(l.skickat.join(" "), "", "skriptet finns fortfarande inte");
  l.ladda();
  l.tick();
  lika(l.skickat.join(" "), "aret/oppnad/start aret/klar", "kön skickas i ordning när count.js finns");
  l.track("pass-klart");
  lika(l.skickat.join(" "), "aret/oppnad/start aret/klar pass-klart", "därefter direkt, och inget skickas två gånger");
  lika(l.timers.length, 0, "ingen väntan kvar");
});

test("finns count.js redan skickas eventet direkt", () => {
  const l = trackLada("lucas", undefined);
  l.ladda();
  l.track("pass-lektion");
  lika(l.skickat.join(" "), "pass-lektion");
  lika(l.timers.length, 0);
});

test("Toms profil skickar aldrig något, inte heller via kön", () => {
  const l = trackLada("tom", { no_onload: true });
  l.track("aret/oppnad/start");
  lika(l.timers.length, 0, "inget köas för Tom");
  l.ladda();
  l.track("aret/klar");
  lika(l.skickat.join(" "), "");
});

test("kommer count.js aldrig slutar appen vänta – men skickar kön om skriptet dyker upp sent", () => {
  const l = trackLada("lucas", undefined);
  for (let i = 0; i < 50; i++) l.track("e" + i);
  let varv = 0;
  while (l.tick()) { if (++varv > 1000) break; }
  sant(varv > 5 && varv < 1000, `väntan ska ta slut av sig själv (tog ${varv} varv)`);
  l.track("sent");
  lika(l.timers.length, 0, "ingen ny väntan efter att den gett upp");
  l.ladda();
  l.track("nu");
  sant(l.skickat.length <= 21, `kön har ett tak (skickade ${l.skickat.length})`);
  lika(l.skickat[0], "e0", "det köade kommer med, äldst först");
  lika(l.skickat[l.skickat.length - 1], "nu", "och det nya sist");
});

grupp("Release-rutinen");

test("release.py kräver svar på Hjälp och event-tracking", () => {
  // Reglerna i CLAUDE.md ska vara omöjliga att glömma, inte bara nedskrivna.
  const r = las("scripts/release.py");
  sant(/--hjalp".*required=True|required=True.*--hjalp/s.test(r) || /"--hjalp", required=True/.test(r),
       "--hjalp måste vara obligatorisk");
  sant(/"--tracking", required=True/.test(r), "--tracking måste vara obligatorisk");
});

test("release.py vägrar när app.js och sw.js redan är osynkade", () => {
  const r = las("scripts/release.py");
  sant(/måste vara lika INNAN/.test(r), "kontrollen före bump saknas");
});

test("release.py kör testsviten innan den säger klart", () => {
  const r = las("scripts/release.py");
  sant(/test\/kor\.mjs/.test(r), "testsviten körs inte av release.py");
});

grupp("Nedåtsvep = paus (experimentellt)");

function svep(profil) {
  return sandlada(
    ["swipeGrade", "swipeAxis", "swipePassed", "swipeProgress", "pausordPa"].map((n) => funktion("app.js", n))
      .concat([las("app.js").match(/const LODRATA_SVEP = \[[^\]]*\];/)[0]]),
    { THRESH: 60, PAUSORD_PROFILER: ["tom"], currentUser: profil });
}

test("nedåt ger hopplöst för vanliga profiler", () => {
  lika(svep("guest").swipeGrade(0, 100), "hard");
});

test("nedåt ger paus för profiler med funktionen", () => {
  lika(svep("tom").swipeGrade(0, 100), "paus");
});

test("de andra tre svepen är oförändrade", () => {
  const s = svep("tom");
  lika([s.swipeGrade(100, 0), s.swipeGrade(-100, 0), s.swipeGrade(0, -100)],
       ["good", "fail", "easy"]);
});

test("paus mäts på LODRÄT axel – annars nås tröskeln aldrig", () => {
  // Missas detta mäts nedåtsvepet i sidled, och svepet känns trasigt.
  const s = svep("tom");
  lika(s.swipeAxis("paus", 5, 100), 100);
  lika(s.swipePassed("paus", 5, 100), true);
  lika(s.swipePassed("paus", 5, 20), false);
});

test("varje utfall har symbol och färg", () => {
  const kod = las("app.js");
  const tabell = kod.slice(kod.indexOf("const GRADE_CUE"), kod.indexOf("};", kod.indexOf("const GRADE_CUE")));
  for (const g of ["fail", "good", "easy", "hard", "paus"])
    sant(new RegExp(`\\b${g}:`).test(tabell), `${g} saknas i GRADE_CUE`);
});

test("ett ångrat paus-svep släpper ordet fritt igen", () => {
  // Utan det ligger ordet kvar tyst trots att kortet kommer tillbaka i kön.
  const kod = funktion("app.js", "undoLastAnswer");
  sant(/snap\.pausad.*setOrdPausat\(snap\.card, false\)/s.test(kod),
       "undoLastAnswer måste återuppta ett pausat ord");
});

grupp("Ljudsession / playback")

// iOS tystade talsyntesen på ljudlöst: autouppläsning och högtalarknapp blev stumma
// oavsett volym. "playback" säger att ljudet är media och spelas ändå.
function ljud(harApi = true) {
  const session = harApi ? { type: "auto" } : null;
  const g = sandlada([funktion("app.js", "sattLjudsession")],
    { navigator: harApi ? { audioSession: session } : {} });
  return { g, session };
}

test("sessionen ställs om till playback", () => {
  const { g, session } = ljud();
  g.sattLjudsession();
  lika(session.type, "playback");
});

test("enhet utan audioSession kraschar inte", () => {
  const { g } = ljud(false);
  g.sattLjudsession();   // får inte kasta – allt utom Safari 17+ saknar API:t
});

test("sessionen sätts både i gesten och vid varje uppläsning", () => {
  sant(/sattLjudsession\(\)/.test(funktion("app.js", "unlockSpeech")),
       "unlockSpeech måste sätta sessionen – iOS tar emot bytet bäst i en gest");
  sant(/sattLjudsession\(\)/.test(funktion("app.js", "speak")),
       "speak måste sätta sessionen – högtalarknappen går inte via unlockSpeech");
});

test("sessionen sätts LAT, inte vid start", () => {
  // playback är icke-mixande och stoppar musik. Den som kör utan uppläsning ska
  // slippa det, så sessionen får inte ställas om bara för att appen öppnas.
  const kod = las("app.js");
  const anrop = (kod.match(/sattLjudsession\(\)/g) || []).length;
  lika(anrop, 3, "förväntar definitionen + unlockSpeech + speak, inget anrop vid uppstart");
});

test("inget profilberoende blev kvar i ljudsessionen", () => {
  const kod = las("app.js");
  sant(!/PLAYBACK_PROFILER|playbackLjudPa|playbackText/.test(kod),
       "experimentets grind och versionsradstext ska vara borta – playback gäller alla");
  sant(!/playback/.test(funktion("app.js", "renderVersionTag")),
       "versionsraden ska inte nämna playback");
});

grupp("Stjärnfokus vs paus");

test("fokuspasset gäller inte för profiler som har paus i stället för stjärna", () => {
  // Hade man "Endast stjärnord" påslaget före bytet låg filtret annars kvar och
  // tömde passen – utan att det fanns något reglage kvar att stänga av det med.
  const g = sandlada([funktion("app.js", "onlyStarred"), funktion("app.js", "pausordPa")],
    { ONLY_STARRED_KEY: "k", PAUSORD_PROFILER: ["tom"], currentUser: "tom",
      localStorage: { getItem: () => "1" } });
  lika(g.onlyStarred(), false, "stjärnfokus måste vara avstängt när stjärnan är borta");
});

test("fokuspasset fungerar som förut för alla andra", () => {
  const g = sandlada([funktion("app.js", "onlyStarred"), funktion("app.js", "pausordPa")],
    { ONLY_STARRED_KEY: "k", PAUSORD_PROFILER: ["tom"], currentUser: "guest",
      localStorage: { getItem: () => "1" } });
  lika(g.onlyStarred(), true);
});

test("raden döljs i passinställningarna, inte bara reglaget", () => {
  const kod = funktion("app.js", "syncOptionPills");
  sant(/only-starred-row[\s\S]*pausordPa\(\)/.test(kod), "hela raden måste döljas");
  sant(/only-starred-note[\s\S]*pausordPa\(\)/.test(kod), "förklaringstexten måste döljas med");
  const html = las("index.html");
  sant(/id="only-starred-row"/.test(html) && /id="only-starred-note"/.test(html),
       "id:na saknas i markupen – då döljs ingenting");
});

grupp("Skärmhöjd (iOS standalone)");

function hojd(innerHeight, bodyHeight, prov = null) {
  let satt = null, glapp = null;
  const el = {
    style: {
      setProperty: (k, v) => { if (k === "--app-h") satt = v; if (k === "--vp-glapp") glapp = v; },
      removeProperty: (k) => { if (k === "--app-h") satt = null; if (k === "--vp-glapp") glapp = null; },
    },
  };
  const g = sandlada([funktion("app.js", "latchAppHeight")],
    { APP_H_TROSKEL: 24, window: { innerHeight }, hojdProv: !!prov, skarmMatt: () => prov,
      document: { documentElement: el, body: { getBoundingClientRect: () => ({ height: bodyHeight }) } } });
  g.latchAppHeight();
  return prov ? [satt, glapp] : satt;
}

test("för kort dvh rättas till skärmens verkliga höjd", () => {
  // Symptomet: gloskortet nästan kvadratiskt och en tom remsa i botten.
  lika(hojd(844, 640), "844px");
});

test("rätt dvh lämnas i fred", () => {
  lika(hojd(844, 844), null, "ingen override när layouten redan stämmer");
});

test("småskillnader skriver inte över en korrekt layout", () => {
  lika(hojd(844, 830), null, "14 px är avrundning, inte buggen");
});

test("en body som är HÖGRE än skärmen rörs inte", () => {
  lika(hojd(844, 1200), null);
});

test("mätningen görs utan vårt eget värde", () => {
  // Annars jämförs höjden med sig själv och låses fast när iOS börjat svara rätt.
  const kod = funktion("app.js", "latchAppHeight");
  sant(kod.indexOf("removeProperty") < kod.indexOf("getBoundingClientRect"),
       "--app-h måste tas bort innan höjden mäts");
});

test("body hänger på --app-h med 100dvh som fallback", () => {
  sant(/min-height:\s*var\(--app-h,\s*100dvh\)/.test(las("style.css")),
       "utan fallbacken är layouten beroende av att JS hinner köra");
});

// v445: efter AI-kontext (extern sida i appens inbyggda webbläsare) kom Tom tillbaka
// till en app som bara fyllde tre fjärdedelar av skärmen – och flikfältet, som är
// fixed mot viewportens botten, satt lika högt upp. Då är FÖNSTRET för kort, inte bara
// dvh, och latchAppHeight har inget att jämföra med. Öppen WebKit-bugg 244264.
// Tills vi vet om ytan nedanför går att rita på finns bara mätning och ett manuellt prov.
function matt({ standalone, innerHeight, innerWidth = 402 }) {
  const g = sandlada([konstant("app.js", "FONSTER_TOPP_OKAND"), funktion("app.js", "friskHojd"), funktion("app.js", "skarmMatt")], {
    window: { innerHeight, innerWidth, visualViewport: { height: innerHeight, offsetTop: 0 } },
    screen: { height: 874, width: 402 }, navigator: { standalone },
    matProb: (css) => css.includes("inset-top") ? 62 : innerHeight, toppInset: () => 62,
    document: { body: { getBoundingClientRect: () => ({ height: innerHeight }) } },
  });
  return g.skarmMatt();
}

test("för kort fönster i hemskärmsappen mäts mot skärmen minus statusraden", () => {
  const m = matt({ standalone: true, innerHeight: 700 });
  lika([m.full, m.glapp], [812, 112]);
});

test("812 av 874 är ett friskt fönster, inte 62 för kort", () => {
  // Toms telefon 2026-12-22: iOS drar av statusraden (62) från fönstret även när
  // webbvyn ritas under den. v450 läste det som ett fel och knuffade vid varje start.
  lika(matt({ standalone: true, innerHeight: 812 }).glapp, 0);
  lika(matt({ standalone: true, innerHeight: 874 }).glapp, 0, "ett fönster som når ända ner är inte heller fel");
});

test("i en vanlig webbläsarflik är fönstret facit – verktygsfälten är inget glapp", () => {
  const m = matt({ standalone: undefined, innerHeight: 700 });
  lika([m.full, m.glapp], [700, 0]);
});

test("liggande läge jämförs inte med stående skärmhöjd", () => {
  const m = matt({ standalone: true, innerHeight: 402, innerWidth: 874 });
  lika(m.glapp, 0);
});

test("provet fyller skärmen och flyttar ner flikfältet", () => {
  lika(hojd(700, 700, { full: 874, glapp: 174 }), ["874px", "174px"]);
});

test("provet rör ingenting när fönstret redan fyller skärmen", () => {
  lika(hojd(874, 874, { full: 874, glapp: 0 }), [null, null]);
});

test("utan prov lämnas ett för kort fönster som det är", () => {
  // Automatisk kompensation är inte verifierad på en riktig telefon – blir den fel
  // hamnar knapparna utanför skärmen, vilket är värre än ett hoptryckt kort.
  lika(hojd(700, 700), null);
});

test("flikfältet följer glappet", () => {
  sant(/#tabbar\s*\{[^}]*bottom:\s*calc\(0px - var\(--vp-glapp, 0px\)\)/.test(las("style.css")),
       "annars ligger flikfältet kvar mitt på skärmen när skalet fylls ut");
});

test("skärmbyte utan show() uppdaterar både flikfält och höjd", () => {
  // undoFromCongrats byter skärm för hand och missade updateTabbar helt.
  const kod = funktion("app.js", "undoFromCongrats");
  sant(/updateTabbar\(\)/.test(kod), "flikfältet måste uppdateras");
  sant(/latchAppHeight\(\)/.test(kod), "höjden måste mätas om");
});

// v450–v451: Tom 2026-12-21/22, skärm 874. Friskt fönster är 812 (skärmen minus
// statusraden), efter AI-kontext 682. Knuffen (prov 1) tar 682 → 812 och körs därför av
// sig själv. v450 hade två fel som testerna nedan bevakar: den räknade 812 som för kort
// (och knuffade ett friskt fönster till 874, där flikfältet hamnar för långt ner), och
// en knuff som inte tog vid resize spärrade även det första trycket.
function beslut(st, hojd, glapp, ursprung = "resize", nu = 100000) {
  const g = sandlada([konstant("app.js", "FONSTER_TAK_PER_MIN"), konstant("app.js", "FONSTER_TRYCK_FORSOK"), konstant("app.js", "FONSTER_SENARE_MS"),
    konstant("app.js", "FONSTER_PAGAR_MAX_MS"), konstant("app.js", "FONSTER_START_MS"), konstant("app.js", "FONSTER_ATERKOMST"), funktion("app.js", "fonsterBeslut")], { APP_H_TROSKEL: 24 });
  return g.fonsterBeslut({ pagar: 0, borta: false, start: 0, uppgiven: null, tider: [], ...st }, hojd, glapp, nu, ursprung);
}

test("ett för kort fönster knuffas av sig självt", () => {
  lika(beslut({}, 682, 130).knuffa, true);
});

test("ett friskt fönster rörs inte, och glömmer att vi gett upp", () => {
  const b = beslut({ uppgiven: { hojd: 682, tryck: 2, senare: 3 } }, 812, 0);
  lika([b.knuffa, b.uppgiven], [false, null]);
  lika(beslut({}, 800, 12).knuffa, false, "12 px är avrundning, inte felet");
});

test("ingen ny knuff medan en pågår", () => {
  const nu = 100000;
  lika(beslut({ pagar: nu - 100 }, 682, 130, "tryck").knuffa, false);
  lika(beslut({ pagar: nu - 100, uppgiven: { hojd: 700, tryck: 2, senare: 3 } }, 682, 130, "synlig").uppgiven, { hojd: 700, tryck: 2, senare: 3 }, "en pågående knuff nollställer ingenting");
});

test("en knuff som blev hängande spärrar inte återkomsten", () => {
  // 2026-12-22 07:29: en knuff startade på resize just när appen lämnades. Timrarna stod
  // still i tio sekunder, så vid återkomsten "pågick" den fortfarande och både synlig,
  // pageshow och resize avvisades. Lagningen kom först två sekunder senare.
  const nu = 100000;
  lika(beslut({ pagar: nu - 10000 }, 682, 130, "synlig").knuffa, true);
  lika(beslut({ pagar: nu - 1600 }, 682, 130, "resize").knuffa, true);
  lika(beslut({ pagar: nu - 1400 }, 682, 130, "resize").knuffa, false, "en knuff tar under en halv sekund – så länge väntar vi gärna");
});

test("vid start knuffas ingenting", () => {
  // iOS öppnar hemskärmsappen med ett fönster på 676 som strax blir 812 av sig självt.
  // Knuffen mitt i det gav 874 (loggen 2026-12-22: pageshow 676→874).
  const nu = 100000;
  for (const o of ["pageshow", "resize", "synlig", "tryck", "senare"]) lika(beslut({ start: nu - 1000 }, 676, 136, o, nu).knuffa, false, o);
  lika(beslut({ start: nu - 1000 }, 676, 136, "pageshow", nu).skal, "start");
  lika(beslut({ start: nu - 3000 }, 676, 136, "resize", nu).knuffa, true, "blir fönstret kvar för kort är det inte uppstarten längre");
  // Händelserna under karensen är förbrukade, så en egen koll när den är över.
  sant(/setTimeout\(\(\) => fonsterKoll\("efterstart"\), FONSTER_START_MS \+ \d+\)/.test(las("app.js")), "kollen efter karensen saknas");
  lika(beslut({ start: nu - 2600 }, 682, 130, "efterstart", nu).knuffa, true);
});

test("en knuff som inte tog vid resize spärrar inte trycket", () => {
  // Det som hände i v450: knuffen vid resize gav 682→682, och sedan fick inget tryck
  // prova igen. Trycket är det enda som säkert betyder att man är tillbaka i appen.
  const miss = { uppgiven: { hojd: 682, tryck: 0, senare: 0 } };
  lika(beslut(miss, 682, 130, "resize").knuffa, false, "samma händelse på samma höjd: ingen idé");
  lika(beslut(miss, 682, 130, "tryck").knuffa, true);
  lika(beslut(miss, 682, 130, "senare").knuffa, true, "fördröjda försök, ifall det första kom mitt i stängningen");
  lika(beslut({ uppgiven: { hojd: 682, tryck: 0, senare: 2 } }, 682, 130, "senare").knuffa, true);
  const sent = { uppgiven: { hojd: 682, tryck: 0, senare: 3 } };
  lika(beslut(sent, 682, 130, "senare").knuffa, false, "tre fördröjda försök per höjd, inte fler");
  lika(beslut(sent, 682, 130, "tryck").knuffa, true, "trycket har sina egna försök kvar");
});

test("trycket får två försök per höjd, sedan är det slut tills något ändras", () => {
  lika(beslut({ uppgiven: { hojd: 682, tryck: 1, senare: 3 } }, 682, 130, "tryck").knuffa, true, "ett försök till");
  const miss = { uppgiven: { hojd: 682, tryck: 2, senare: 3 } };
  lika(beslut(miss, 682, 130, "tryck").knuffa, false, "annars knuffas det vid varje tryck");
  lika(beslut(miss, 682, 130, "senare").knuffa, false);
  lika(beslut(miss, 700, 112, "tryck").knuffa, true, "fönstret har ändrats: nytt läge");
  for (const ater of ["synlig", "fokus", "pageshow", "åter"]) lika(beslut(miss, 682, 130, ater).knuffa, true, `${ater}: tillbaka i appen, ett nytt försök`);
});

test("under en utflykt knuffas inget förrän man är tillbaka", () => {
  // Fönstret krymper när den inbyggda webbläsaren öppnas. Att knuffa under den är meningslöst.
  lika(beslut({ borta: true }, 682, 130, "resize").knuffa, false);
  lika(beslut({ borta: true }, 682, 130, "senare").knuffa, false);
});

test("knuffarna har ett tak per minut", () => {
  const nu = 500000, nyss = [1, 2, 3, 4, 5, 6, 7, 8].map((s) => nu - s * 1000);
  lika(beslut({ tider: nyss }, 682, 130, "synlig", nu).knuffa, false, "åtta på en minut räcker, vad som än utlöser");
  lika(beslut({ tider: nyss.slice(1) }, 682, 130, "synlig", nu).knuffa, true, "en återkomst med alla sina försök ryms");
  lika(beslut({ tider: nyss.map((t) => t - 60000) }, 682, 130, "resize", nu).knuffa, true, "gamla knuffar räknas inte");
});

function glapp({ standalone, innerHeight, innerWidth = 402, topp = 62 }) {
  return sandlada([konstant("app.js", "FONSTER_TOPP_OKAND"), funktion("app.js", "friskHojd"), funktion("app.js", "fonsterGlapp")], {
    window: { innerHeight, innerWidth }, screen: { height: 874, width: 402 }, navigator: { standalone }, toppInset: () => topp,
  }).fonsterGlapp();
}
test("glappet mäts mot skärmen minus statusraden, bara i hemskärmsappen i stående läge", () => {
  lika(glapp({ standalone: true, innerHeight: 682 }), 130);
  lika(glapp({ standalone: true, innerHeight: 812 }), 0, "friskt på Toms telefon – v450 knuffade det här till 874");
  lika(glapp({ standalone: true, innerHeight: 874 }), 0, "högre än väntat är inget glapp");
  // iOS svarar ibland 0 på statusradens höjd strax efter start. Då får ett friskt fönster
  // inte se 62 för kort ut – det var precis så v450 knuffade 812 till 874.
  lika(glapp({ standalone: true, innerHeight: 812, topp: 0 }), 0, "omätt statusrad: friskt fönster lämnas i fred");
  lika(glapp({ standalone: true, innerHeight: 682, topp: 0 }), 122, "omätt statusrad: det krympta fönstret hittas ändå");
  lika(glapp({ standalone: undefined, innerHeight: 682 }), 0, "i en flik äter verktygsfälten höjd – inget fel");
  lika(glapp({ standalone: true, innerHeight: 402, innerWidth: 874 }), 0, "liggande läge");
});

test("statusradens mått latchas och kan inte blåsas upp", () => {
  const svar = [0, 62, 0, 300];
  const g = sandlada([funktion("app.js", "toppInset")], { FONSTER: { sat: 0 }, matProb: () => svar.shift() });
  lika([g.toppInset(), g.toppInset(), g.toppInset()], [0, 62, 62], "mäts tills det finns, sedan sparat");
  lika(svar, [0, 300], "ingen ny mätning när värdet finns");
  const stor = sandlada([funktion("app.js", "toppInset")], { FONSTER: { sat: 0 }, matProb: () => 300 });
  lika(stor.toppInset(), 70, "ett orimligt värde får inte gömma ett för kort fönster");
});

test("ingen knuff medan man skriver eller appen ligger dold", () => {
  const hinder = (visibilityState, activeElement) =>
    sandlada([funktion("app.js", "fonsterHinder")], { document: { visibilityState, activeElement } }).fonsterHinder();
  lika(hinder("visible", { tagName: "BODY" }), false);
  lika(hinder("visible", null), false);
  lika(hinder("visible", { tagName: "INPUT" }), true, "knuffen flyttar sidan – inte mitt i en inmatning");
  lika(hinder("visible", { tagName: "TEXTAREA" }), true);
  lika(hinder("hidden", { tagName: "BODY" }), true);
});

// Kör hela kedjan. hojder = vad fönstret blir efter knuff 1, 2, 3 … (sista värdet gäller sedan).
function knuffkedja(start, hojder, { activeElement = null, fokus = true } = {}) {
  const window = { innerHeight: start, innerWidth: 402 };
  const timers = [], spar = [], vakter = [], vantan = [];
  let i = 0, flikfalt = 0;
  const document = { visibilityState: "visible", activeElement, hasFocus: () => fokus };
  const navigator = { standalone: true };
  const g = sandlada([
    konstant("app.js", "FONSTER_TAK_PER_MIN"), konstant("app.js", "FONSTER_VANTA_MS"), konstant("app.js", "FONSTER_SENARE_MS"),
    konstant("app.js", "FONSTER_LOGG_MAX"), konstant("app.js", "FONSTER_VAKT_MS"), konstant("app.js", "FONSTER_VAKT_VARV"),
    konstant("app.js", "FONSTER_VAKT_NAD"), konstant("app.js", "FONSTER_TRYCK_FORSOK"), konstant("app.js", "FONSTER_TRYCK_MS"),
    konstant("app.js", "FONSTER_PAGAR_MAX_MS"), konstant("app.js", "FONSTER_START_MS"),
    konstant("app.js", "FONSTER_ATERKOMST"), konstant("app.js", "FONSTER"),
    konstant("app.js", "FONSTER_TOPP_OKAND"), funktion("app.js", "friskHojd"),
    funktion("app.js", "fonsterGlapp"), funktion("app.js", "fonsterBeslut"), funktion("app.js", "fonsterHinder"),
    funktion("app.js", "fonsterLogga"), funktion("app.js", "fonsterLoggText"), funktion("app.js", "fonsterBorta"), funktion("app.js", "fonsterHemma"),
    funktion("app.js", "fonsterKnuffa"), funktion("app.js", "fonsterKoll"), funktion("app.js", "fonsterTryck"),
  ], { APP_H_TROSKEL: 24, window, screen: { height: 874, width: 402 }, navigator, document, toppInset: () => 62,
       knuffaViewport: () => { window.innerHeight = hojder[Math.min(i, hojder.length - 1)]; i++; },
       track: (p) => spar.push(p), setTimeout: (f, ms) => { timers.push(f); vantan.push(ms); }, updateTabbar: () => { flikfalt++; },
       setInterval: (f) => { vakter.push(f); return vakter.length; }, clearInterval: (id) => { vakter[id - 1] = null; } });
  g.FONSTER.start = 0;   // uppstartskarensen har sitt eget test
  const tom = () => { let varv = 0; while (timers.length && ++varv < 50) timers.shift()(); };
  const kor = (orsak) => { g.fonsterKoll(orsak); tom(); };
  const vakt = () => { vakter.filter(Boolean).forEach((f) => f()); tom(); };
  const logg = () => g.FONSTER.logg.map((r) => `${r.orsak} ${r.fore}${r.efter === undefined ? "" : "→" + r.efter}${r.skal ? " (" + r.skal + ")" : ""}${r.n > 1 ? " ×" + r.n : ""}`);
  return { g, kor, vakt, tom, spar, logg, vantan, knuffar: () => i, flikfalt: () => flikfalt, window, document, navigator, vakter: () => vakter.filter(Boolean).length };
}

test("tar ingen av knuffarna efter en händelse lagar första trycket", () => {
  const k = knuffkedja(682, [682, 682, 682, 682, 812]);
  k.kor("resize");
  lika(k.knuffar(), 4, "resize och tre fördröjda försök – ingen av dem tog");
  k.kor("resize");
  lika(k.knuffar(), 4, "samma händelse på samma höjd provas inte om");
  k.kor("tryck");
  lika([k.knuffar(), k.window.innerHeight], [5, 812], "v450 gav upp här och fönstret blev kvar på 682");
  lika(k.logg(), ["resize 682→682", "senare 682→682 ×3", "resize 682 (gett upp)", "tryck 682→812"]);
  lika(k.spar, ["fonster/knuff/ingen", "fonster/knuff/ingen", "fonster/knuff/ingen", "fonster/knuff/ingen", "fonster/knuff/hel"]);
  k.kor("tryck");
  lika(k.knuffar(), 5, "812 är friskt: inget mer att göra");
});

test("efter återkomsten kommer försöken tätt, så rutan inte hinner stå krympt", () => {
  // 2026-12-22 07:29: första försöket som räknades kom två sekunder efter återkomsten.
  const k = knuffkedja(682, [682, 682, 812]);
  k.kor("synlig");
  lika([k.knuffar(), k.window.innerHeight], [3, 812]);
  lika(k.logg(), ["synlig 682→682", "senare 682→682", "senare 682→812"]);
  const senare = k.g.FONSTER_SENARE_MS;
  lika(senare.length, 3);
  sant(k.g.FONSTER_VANTA_MS <= 300 && senare[0] <= 300, "mätning och första omförsök inom en dryg halv sekund");
  lika(k.vantan, [k.g.FONSTER_VANTA_MS, senare[0], k.g.FONSTER_VANTA_MS, senare[1], k.g.FONSTER_VANTA_MS], "varje miss väntar lite längre än den förra");
});

test("knuffen som blev hängande när appen lämnades tas över vid återkomsten", () => {
  const k = knuffkedja(682, [682, 812]);
  k.g.fonsterKoll("resize");                    // startar, men timrarna står still medan appen är dold
  k.g.FONSTER.pagar -= 10000;                   // tio sekunder senare
  k.g.fonsterKoll("synlig");
  lika(k.knuffar(), 2, "återkomsten väntar inte på den gamla");
  k.tom();
  lika(k.window.innerHeight, 812);
  lika(k.logg(), ["resize 682 (avbruten)", "synlig 682→812"], "den gamla knuffens sena svar räknas inte");
  lika([k.g.FONSTER.uppgiven, !!k.g.FONSTER.pagar, k.knuffar()], [null, false, 2], "och den får varken ge upp eller starta omförsök");
  lika(k.spar, ["fonster/knuff/hel"]);
});

test("ett friskt fönster på 812 knuffas aldrig – inte heller vid start", () => {
  const k = knuffkedja(812, [874]);
  k.kor("pageshow"); k.kor("synlig"); k.kor("tryck");
  lika([k.knuffar(), k.window.innerHeight], [0, 812], "v450 knuffade här och fick 874");
  lika(k.logg(), [], "friska händelser fyller inte loggen");
});

test("tar inte knuffen efter trycket heller blir det inte en knuff per tryck", () => {
  const k = knuffkedja(682, [682]);
  for (let n = 0; n < 5; n++) k.kor("tryck");
  lika(k.knuffar(), 2, "två försök, sedan lugnt");
  lika(k.logg(), ["tryck 682→682 ×2", "tryck 682 (gett upp) ×3"], "upprepningar slås ihop i loggen");
});

test("trycket som öppnar sidan avslutar inte utflykten", () => {
  // pointerup kommer före click. Kollen 250 ms senare får inte tro att man är tillbaka
  // bara för att trycket som ÖPPNADE AI-kontext blev klart.
  const k = knuffkedja(812, [812], { fokus: false });
  k.g.fonsterTryck();
  k.g.fonsterBorta("ut");
  k.tom();
  lika(k.g.FONSTER.borta, true);
  k.g.fonsterTryck(); k.tom();
  lika(k.g.FONSTER.borta, false, "ett tryck EFTER utflyktens början bevisar att man är hemma");
  lika(k.vakter(), 0);
});

test("knuffen som hjälper halvvägs provas en gång till", () => {
  const k = knuffkedja(682, [760, 812]);
  k.kor("synlig");
  lika([k.knuffar(), k.window.innerHeight], [2, 812]);
  lika(k.spar, ["fonster/knuff/delvis", "fonster/knuff/hel"]);
});

test("ingen knuff mitt i en inmatning", () => {
  const k = knuffkedja(682, [812], { activeElement: { tagName: "INPUT" } });
  k.kor("tryck");
  lika(k.knuffar(), 0);
  lika(k.logg(), ["tryck 682 (skriver/dold)"]);
});

test("utflykten: inget knuffas förrän man är tillbaka, och vakten märker återkomsten utan tryck", () => {
  const k = knuffkedja(812, [812], { fokus: false });
  k.g.fonsterBorta("ut");
  k.window.innerHeight = 682;            // webbläsaren öppnas ovanpå och fönstret krymper
  k.kor("resize");
  k.vakt();
  lika(k.knuffar(), 0, "under utflykten: varken resize eller vakten knuffar");
  k.document.hasFocus = () => true;      // tillbaka – men iOS skickar ingen händelse
  k.vakt();
  lika([k.knuffar(), k.window.innerHeight], [1, 812]);
  lika(k.vakter(), 0, "vakten slutar när man är hemma");
  lika(k.logg(), ["ut 812", "resize 682 (borta)", "åter 682→812"]);
});

test("ser vakten aldrig appen tappa fokus väntar den en kort stund och släpper sedan", () => {
  // Vi vet inte om hasFocus() märker webbläsaren som ligger ovanpå. Gör den inte det får
  // vakten inte avsluta utflykten i samma ögonblick som den börjar.
  const k = knuffkedja(812, [812], { fokus: true });
  k.g.fonsterBorta("ut");
  k.vakt();
  lika(k.g.FONSTER.borta, true, "första varvet: för tidigt att veta");
  for (let v = 1; v < k.g.FONSTER_VAKT_NAD; v++) k.vakt();
  lika([k.g.FONSTER.borta, k.vakter()], [false, 0]);
});

test("utanför hemskärmsappen finns ingen utflykt att vakta", () => {
  const k = knuffkedja(812, [812]);
  k.navigator.standalone = undefined;
  k.g.fonsterBorta("blur");
  lika([k.g.FONSTER.borta, k.vakter(), k.logg()], [false, 0, []]);
});

test("vakten ger sig efter en stund och startas inte dubbelt", () => {
  const k = knuffkedja(812, [812], { fokus: false });
  k.g.fonsterBorta("ut"); k.g.fonsterBorta("blur"); k.g.fonsterBorta("dold");
  lika(k.vakter(), 1);
  for (let v = 0; v < k.g.FONSTER_VAKT_VARV + 1; v++) k.vakt();
  lika([k.vakter(), k.g.FONSTER.borta], [0, false], "annars spärras resize för alltid");
});

test("handknuffen från Skärmmått loggas men räknas inte i statistiken", () => {
  const k = knuffkedja(682, [812]);
  k.g.fonsterKnuffa("hand", "hand"); k.tom();
  lika(k.logg(), ["hand 682→812"]);
  sant(/^ Logg: \d\d:\d\d:\d\d,\d hand 682→812\.$/.test(k.g.fonsterLoggText()), "tiondelar i loggen: det är dem vi behöver se");
  lika(k.spar, []);
  lika(k.flikfalt(), 1, "flikfältets sänkning beror på höjden och mäts om efter varje knuff");
});

test("loggen håller sig kort", () => {
  const k = knuffkedja(682, [682]);
  for (let n = 0; n < 40; n++) k.g.fonsterLogga({ nar: n, orsak: "o" + n, fore: 682, skal: "" });
  lika(k.g.FONSTER.logg.length, k.g.FONSTER_LOGG_MAX);
  sant(k.g.fonsterLoggText().includes("o39 682"), "senaste raden finns med");
});

// Flikfältet: i ett friskt fönster (812 av 874) ligger 62 px skärm under fönstret, och
// fältet är därför sänkt 30 px in i hemindikatorns marginal. Når fönstret ända ner (874,
// sett 2026-12-22) finns inget under – då ska hela marginalen gälla, annars hamnar
// flikarna för långt ner.
function sank({ standalone, innerHeight, innerWidth = 402 }) {
  return sandlada([funktion("app.js", "tabSank")], { window: { innerHeight, innerWidth }, screen: { height: 874, width: 402 }, navigator: { standalone } }).tabSank();
}
test("flikfältet sänks bara så långt det finns skärm under fönstret", () => {
  lika(sank({ standalone: true, innerHeight: 812 }), 30, "som förut");
  lika(sank({ standalone: true, innerHeight: 682 }), 30);
  lika(sank({ standalone: true, innerHeight: 874 }), 0, "fönstret når ända ner: hela marginalen behövs");
  lika(sank({ standalone: true, innerHeight: 860 }), 14);
  lika(sank({ standalone: undefined, innerHeight: 700 }), null, "utanför hemskärmsappen gäller stilmallens värde");
  lika(sank({ standalone: true, innerHeight: 402, innerWidth: 874 }), null, "liggande läge");
  sant(/#tabbar \{[^}]*padding-bottom: max\(2px, calc\(var\(--sab, env\(safe-area-inset-bottom\)\) - var\(--tab-sank, 30px\)\)\)/.test(las("style.css")), "stilmallen läser --tab-sank");
  const kod = funktion("app.js", "updateTabbar");
  const satt = kod.indexOf('setProperty("--tab-sank", sank + "px")'), matt = kod.indexOf("offsetHeight");
  sant(satt > 0 && satt < matt, "updateTabbar sätter den innan höjden mäts");
  sant(/sank === null\) [^\n]*removeProperty\("--tab-sank"\)/.test(kod), "och tar bort den utanför hemskärmsappen");
});

const COVER = "width=device-width, viewport-fit=cover";
function knuffLada({ raf }) {
  const l = { content: COVER, scroll: [], mellan: [], bilder: [], timers: [] };
  l.g = sandlada([funktion("app.js", "knuffaViewport")], {
    document: { querySelector: () => ({ getAttribute: () => l.content, setAttribute: (_, v) => { l.content = v; l.mellan.push(v); } }) },
    window: { scrollY: 300, scrollTo: (x, y) => l.scroll.push(y) },
    requestAnimationFrame: (f) => { if (raf === "direkt") f(); else if (raf === "senare") l.bilder.push(f); },
    setTimeout: (f) => l.timers.push(f), latchAppHeight: () => {},
  });
  l.tom = (ko) => { let varv = 0; while (ko.length && ++varv < 50) ko.shift()(); };
  return l;
}

test("knuffen lämnar scrollpositionen och viewport-metan som de var", () => {
  const l = knuffLada({ raf: "direkt" });
  l.g.knuffaViewport();
  l.tom(l.timers);
  lika(l.scroll, [301, 300], "en sida som scrollats får inte hoppa till toppen – och återställs en gång, inte två");
  lika(l.content, COVER);
  sant(l.mellan[0].includes("viewport-fit=auto"), "knuffen är bytet till auto och tillbaka");
});

test("ritas sidan inte återställs metan ändå", () => {
  // requestAnimationFrame står still när sidan inte ritas. Utan reservtimern blev
  // viewport-fit kvar på auto – då tappar hela appen sina säkra marginaler.
  const l = knuffLada({ raf: "aldrig" });
  l.g.knuffaViewport();
  sant(l.content.includes("viewport-fit=auto"), "mitt i knuffen");
  l.tom(l.timers);
  lika(l.content, COVER);
});

test("två knuffar som överlappar lämnar inte metan på auto", () => {
  // Den andra läste tidigare av metan MEDAN den stod på auto, och "återställde" dit.
  const l = knuffLada({ raf: "senare" });
  l.g.knuffaViewport();
  l.g.knuffaViewport();
  l.tom(l.bilder); l.tom(l.timers);
  lika(l.content, COVER);
});

test("kollen är kopplad till återkomst, storleksändring, tryck och utflykt", () => {
  const s = las("app.js");
  for (const bit of ['fonsterKoll("synlig")', 'fonsterKoll("fokus")', 'fonsterKoll("pageshow")', 'fonsterKoll("resize")', 'fonsterKoll("tryck")',
                     'fonsterBorta("blur")', 'fonsterBorta("dold")', 'fonsterKnuffa("hand", "hand")']) {
    sant(s.includes(bit), `saknar ${bit}`);
  }
  sant(/fonsterBorta\("ut"\)/.test(funktion("app.js", "openExternal")), "utflykten märks ut där den börjar");
  // 2026-12-22 07:29: glidvägen (location.href) saknade märkningen, så fönstret knuffades
  // på väg UT ur appen. Alla vägar som lämnar appen i samma flik går via markExternalNav.
  sant(/fonsterBorta\("ut"\)/.test(funktion("app.js", "markExternalNav")), "även när sidan öppnas i samma flik");
  // Metan ska vara återställd innan resultatet mäts, även när sidan inte ritas.
  const reserv = Number(/setTimeout\(aterstall, (\d+)\)/.exec(funktion("app.js", "knuffaViewport"))[1]);
  const vanta = sandlada([konstant("app.js", "FONSTER_VANTA_MS")], {}).FONSTER_VANTA_MS;
  sant(reserv < vanta, `reservtimern (${reserv}) ska hinna före mätningen (${vanta})`);
});

grupp("Trädgården – vilka dagar som lämnas");

test("ett avbrutet pass är 1, ett klart är 2, och andras pass räknas inte", () => {
  const { tradgardDagar } = sandlada([funktion("app.js", "tradgardDagar")], {});
  const r = (d, o) => ({ d, user: "tom", reviews: 3, ...o });
  lika(tradgardDagar([r("2026-12-25"), r("2026-12-24", { klar: true }), r("2026-12-24"),
    r("2026-12-23", { user: "hedvig", klar: true }), r("2026-12-22", { reviews: 0 }), r("2026-08-01")], "tom"),
    { "2026-12-25": 1, "2026-12-24": 2, "2026-08-01": 1 });
});

test("språken följer med: från ämnet, annars gissat på namnet, okänt utelämnas", () => {
  const { tradgardSprak } = sandlada([konstant("app.js", "LANG_GUESS"), funktion("app.js", "subjectLang"), funktion("app.js", "tradgardSprak")], {});
  const r = (d, subject, o) => ({ d, subject, user: "tom", reviews: 3, ...o });
  lika(tradgardSprak([r("2026-12-25", "Ukrainska"), r("2026-12-25", "Min rumänska"), r("2026-12-25", "Ukrainska"),
    r("2026-12-24", "Huvudstäder"), r("2026-12-23", "Ukrainska", { user: "hedvig" })], "tom", [{ name: "Min rumänska ", lang: "ro-RO" }]),
    { "2026-12-25": ["uk-UA", "ro-RO"] });
});

await testAsync("utan nät ligger dagen kvar och skickas nästa gång, sedan aldrig igen", async () => {
  const store = { "flippa-tradgard": '{"nyckel":"n","user":"tom"}' }, skickat = [];
  let nat = false;
  const { skickaTradgard } = sandlada(["tradgardDagar", "tradgardSprak", "subjectLang", "skickaTradgard"].map((n) => funktion("app.js", n)), {
    LANG_GUESS: {}, currentUser: "tom", content: [{ name: "Ukrainska", lang: "uk-UA" }],
    TRADGARD_KEY: "flippa-tradgard", TRADGARD_URL: "https://x",
    loadLS: (k) => JSON.parse(store[k] || "{}"), lsSet: (k, v) => { store[k] = v; },
    getStats: () => [{ d: new Date().toLocaleDateString("sv-SE"), user: "tom", subject: "Ukrainska", reviews: 2, klar: true }],
    fetch: async (u, o) => { if (!nat) throw new Error("offline"); skickat.push(JSON.parse(o.body)); return { ok: true }; },
  });
  lika(await skickaTradgard(), null);
  nat = true;
  lika(await skickaTradgard(), 1);
  lika(await skickaTradgard(), 0);
  lika(skickat.length, 1);
  lika(Object.values(skickat[0].sprak), [["uk-UA"]]);
  // En dag som skickades före språken kompletteras en gång
  const k = JSON.parse(store["flippa-tradgard"]); delete k.sprak; store["flippa-tradgard"] = JSON.stringify(k);
  await skickaTradgard(); await skickaTradgard();
  lika(skickat.length, 2);
  lika([Object.keys(skickat[1].dagar).length, Object.keys(skickat[1].sprak).length], [0, 1]);
});
