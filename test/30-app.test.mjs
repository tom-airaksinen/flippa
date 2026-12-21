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
  const g = sandlada([funktion("app.js", "skarmMatt")], {
    window: { innerHeight, innerWidth, visualViewport: { height: innerHeight, offsetTop: 0 } },
    screen: { height: 874, width: 402 }, navigator: { standalone },
    matProb: () => innerHeight,
    document: { body: { getBoundingClientRect: () => ({ height: innerHeight }) } },
  });
  return g.skarmMatt();
}

test("för kort fönster i hemskärmsappen mäts mot hela skärmen", () => {
  const m = matt({ standalone: true, innerHeight: 700 });
  lika([m.full, m.glapp], [874, 174]);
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

// v450: Tom 2026-12-21, skärm 874. Efter AI-kontext var fönstret 682; knuffen (prov 1)
// gav 812. Knuffen körs därför av sig själv när fönstret är för kort, och loggar vad
// den gav. De 62 som blev kvar är inte lösta – loggen ska visa om en andra knuff tar dem.
function beslut(st, hojd, glapp, nu = 100000, nytt = false) {
  const g = sandlada([konstant("app.js", "FONSTER_TAK_PER_MIN"), funktion("app.js", "fonsterBeslut")], { APP_H_TROSKEL: 24 });
  return g.fonsterBeslut({ pagar: false, uppgiven: null, tider: [], ...st }, hojd, glapp, nu, nytt);
}

test("ett för kort fönster knuffas av sig självt", () => {
  lika(beslut({}, 682, 192).knuffa, true);
});

test("ett friskt fönster rörs inte, och glömmer att vi gett upp", () => {
  lika(beslut({ uppgiven: 812 }, 874, 0), { knuffa: false, uppgiven: null });
  lika(beslut({}, 860, 14).knuffa, false, "14 px är avrundning, inte felet");
});

test("ingen ny knuff medan en pågår", () => {
  lika(beslut({ pagar: true }, 682, 192).knuffa, false);
  lika(beslut({ pagar: true, uppgiven: 812 }, 682, 192, 100000, true).uppgiven, 812, "en pågående knuff nollställer ingenting");
});

test("hjälpte inte knuffen provas den inte om på samma höjd", () => {
  lika(beslut({ uppgiven: 812 }, 812, 62).knuffa, false, "annars knuffas det vid varje tryck");
  lika(beslut({ uppgiven: 812 }, 682, 192).knuffa, true, "fönstret har krympt igen: ny utflykt");
  lika(beslut({ uppgiven: 812 }, 812, 62, 100000, true).knuffa, true, "tillbaka i appen: ett nytt försök");
});

test("knuffarna har ett tak per minut", () => {
  const nu = 500000, nyss = [1, 2, 3, 4, 5].map((s) => nu - s * 1000);
  lika(beslut({ tider: nyss }, 682, 192, nu, true).knuffa, false, "fem på en minut räcker, vad som än utlöser");
  lika(beslut({ tider: nyss.map((t) => t - 60000) }, 682, 192, nu).knuffa, true, "gamla knuffar räknas inte");
});

function glapp({ standalone, innerHeight, innerWidth = 402 }) {
  return sandlada([funktion("app.js", "fonsterGlapp")], {
    window: { innerHeight, innerWidth }, screen: { height: 874, width: 402 }, navigator: { standalone },
  }).fonsterGlapp();
}
test("glappet mäts bara i hemskärmsappen i stående läge", () => {
  lika(glapp({ standalone: true, innerHeight: 682 }), 192);
  lika(glapp({ standalone: undefined, innerHeight: 682 }), 0, "i en flik äter verktygsfälten höjd – inget fel");
  lika(glapp({ standalone: true, innerHeight: 402, innerWidth: 874 }), 0, "liggande läge");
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

// Kör hela kedjan: knuffen ger höjderna i tur och ordning.
function knuffkedja(hojder, activeElement = null) {
  const window = { innerHeight: hojder[0], innerWidth: 402 };
  const timers = [], spar = [];
  let i = 0;
  const g = sandlada([
    konstant("app.js", "FONSTER_TAK_PER_MIN"), konstant("app.js", "FONSTER_VANTA_MS"), konstant("app.js", "FONSTER"),
    funktion("app.js", "fonsterGlapp"), funktion("app.js", "fonsterBeslut"), funktion("app.js", "fonsterHinder"), funktion("app.js", "fonsterKoll"),
  ], { APP_H_TROSKEL: 24, window, screen: { height: 874, width: 402 }, navigator: { standalone: true },
       document: { visibilityState: "visible", activeElement },
       knuffaViewport: () => { i++; window.innerHeight = hojder[Math.min(i, hojder.length - 1)]; },
       track: (p) => spar.push(p), setTimeout: (f) => timers.push(f) });
  const kor = (orsak, nytt) => { g.fonsterKoll(orsak, nytt); let varv = 0; while (timers.length && ++varv < 50) timers.shift()(); };
  return { g, kor, spar, knuffar: () => i, window };
}

test("knuffen som hjälper halvvägs provas en gång till, sedan ger den sig", () => {
  const k = knuffkedja([682, 812, 812]);
  k.kor("synlig", true);
  lika(k.knuffar(), 2, "682→812 hjälpte, alltså ett försök till; 812→812 hjälpte inte");
  lika(k.g.FONSTER.logg.map((r) => `${r.orsak} ${r.fore}→${r.efter}`), ["synlig 682→812", "omprov 812→812"]);
  lika(k.spar, ["fonster/knuff/delvis", "fonster/knuff/ingen"]);
  k.kor("tryck");
  k.kor("tryck");
  lika(k.knuffar(), 2, "tryck i appen knuffar inte om på samma höjd");
});

test("knuffen som tar hela vägen körs en gång", () => {
  const k = knuffkedja([682, 874]);
  k.kor("tryck");
  lika(k.knuffar(), 1);
  lika(k.spar, ["fonster/knuff/hel"]);
  lika(k.g.FONSTER.uppgiven, null);
});

test("ett friskt fönster knuffas aldrig, och inte heller mitt i en inmatning", () => {
  const frisk = knuffkedja([874]);
  frisk.kor("synlig", true); frisk.kor("tryck");
  lika(frisk.knuffar(), 0);
  const skriver = knuffkedja([682, 874], { tagName: "INPUT" });
  skriver.kor("tryck");
  lika(skriver.knuffar(), 0);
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

test("kollen är kopplad till återkomst, storleksändring och tryck", () => {
  const s = las("app.js");
  for (const bit of ['fonsterKoll("synlig", true)', 'fonsterKoll("fokus", true)', 'fonsterKoll("pageshow", true)', 'fonsterKoll("resize")', 'fonsterKoll("tryck")']) {
    sant(s.includes(bit), `saknar ${bit}`);
  }
});
