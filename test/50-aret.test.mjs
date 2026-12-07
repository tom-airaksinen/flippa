// Året med Flippa: årssammanfattningens siffror. Allt nedan är räknat för hand ur
// testdatat – visar berättelsen ett tal ska det gå att peka på raderna det kom ifrån.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { funktion, konstant, sandlada, las } from "./hamta.mjs";
import { grupp, test, lika, sant } from "./rapport.mjs";

const SPRAKNAMN = { it: "Italienska", ro: "Rumänska", fr: "Franska" };
const aret = sandlada(
  [
    ...["ARET_MIN_DAGAR", "ARET_SITTER_LADA", "ARET_PASS_TAK_MS", "ARET_MANADER", "ARET_MAN_KORT"].map((n) => konstant("app.js", n)),
    ...["aretsAr", "aretBannerSort", "aretSvep", "aretsData", "aretsLage", "aretSidIds", "aretGenitiv", "aretDatum", "aretTal"].map((n) => funktion("app.js", n)),
  ],
  {
    // Som i appen: ämnets eget språk, annars en gissning på namnet
    subjectLang: (s) => (s && (s.lang || ({ franska: "fr-FR" })[String(s.name || "").trim().toLowerCase()])) || "",
    langLabel: (kod) => SPRAKNAMN[kod] || kod,
    cardKeyOf: (c) => `${c.front}|${c.back}`,
    srsKey: (c, dir) => `${c.front}|${c.back}|${dir}`,
  });

const kort = (f) => ({ front: f, back: f + "-sv" });
const [a, b, c, d, e, f] = ["a", "b", "c", "d", "e", "f"].map(kort);
const AMNEN = [
  { name: "Italienska", lang: "it-IT", lessons: [{ cards: [a, b, c] }] },
  { name: "Rumänska resan", lang: "ro-RO", lessons: [{ cards: [d, e] }] },
  { name: "Rumänska grund", lang: "ro-RO", lessons: [{ cards: [e, f] }] },   // e står i båda
];
// ts byggs i lokal tid, så klockslaget blir detsamma var testet än körs
const pass = (y, m, dag, tim, min, subject, cards, reviews, minuter) => ({
  ts: new Date(y, m - 1, dag, tim, min).getTime(),
  d: `${y}-${String(m).padStart(2, "0")}-${String(dag).padStart(2, "0")}`,
  ms: minuter * 60000, reviews, cards, subject, user: "tom",
});
const RECS = [
  pass(2025, 12, 30, 20, 0, "Italienska", 50, 60, 20),       // förra året – ska inte räknas
  pass(2026, 9, 29, 21, 10, "Italienska", 10, 12, 5),        // tisdag
  pass(2026, 9, 30, 21, 30, "Italienska", 20, 25, 10),       // onsdag
  pass(2026, 10, 1, 7, 0, "Rumänska resan", 5, 5, 120),      // torsdag · passet lämnat öppet i två timmar
  pass(2026, 10, 1, 21, 5, "Rumänska grund", 15, 20, 6),
  pass(2026, 11, 15, 10, 0, "Italienska", 30, 40, 9),        // söndag
  pass(2026, 11, 15, 21, 0, "Gammalt ämne", 4, 4, 1),        // ämnet finns inte kvar
  pass(2026, 11, 16, 8, 0, null, 6, 6, 0),                   // måndag · pass utan ämne
];
const SRS = {
  "a|a-sv|f2b": { box: 5 }, "a|a-sv|b2f": { box: 1 },        // sitter – bästa riktningen räknas
  "b|b-sv|f2b": { box: 3 },                                  // på väg
  "c|c-sv|f2b": { box: 7 },                                  // sitter, men är inte nytt i år
  "e|e-sv|b2f": { box: 2 },                                  // på väg
};
const FS = { "a|a-sv": "2026-09-29", "b|b-sv": "2026-09-30", "c|c-sv": "2025-12-30", "d|d-sv": "2026-10-01", "e|e-sv": "2026-10-01" };

grupp("Året med Flippa – siffrorna");

const D = aret.aretsData(RECS, AMNEN, SRS, FS, 2026);

test("bara årets pass räknas", () => {
  lika([D.pass, D.kort, D.svar, D.dagar], [7, 90, 112, 5], "pass, kort, svar, dagar");
  lika([D.fran, D.till], ["2026-09-29", "2026-11-16"], "första och sista dag");
});

test("ett pass som lämnats öppet blir högst 30 minuter", () => {
  // 5 + 10 + 30 (kapat från 120) + 6 + 9 + 1 + 0
  lika(D.minuter, 61);
});

test("dagarna med flest kort, tidigast först vid lika", () => {
  lika(D.toppDagar, [{ d: "2026-11-15", kort: 34 }, { d: "2026-09-30", kort: 20 }, { d: "2026-10-01", kort: 20 }]);
});

test("längsta sviten går över ett månadsskifte", () => {
  lika(D.svit, { n: 3, fran: "2026-09-29", till: "2026-10-01" });
});

test("vanligaste klockslaget och flitigaste veckodagen", () => {
  lika(D.timme, 21, "fyra av sju pass började 21-någonting");
  lika(D.veckodag, 0, "söndag: 34 kort");
});

test("två ämnen i samma språk är ETT språk, okända ämnen hålls utanför", () => {
  lika(D.sprak.map((g) => [g.id, g.namn, g.kort, g.andel, g.nya]),
    [["it", "Italienska", 60, 0.75, 2], ["ro", "Rumänska", 20, 0.25, 2]]);
});

test("årets nykomling är språket som kom till under året", () => {
  lika(D.nykomling, { namn: "Rumänska", d: "2026-10-01" });
});

test("nya ord: bara årets, varje ord en gång, bästa riktningen avgör", () => {
  lika(D.nya, 4, "a, b, d och e – c är från förra året, f har aldrig flippats");
  lika(D.steg, { sitter: 1, pavag: 2, farska: 1 });
});

test("månad för månad", () => {
  lika(D.manader, [{ m: 8, kort: 30 }, { m: 9, kort: 20 }, { m: 10, kort: 40 }]);
});

grupp("Året med Flippa – ett enda språk");

const ETT = aret.aretsData(RECS.filter((r) => r.subject === "Italienska"), [AMNEN[0]], SRS, FS, 2026);

test("ett språk ger ingen nykomling och ingen språkskärm", () => {
  lika(ETT.sprak.map((g) => [g.id, g.kort, g.andel]), [["it", 60, 1]]);
  lika(ETT.nykomling, null);
  lika(aret.aretSidIds(ETT), ["start", "nya", "dagen", "manaden", "summering"], "månadsskärmen ersätter språkskärmen");
});

test("flera språk ger språkskärmen", () => {
  lika(aret.aretSidIds(D), ["start", "nya", "dagen", "spraken", "summering"]);
});

test("utan nya ord och med en enda månad faller de skärmarna bort", () => {
  const bara = aret.aretsData([RECS[5]], [AMNEN[0]], {}, {}, 2026);
  lika(bara.nya, 0);
  lika(aret.aretSidIds(bara), ["start", "dagen", "summering"]);
});

test("ett ämne utan språk blir en egen grupp, inte ett språk", () => {
  const morse = aret.aretsData([pass(2026, 12, 1, 9, 0, "Morse", 8, 8, 3)], [{ name: "Morse", lessons: [] }], {}, {}, 2026);
  lika(morse.sprak.map((g) => [g.namn, g.sprak, g.kort]), [["Morse", false, 8]]);
});

test("ett raderat ämne med känt språknamn räknas ändå som språk", () => {
  const fr = aret.aretsData([pass(2026, 12, 1, 9, 0, "Franska", 8, 8, 3)], [], {}, {}, 2026);
  lika(fr.sprak.map((g) => [g.id, g.namn]), [["fr", "Franska"]]);
});

grupp("Året med Flippa – när och för vem");

test("öppet i december och januari, annars inte", () => {
  lika(aret.aretsAr(new Date(2026, 11, 7)), 2026, "december → innevarande år");
  lika(aret.aretsAr(new Date(2027, 0, 31)), 2026, "januari → förra året");
  lika(aret.aretsAr(new Date(2026, 10, 30)), null, "november");
  lika(aret.aretsAr(new Date(2027, 1, 1)), null, "februari");
});

test("tröskeln: tio övade dagar för berättelsen", () => {
  lika(aret.aretsLage({ dagar: 10 }), "berattelse");
  lika(aret.aretsLage({ dagar: 9 }), "rad", "under tröskeln: bara raden i Statistik");
  lika(aret.aretsLage({ dagar: 0 }), null);
});

test("genitiv, datum och tusental", () => {
  lika(["Tom", "Lucas", "Max"].map(aret.aretGenitiv), ["Toms", "Lucas", "Max"]);
  lika([aret.aretDatum("2026-08-14"), aret.aretDatum("2026-08-14", true)], ["14 augusti", "14 aug"]);
  lika([131, 1840, 12840].map(aret.aretTal), ["131", "1 840", "12 840"]);
});

test("delningen skickar bara bilden – ingen länk, ingen text", () => {
  const src = funktion("app.js", "aretDela");
  sant(src.includes("navigator.share({ files: [fil] })"), "share() ska få filen och inget annat");
  sant(!/\b(url|text|title)\s*:/.test(src), "hittade url/text/title i aretDela()");
});

test("typsnittet finns i repot och i service workerns lista (offline)", () => {
  const rot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const filer = [...las("style.css").matchAll(/url\("(fonts\/[^"]+)"\)/g)].map((m) => m[1]);
  sant(filer.length > 0, "hittade inget typsnitt i style.css");
  for (const fil of filer) {
    sant(existsSync(join(rot, fil)), `${fil} saknas i repot`);
    sant(las("sw.js").includes(`"./${fil}"`), `${fil} saknas i ASSETS i sw.js`);
  }
});

test("bannern i Statistik är gul bara året ut, stillsam i januari", () => {
  lika(aret.aretBannerSort(new Date(2026, 11, 1)), "gul", "1 december");
  lika(aret.aretBannerSort(new Date(2026, 11, 31)), "gul", "nyårsafton");
  lika(aret.aretBannerSort(new Date(2027, 0, 1)), "stilla", "nyårsdagen");
  lika(aret.aretBannerSort(new Date(2027, 0, 31)), "stilla", "31 januari");
  lika(aret.aretBannerSort(new Date(2027, 1, 1)), null, "februari");
});

test("bannern ligger ovanför ämnesväljaren i Statistik", () => {
  const src = las("app.js");
  sant(src.indexOf('id="st-aret"') > 0 && src.indexOf('id="st-aret"') < src.indexOf('id="st-scope"'),
    "annars ser året ut att gälla bara det valda ämnet");
});

test("svep i sidled bläddrar, men inte ett tryck eller ett drag på höjden", () => {
  lika(aret.aretSvep(-80, 5), 1, "svep åt vänster → nästa");
  lika(aret.aretSvep(80, -5), -1, "svep åt höger → tillbaka");
  lika(aret.aretSvep(-12, 3), 0, "ett tryck med lite darr");
  lika(aret.aretSvep(-60, 90), 0, "mest på höjden");
  lika(aret.aretSvep(0, 0), 0, "stilla");
});

test("Dela året visar bilden först – delningen sker från förhandsvisningen", () => {
  const anrop = [];
  const spion = (namn) => (...a) => anrop.push(a.length ? `${namn}(${a.join(",")})` : namn);
  const { aretKlick } = sandlada([funktion("app.js", "aretKlick")], {
    aretSveptes: 0,
    aretStang: spion("stang"), aretGa: spion("ga"), aretDela: spion("dela"),
    aretVisaBild: spion("visaBild"), aretStangBild: spion("stangBild"),
  });
  const tryck = (vad) => { anrop.length = 0; aretKlick({ target: { closest: () => (vad ? { dataset: { aret: vad } } : null) } }); return anrop.join(" "); };
  lika(tryck("dela"), "visaBild", "Dela året öppnar förhandsvisningen, delar inte direkt");
  lika(tryck("skicka"), "dela", "knappen i förhandsvisningen delar");
  lika(tryck("bildstang"), "stangBild", "Tillbaka och tryck utanför stänger förhandsvisningen");
  lika(tryck("bild"), "", "tryck på själva bilden bläddrar inte");
  lika(tryck(null), "ga(1)", "tryck på ytan i berättelsen = nästa");
  lika(tryck("om"), "ga(-99)", "Börja om");
});

test("släppt för alla profiler", () => {
  const { aretPa } = sandlada([konstant("app.js", "ARET_PROFILER"), funktion("app.js", "aretPa")], { currentUser: "lucas" });
  sant(aretPa(), "en annan profil än Tom ska också se året");
});

test("trasig data stoppar varken starten eller Statistik", () => {
  // Skräp som kan ligga i en gammal enhet: poster utan datum, ämnen utan lektioner, kort utan text
  const skrap = [null, {}, { d: "2026-12-01" }, { d: "2026-13-45", ts: "x", cards: "många", ms: null, subject: 7 }, { d: "2026-12-02", ts: Date.now(), cards: 3, ms: 1000, subject: "Tomt" }];
  const amnen = [{ name: "Tomt" }, { name: "Halvt", lang: "it-IT", lessons: [null, {}, { cards: [null, {}, { front: "x" }] }] }];
  const ut = aret.aretsData(skrap, amnen, {}, {}, 2026);
  sant(ut && typeof ut.dagar === "number", "aretsData ska ge ett svar, inte kasta");
  lika(ut.kort, 3, "bara den hela posten har kort – skräpet får inte bli text i summan");
  aret.aretsLage(ut); aret.aretSidIds(ut);
  const src = las("app.js");
  for (const namn of ["aretVidStart", "aretBanner"]) {
    sant(funktion("app.js", namn).includes("catch (e)"), `${namn} ska fånga fel – den körs för alla profiler`);
  }
});
