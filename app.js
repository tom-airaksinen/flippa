"use strict";

/* =========================================================================
   Flippa – generisk glosapp
   Innehåll i Firebase (delas, synkas), SRS i localStorage (per enhet).
   ========================================================================= */

// ---- Firebase init ----
firebase.initializeApp(firebaseConfig);
const auth = firebase.auth();
const db = firebase.database();

// ---- DOM ----
const $ = (id) => document.getElementById(id);
const statusBanner = $("status-banner");
const screens = {
  subjects: $("subjects-screen"),
  lessons: $("lessons-screen"),
  editor: $("editor-screen"),
  training: $("training-screen"),
  congrats: $("congrats-screen"),
  settings: $("settings-screen"),
  gnugga: $("gnugga-screen"),
};

// ---- App-state ----
// Innehållscachen nycklas PER PROFIL. Appen prenumererar bara på den valda
// profilens områden (orderByChild("owner")), så en enhet lagrar exakt de profiler
// den faktiskt använts med – inte allas. Då kan man dessutom byta tillbaka till en
// profil man använt förut utan att hämta om, även offline.
const CACHE_PREFIX = "flippa-content-cache-v2:";
const CACHE_KEY_V1 = "flashcards-content-cache-v1"; // hela trädet – rensas en gång i boot()
function cacheKeyFor(owner) { return CACHE_PREFIX + (owner || "-"); }
let cacheOwner = null; // vems innehåll som ligger i minnet (undviker TDZ på currentUser i lsSet)

// Släpper innehållscacher när utrymmet tryter. De är REN cache – allt hämtas från
// Firebase igen – så de får alltid offras före riktig data (SRS, statistik).
function dropContentCaches(keepOwner) {
  const behall = keepOwner ? cacheKeyFor(keepOwner) : null;
  let n = 0;
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k && k.indexOf(CACHE_PREFIX) === 0 && k !== behall) { localStorage.removeItem(k); n++; }
  }
  return n;
}

// localStorage kan ta slut (iOS-taket ligger runt 5 MB, och HELA innehållsträdet
// – alla ägares områden – cachas här). Ett kast från setItem får aldrig stoppa
// appen: det slog tidigare ut hela svarshanteringen mitt i ett pass, så kortet
// kom tillbaka i stället för att gå vidare ("The quota has been exceeded").
// Innehållscachen är REN cache – den hämtas alltid från Firebase igen – så den
// offras först, sedan görs skrivningen om.
function isQuotaError(err) {
  return !!err && (err.name === "QuotaExceededError" ||
                   err.name === "NS_ERROR_DOM_QUOTA_REACHED" || err.code === 22);
}
let quotaNoticed = false;   // cachen har redan offrats en gång
let quotaToldUser = false;  // användaren har redan varnats detta besök
function lsSet(key, value) {
  try { localStorage.setItem(key, value); return true; }
  catch (err) {
    if (!isQuotaError(err)) { console.error("localStorage: kunde inte spara", key, err); return false; }
    // Cachen själv får aldrig tränga ut riktig data – misslyckas den, låt den vara.
    if (key.indexOf(CACHE_PREFIX) === 0) return false;
    try {
      // Steg 1: offra ANDRA profilers cacher (aktiv profil behåller sitt offline-läge).
      // Steg 2: räcker det inte, offra även den aktiva.
      if (!dropContentCaches(cacheOwner)) dropContentCaches(null);
      try { localStorage.setItem(key, value); }
      catch (_) { dropContentCaches(null); localStorage.setItem(key, value); }
      if (!quotaNoticed) {
        quotaNoticed = true;
        console.warn("localStorage fullt – innehållscacher rensades, skrivningen gjordes om");
      }
      return true;
    } catch (err2) {
      // Nu går det inte att spara ens efter att cachen offrats. Träningen fortsätter,
      // men framsteg fastnar inte – det får användaren veta, en gång, i stället för
      // att tro att allt sparas.
      if (!quotaToldUser) {
        quotaToldUser = true;
        console.error("localStorage fullt – kunde inte spara", key, err2);
        try { toast("Enhetens lagring är full – dina framsteg kan inte sparas", 5000, "error"); } catch (_) {}
      }
      return false;
    }
  }
}
// Fylls ur cachen så snart currentUser är känd (några rader ned) – cachen är
// per profil, så den kan inte läsas förrän vi vet vem som är vald.
let content = []; // [{id,name,order,owner,lessons:[{id,name,order,cards:[{id,front,back,order}]}]}]
let currentSubject = null;         // valt ämnesobjekt
let currentLessonId = null;        // lektion öppen i editorn
// Uppdaterings-skydd: ny app-version laddas inte om mitt i ett pass. Sätts när en
// ny service worker tar över; själva omladdningen sker först på en säker plats.
let pendingReload = false, swReloading = false;

// ---- Analytics (GoatCounter): lätta custom-events. Sidvisningar sköts av count.js. ----
const GC_ENDPOINT = "https://flippa.goatcounter.com/count";
// Språkkoden som suffix på pass-events, så statistiken kan svara på VILKET språk som
// flippas – inte bara hur mycket. Basdelen räcker (sv, es, fa); regionen säger inget.
// Ämnen utan språk (Morsekod, Learning science) får "ej-sprak".
function trackLang() {
  const kod = String(subjectLang(currentSubject) || "").split("-")[0].toLowerCase();
  return kod || "ej-sprak";
}

// Kön för events som loggas innan count.js finns. Skriptet läses async från nätet
// medan app.js kommer ur cachen, så det som loggas vid start (aret/oppnad/start)
// skickades tidigare ut i tomma intet. Kön töms när skriptet laddats. Kommer det
// aldrig (offline, annonsblockerare) slutar vi vänta efter TRACK_KO_FORSOK försök;
// det köade ligger kvar och följer med om skriptet ändå dyker upp senare.
const TRACK_KO_MAX = 20;
const TRACK_KO_VANTA_MS = 500;
const TRACK_KO_FORSOK = 60;          // 60 × 500 ms = 30 s
const TRACK_KO = { lista: [], timer: null, forsok: 0 };
function trackRedo() {
  return !!(window.goatcounter && window.goatcounter.count);
}
function trackSkicka(path) {
  try { window.goatcounter.count({ path: path, event: true }); } catch (_) {}
}
function trackTomKo() {
  TRACK_KO.timer = null;
  if (!trackRedo()) {
    if (++TRACK_KO.forsok < TRACK_KO_FORSOK) TRACK_KO.timer = setTimeout(trackTomKo, TRACK_KO_VANTA_MS);
    return;
  }
  const lista = TRACK_KO.lista;
  TRACK_KO.lista = [];
  lista.forEach((p) => trackSkicka(p));
}

function track(path, opts) {
  opts = opts || {};
  // Toms eget konto genererar aldrig statistik – han vill bara mäta ANDRAS användning.
  // (Sidvisningar tystas separat i index.html via no_onload; detta täcker alla events,
  // inkl. nav-eventen nedan som annars går direkt till endpointen förbi count.js.)
  if (currentUser === "tom") return;
  try {
    if (opts.nav) {
      // Slå upp/Bildsök navigerar bort (location.href) → keepalive så eventet hinner iväg.
      fetch(GC_ENDPOINT + "?p=" + encodeURIComponent(path) + "&e=true&rnd=" + Math.random().toString(36).slice(2),
            { mode: "no-cors", keepalive: true }).catch(function () {});
    } else if (trackRedo()) {
      if (TRACK_KO.lista.length) trackTomKo();   // skriptet kom efter att väntan gett upp
      trackSkicka(path);
    } else if (TRACK_KO.lista.length < TRACK_KO_MAX) {
      TRACK_KO.lista.push(path);
      if (!TRACK_KO.timer && TRACK_KO.forsok < TRACK_KO_FORSOK) TRACK_KO.timer = setTimeout(trackTomKo, TRACK_KO_VANTA_MS);
    }
  } catch (_) {}
}

// ---- Användare (lokal profilväljare – INTE inloggning/säkerhet) ----
// Varje område har en ägare (owner). Vald profil filtrerar vilka områden som visas.
// Lektioner ärver områdets ägare automatiskt. Lätt att utöka med fler profiler.
const USERS = [
  // Lösenordslås vid byte TILL profilen. Lagras som salt + SHA-256(salt+lösenord) i
  // stället för klartext – så lösenordet inte ligger öppet i repot. OBS: detta är
  // obfuskering, INTE säkerhet (kontrollen sker i klienten och kan kringgås av en
  // utvecklare; svaga lösenord kan gissas från hashen). Samma lösenord som förr.
  { id: "tom", name: "Tom", salt: "d500d5ba8b664b2c", lock: "9a8852d56d74c20688eadeffd44240fc13e931577bb63295d2275e6bca6b2142" },
  { id: "hedvig", name: "Hedvig", salt: "b3f757332b7f47af", lock: "2e60a8c419cc3ceba5348a34cd30a3aa05d3c8fcb118f04b39d07c10b5162fc7" },
  { id: "wille", name: "Wille", salt: "03a070125fe335a6", lock: "e4fa98ef9be108372f1bd359251f534a4116570f1c1d85222cf01fad25e09041" },
  { id: "karin", name: "Karin E", salt: "b2e4c8c9cacc19b6", lock: "47138489aa57b251761df5827680fc024f7212564b71e192fe5f4a24b7c05bf9" },
  { id: "martin", name: "Martin H", salt: "019f77985b46c8c5", lock: "dd3d1ccbe2ab3949137cc22f582d50d2e66898cce2ae05f61caf38e4e1620833" },
  { id: "maria", name: "Maria", salt: "9a9181985b110d03", lock: "ebb28041cad6b7717eacba4eff5db93bd8d28cd3827b2838006526efeeba9bb0" },
  { id: "harry", name: "Harry", salt: "da5f40ca984b5953", lock: "5de48f97abb9587bc7dcbae60b18861130b6cd9177137a35461e79a2cc200c23" },
  { id: "lucas", name: "Lucas", salt: "7d165322677e29d5", lock: "565fba8f4007823840e4a974165d11a2851fa85408f82d619cdc92e9edc6c4c5" },
  { id: "malin", name: "Malin", salt: "0ff549487fc54f38", lock: "d81e07ca9bbca8fc1ae2dd67180f860d8b742dd0904d043b71006dfbb839f738" },
  { id: "guest", name: "Gäst" },
];
// Verifierar inknappat lösenord mot salt+hash (Web Crypto SHA-256). Async.
async function verifyLock(u, pw) {
  if (!u || !u.lock) return true;
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode((u.salt || "") + pw));
    const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return hex === u.lock;
  } catch (_) { return false; }
}
const USER_KEY = "flippa-user";
let currentUser = localStorage.getItem(USER_KEY) || null; // null = ingen vald (ny enhet)
content = loadCachedContent(currentUser); // direktmålning vid kallstart (se boot())
applyTheme(); // sätt ev. rosa tema direkt (innan splash/render) om Hedvig är vald
function userName(id) { return (USERS.find((u) => u.id === id) || {}).name || ""; }
// Rosa tema gäller bara Hedvigs profil (sätter klass på <html> → CSS-variablerna byts)
function applyTheme() {
  document.documentElement.classList.toggle("theme-rosa", currentUser === "hedvig");
}
// Bara det FÖRSTA databassvaret får flytta skärmen (kallstart → senaste ämnet).
// Deklareras här, före setUser som nollställer den – en let i temporal dead zone
// hade kastat om profilen valdes innan deklarationen hunnit köras.
let forstaSvaret = true;

function setUser(id) {
  const bytte = id !== currentUser;
  currentUser = id;
  if (id) lsSet(USER_KEY, id); else localStorage.removeItem(USER_KEY);
  applyTheme();
  if (bytte) {
    // Måla direkt ur den nya profilens cache så bytet känns omedelbart, och flytta
    // sedan prenumerationen dit. Har profilen använts på enheten förut behövs ingen
    // hämtning alls – den är redan cachad.
    forstaSvaret = false;   // aktivt profilbyte – låt användaren vara kvar i listan
    content = loadCachedContent(id);
    cacheOwner = id;
    serverRaw = content.length ? denormalize(content) : null;
    if (contentAuthed) listenContent();
    if (id && !content.length && !navigator.onLine) {
      showStatus("Kan inte hämta " + userName(id) + "s innehåll offline");
    }
  }
  renderSubjects();
}
// Engångsfix: ge äldre områden (utan owner) en ägare efter namn. Skrivs till Firebase
// via den inloggade klienten, så alla enheter ser samma ägarskap sen.
const OWNER_MIGRATED_KEY = "flippa-owners-assigned-v1";
function migrateOwners() {
  if (localStorage.getItem(OWNER_MIGRATED_KEY)) return;
  content.forEach((s) => {
    if (s.owner) return;
    const n = (s.name || "").trim().toLowerCase();
    const owner = n === "spanska" ? "hedvig"
      : (n === "bahasa indonesia" || n === "ukrainska") ? "guest"
      : "tom";
    s.owner = owner; // sätt lokalt direkt så filtret funkar innan Firebase ekar tillbaka
    enqueue([{ op: "set", path: `${s.id}/owner`, value: owner }]);
  });
  lsSet(OWNER_MIGRATED_KEY, "1");
}

// ---- Språk (för uttal) ----
const LANG_OPTIONS = [
  { label: "Inget / ej språk", code: "" },
  { label: "Italienska", code: "it-IT" },
  { label: "Tyska", code: "de-DE" },
  { label: "Franska", code: "fr-FR" },
  { label: "Spanska", code: "es-ES" },
  { label: "Engelska", code: "en-GB" },
  { label: "Portugisiska", code: "pt-PT" },
  { label: "Ukrainska", code: "uk-UA" },
  { label: "Indonesiska", code: "id-ID" },
];
const LANG_GUESS = {
  italienska: "it-IT", tyska: "de-DE", franska: "fr-FR",
  spanska: "es-ES", engelska: "en-GB", portugisiska: "pt-PT", ukrainska: "uk-UA",
  indonesiska: "id-ID", "bahasa indonesia": "id-ID",
};
// Returnerar ämnets språkkod (explicit fält, annars gissning från namnet)
function subjectLang(s) {
  if (!s) return "";
  return s.lang || LANG_GUESS[(s.name || "").trim().toLowerCase()] || "";
}
// Gnugga inbäddad (testvecka B-lite): grammatikdrillen öppnas i en iframe inne i
// Flippa, för ämnen vars språk har en deployad Gnugga – just nu bara rumänska.
// Gnugga-repot rörs inte; framstegen bor i Gnuggas egna localStorage-nycklar.
// Plan, protokoll och skavlogg: docs/flippa-x-gnugga.md.
// OBS: måste vara SAMMA ORIGIN som Flippa (flippa.tomairaksinen.se) – därför en
// snapshot i det här repot under gnugga/ (synkas med scripts/synka-gnugga.sh) och
// inte Gnuggas github.io-URL. Cross-origin-iframes får flyktig, partitionerad
// lagring i iOS standalone-PWA:er, och lagringsbryggan kan inte läsa dem alls.
const GNUGGA_APPS = window.GNUGGA_APPS_OVERRIDE || { ro: "gnugga/" };
function gnuggaLangKey(s) {
  const p = (subjectLang(s) || "").slice(0, 2).toLowerCase();
  return GNUGGA_APPS[p] ? p : null;
}
function gnuggaUrlFor(s) {
  const p = gnuggaLangKey(s);
  return p ? GNUGGA_APPS[p] : null;
}
// Glosor/Grammatik-vyn på ämnesskärmen. Nollställs till Glosor vid ämnesbyte,
// men överlever omritningar (due-räknare, retur från Gnugga) inom samma ämne.
let lessonsView = "glosor";
let lessonsViewSubjectId = null;
// Flagga-emoji per språk (tomt om inget språk)
const LANG_FLAG = {
  "sv": "🇸🇪", "sv-SE": "🇸🇪",
  "it-IT": "🇮🇹", "de-DE": "🇩🇪", "fr-FR": "🇫🇷", "es-ES": "🇪🇸",
  "en-GB": "🇬🇧", "pt-PT": "🇵🇹", "uk-UA": "🇺🇦", "id-ID": "🇮🇩",
  // Franska varianter → franska flaggan (annars ger t.ex. fr-CA 🇨🇦 via regionkoden)
  "fr-CA": "🇫🇷", "fr-BE": "🇫🇷", "fr-CH": "🇫🇷",
};
// Flagga från språkkodens regiondel (t.ex. "ru-RU" → 🇷🇺) via regional indicator-
// symboler, så alla språk med en landskod får flagga – inte bara en handplockad lista.
function flagForLang(code) {
  if (!code) return "";
  if (LANG_FLAG[code]) return LANG_FLAG[code]; // ev. handplockad som säker override
  const region = String(code).split("-").slice(1).find((p) => /^[A-Za-z]{2}$/.test(p));
  if (!region) return "";
  const R = region.toUpperCase();
  return String.fromCodePoint(...[...R].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}
function subjectFlag(s) {
  return flagForLang(subjectLang(s));
}

// --- Genus i AI-prompten -------------------------------------------------
// Många språk har substantivgenus, och en glosa blir mer användbar om genus syns
// på den utländska sidan. Hur genus visas skiljer sig åt:
//   "article" – bestämd artikel avslöjar genus (romanska, tyska, nederländska, grekiska)
//   "marker"  – genus finns men ingen artikel visar det → be modellen ange m/f/n
// Språk utan grammatiskt genus (engelska, finska, turkiska, japanska, kinesiska,
// koreanska, indonesiska …) saknas medvetet → inget tillägg. Basdelen av koden
// (före "-") används som nyckel, så både "de" och "de-DE" träffar.
const GENDER_STRATEGY = {
  // Genus syns på bestämd artikel
  de: "article", nl: "article",                       // der/die/das · de/het
  fr: "article", it: "article", es: "article",        // le/la · il/lo/la · el/la
  pt: "article", ca: "article", gl: "article",        // o/a · el/la · o/a
  el: "article",                                       // ο/η/το
  // Genus finns men ingen (framförställd) artikel visar det → be om explicit markering
  ru: "marker", uk: "marker", be: "marker",
  pl: "marker", cs: "marker", sk: "marker",
  bg: "marker", mk: "marker", sr: "marker", hr: "marker", bs: "marker", sl: "marker",
  lt: "marker", lv: "marker",
  ro: "marker", is: "marker",
  hi: "marker", bn: "marker", pa: "marker", mr: "marker",
  ar: "marker", he: "marker",
};
// För "marker"-språk med en förutsägbar genusregel: be modellen markera BARA
// undantagen i stället för varje ord (renare + förstärker regeln pedagogiskt).
// "Avviker från regeln" självkorrigerar snyggt: ett ryskt -ь-ord som är feminint
// avviker från "konsonant = maskulinum" → markeras; ett maskulint -ь-ord matchar
// → markeras inte. Bara språk vars regel är trygg att formulera på en rad tas med;
// övriga marker-språk (cs, sk, sydslaviska, baltiska, semitiska …) markerar allt.
const GENDER_RULE = {
  ru: "genus följer normalt ändelsen (-а/-я = femininum, konsonant = maskulinum, -о/-е = neutrum)",
  uk: "genus följer normalt ändelsen (-а/-я = femininum, konsonant = maskulinum, -о/-е = neutrum)",
  pl: "genus följer normalt ändelsen (-a = femininum, konsonant = maskulinum, -o/-e/-ę = neutrum)",
};
function genderPromptNote(code) {
  const base = String(code || "").split("-")[0].toLowerCase();
  const strat = GENDER_STRATEGY[base];
  if (strat === "article")
    return " För substantiv: ta med bestämd artikel så genus framgår, men håll den svenska sidan i obestämd form.";
  if (strat === "marker") {
    const rule = GENDER_RULE[base];
    if (rule)
      return ` För substantiv: ${rule}. Ange genus (m/f/n) i parentes ENDAST när ordet avviker från regeln. Håll den svenska sidan neutral.`;
    return " För substantiv: ange genus (m/f/n) i parentes efter ordet, men håll den svenska sidan neutral.";
  }
  return "";
}

// Svenskt språknamn för en BCP-47-kod (t.ex. "it-IT" → "Italienska") via Intl.
function langLabel(code) {
  if (!code) return "Inget / ej språk";
  const base = String(code).split("-")[0].toLowerCase();
  try {
    const n = new Intl.DisplayNames(["sv"], { type: "language" }).of(base);
    if (n && n.toLowerCase() !== base) return n.charAt(0).toUpperCase() + n.slice(1);
  } catch (_) {}
  return code;
}

// Språk appen har stöd för i AI-prompten (exempelrader, ev. genusregel) men som
// enheten kan sakna röst för. Persiska, isländska och flera slaviska språk finns inte
// som TTS-röst på iPhone – utan den här listan gick de inte ens att VÄLJA, och då föll
// AI-prompten, uppslaget och flaggan bort för ett område som i övrigt fungerar fint.
// Regiondelen finns för flaggans skull (flagForLang läser den).
const KNOWN_LANGS = [
  "ar-SA", "bg-BG", "bs-BA", "ca-ES", "cs-CZ", "da-DK", "de-DE", "el-GR", "en-GB",
  "es-ES", "et-EE", "fa-IR", "fi-FI", "fr-FR", "gl-ES", "he-IL", "hi-IN", "hr-HR",
  "hu-HU", "id-ID", "is-IS", "it-IT", "ja-JP", "ko-KR", "lt-LT", "lv-LV", "mk-MK",
  "ms-MY", "nb-NO", "nl-NL", "pl-PL", "pt-PT", "ro-RO", "ru-RU", "sk-SK", "sl-SI",
  "sr-RS", "sv-SE", "sw-KE", "th-TH", "tr-TR", "uk-UA", "vi-VN", "zh-CN",
];

// Språkalternativ för väljaren: enhetens röstspråk FÖRST (de ger uttal), sedan övriga
// språk appen kan – märkta så man ser att uttalet saknas. Svenska namn, alfabetiskt,
// "Inget / ej språk" överst.
function langOptionsForPicker(selected) {
  const byBase = new Map(); // 'it' -> 'it-IT'
  const voices = ("speechSynthesis" in window) ? (speechSynthesis.getVoices() || []) : [];
  voices.forEach((v) => {
    if (!v.lang) return;
    const code = v.lang.replace("_", "-");
    const base = code.slice(0, 2).toLowerCase();
    if (base && !byBase.has(base)) byBase.set(base, code);
  });
  // Fallback om rösterna inte hunnit laddas än: kuraterad grundlista
  if (!byBase.size) LANG_OPTIONS.forEach((o) => { if (o.code) byBase.set(o.code.slice(0, 2).toLowerCase(), o.code); });
  const medRost = new Set(byBase.keys()); // språk enheten kan uttala
  // Språk utan röst här: valbara, men märkta. Rösten är ett plus, inte ett krav –
  // korten, lådorna, prio och AI-prompten fungerar lika bra utan den.
  KNOWN_LANGS.forEach((code) => {
    const base = code.slice(0, 2).toLowerCase();
    if (!byBase.has(base)) byBase.set(base, code);
  });
  // Behåll nuvarande val exakt (så koden inte tyst ändras när man sparar)
  if (selected) byBase.set(selected.slice(0, 2).toLowerCase(), selected);
  const items = [...byBase.values()].map((code) => {
    const flag = flagForLang(code);
    const namn = langLabel(code);
    const stum = !medRost.has(code.slice(0, 2).toLowerCase());
    return { value: code, label: (flag ? flag + " " : "") + namn + (stum ? " · inget uttal" : ""), sortKey: namn };
  });
  items.sort((a, b) => a.sortKey.localeCompare(b.sortKey, "sv"));
  return [{ value: "", label: "Inget / ej språk" }, ...items];
}

// =========================================================================
//  SRS-lager (localStorage) – graderad Leitner
// =========================================================================
const SRS_KEY = "flashcards-srs-v1";
let srs = JSON.parse(localStorage.getItem(SRS_KEY) || "{}");

// Lådintervall i dagar (låda 1..7). Box 0 = ny (förfaller direkt). Låda 7 (64 dagar,
// A5) lyfter taket så mogna ord inte trängs ihop på 32 dagar och dominerar "Dags att öva".
const BOX_INTERVALS = { 1: 1, 2: 2, 3: 4, 4: 8, 5: 16, 6: 32, 7: 64 };
const MAX_BOX = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
// Snäpp en tidsstämpel till lokal midnatt (00:00 i enhetens tidszon). Används för
// förfallodatum så att "förfallna idag" blir tillgängliga från morgonen, inte vid
// klockslaget man råkade plugga.
function startOfLocalDay(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); }

function saveSRS() {
  lsSet(SRS_KEY, JSON.stringify(srs));
}

// SRS nycklas på ORDET (utländskt + svenska), inte på kort-ID:t. Då delar samma ord
// sin inlärning mellan lektioner – och eftersom lagringen är per ENHET (inte per
// profil) även mellan områden och profiler. Kopierar man ett område till en annan
// profil på samma telefon följer progressen alltså med av sig själv. Olika översättning = olika nyckel, så homonymer
// (t.ex. "tra/fra" = om / mellan) hålls isär eftersom baksidan skiljer sig.
function normPart(s) {
  return (s || "").trim().toLowerCase().replace(/\s+/g, " ");
}
function srsKey(card, dir) {
  return `${normPart(card.front)}|${normPart(card.back)}|${dir}`;
}

function getEntry(card, dir) {
  const k = srsKey(card, dir);
  if (!srs[k]) srs[k] = { box: 0, due: 0, lastSeen: 0 };
  return srs[k];
}

// "Dags att öva" = introducerade ord (låda ≥ 1) vars datum passerat.
// Nya, aldrig tränade ord (låda 0) räknas inte – dem lär man in i lektionen.
function isDue(card, dir, now) {
  const e = getEntry(card, dir);
  return e.box >= 1 && e.due <= now;
}

// Förfallen att öva NU givet vald riktning. Räkning av "dags att öva" och själva
// passet måste använda SAMMA riktningslogik – annars kan taggen visa t.ex. 10
// (förfallna i b2f) medan ett f2b-pass inte hittar något ("ur synk").
function isDueNow(card, dirMode, now) {
  if (dirMode === "mixed") return isDue(card, "f2b", now) || isDue(card, "b2f", now);
  return isDue(card, dirMode, now);
}

// grade: "fail" | "good" | "easy" | "hard"
function gradeCard(card, dir, grade) {
  const wasNew = isNewCard(card); // mät INNAN mutation: nytt kort = båda lådor i 0
  const e = getEntry(card, dir);
  const now = Date.now();
  if (grade === "fail" || grade === "hard") {
    e.box = 1;
    e.due = now; // dyker upp igen idag
  } else if (grade === "easy" && (e.box || 0) === 0) {
    // A1 "kunde direkt": ett HELT nytt ord (låda 0) som svaras 👆 kan väldigt bra kan
    // man ju redan → hoppa direkt till låda 4 (8 dagar) i stället för låda 2, så man
    // slipper tröska banala ord genom systemet. Får ändå en kontrollrepetition.
    e.box = 4;
    e.due = startOfLocalDay(now + BOX_INTERVALS[e.box] * DAY_MS);
  } else {
    // kan = +1 låda, kan väldigt bra = +2. Nytt ord + "kan" → låda 1 = tidigast imorgon.
    const step = grade === "easy" ? 2 : 1;
    e.box = Math.min(MAX_BOX, (e.box || 0) + step);
    e.due = startOfLocalDay(now + BOX_INTERVALS[e.box] * DAY_MS); // förfaller vid lokal midnatt
  }
  e.lastSeen = now;
  saveSRS();
  if (wasNew) {
    markFirstStudied(card); // stämpla första studietillfället (en gång per kort)
    // Kunde du ett nytt ord direkt (kan/kan bra) räknas det INTE mot dagskvoten – det
    // friar en plats så nästa nya ord kan flöda in (auto-passet "Dags att öva").
    if (grade === "good" || grade === "easy") freeNewCardSlot(card);
  }
}

// Ett kort är "nytt" (aldrig tränat) när BÅDA riktningarna ligger i låda 0.
function isNewCard(c) {
  return getEntry(c, "f2b").box === 0 && getEntry(c, "b2f").box === 0;
}

// "Första gången studerat"-datum per kort: sätts EN gång, när ett nytt kort (låda 0)
// graderas första gången. Riktningsoberoende nyckel → räknas en gång per kort. Driver
// statistiken "nya ord" per period. Kort som redan var inlärda när spårningen infördes
// stämplas aldrig (de var inte nya då) och räknas därför inte som nya.
const FIRST_STUDIED_KEY = "flippa-firststudied-v1";
function loadFirstStudied() {
  try { return JSON.parse(localStorage.getItem(FIRST_STUDIED_KEY) || "{}") || {}; } catch { return {}; }
}
function cardKeyOf(c) { return `${normPart(c.front)}|${normPart(c.back)}`; }

// ---- Sökning: diakritikblind på målspråket, exakt på svenskan -------------
// "bra" ska hitta brâ/bră – man minns sällan vilket tecken ordet hade. Men SVENSKAN
// får inte vikas: då skulle "ram" träffa "kräm" (kräm → kram, som innehåller ram).
// Därför viks bara framsidan och böjningen, aldrig baksidan.
// Vikningen är TECKEN FÖR TECKEN och behåller längden, så träffens index gäller även
// i originaltexten (markeringen i träfflistan pekar annars fel).
const FOLD_EXTRA = { ø: "o", Ø: "O", ł: "l", Ł: "L", đ: "d", Đ: "D", ð: "d", Ð: "D" }; // saknar NFD-uppdelning
function foldDia(str) {
  return String(str || "").replace(/[^\x00-\x7F]/g, (ch) => {
    const bas = ch.normalize("NFD").replace(/\p{M}/gu, "");
    return bas.length === 1 ? bas : (FOLD_EXTRA[ch] || ch); // flertecknigt (ß, æ …) lämnas
  });
}
function foldLower(str) { return foldDia(str).toLowerCase(); }
// q = redan trimmad och gemener. Returnerar true om kortet matchar sökningen.
function cardMatchesQuery(c, q) {
  return foldLower(c.front).includes(foldDia(q))
    || String(c.back || "").toLowerCase().includes(q)
    // böjningen är sökbar: stamväxlande ord (fată → fete) hittas annars bara
    // om man råkar minnas grundformen
    || foldLower(c.form || "").includes(foldDia(q));
}
function markFirstStudied(card) {
  const k = cardKeyOf(card);
  const m = loadFirstStudied();
  if (!m[k]) { m[k] = todayStr(); lsSet(FIRST_STUDIED_KEY, JSON.stringify(m)); }
}

// =========================================================================
//  Flipp-mål: distinkta "ord + riktning" per dag (150) och per vecka (1000).
//  Enhet = cardKey|dir. Samma ord åt två håll = två enheter; samma håll upprepat
//  (t.ex. efter felsvar) = en. Räknas PER ÄMNE och per profil.
// =========================================================================
const UNITS_KEY = "flippa-units-v1";          // dagsmängder: user → subject → datum → [cardKey|dir]
// Hur många dagar dagsmängderna sparas. 35 = 30-dagarsfönstret plus marginal, så
// 7- och 30-dagarsmåtten kan avdubblas på riktigt (samma ord två dagar = ett ord).
// Rullande, alltså självstädande: ~1 kB per aktiv dag och ämne, inget som växer
// för evigt. Därför finns inget exakt "Totalt" – se uniqueUnitsDistinct.
const UNIT_SET_DAYS = 35;
const UNITCOUNT_KEY = "flippa-unitcount-v1";  // långsiktigt: user → subject → datum → antal (för heatmap)
function loadLS(key) { try { return JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch { return {}; } }

// Prestationsnivåer – inställbara per profil. Default: se DEFAULT_DAY_TIERS nedan.
// Allt (taggar, toaster, Klar-skärm, heatmapens guldprick) läser dessa live.
const LEVELS_KEY = "flippa-levels-v1";
// Startnivåer för den som inte ställt in egna. Sänkta 2026-09-26 från 100/150/250
// och 1000: den lägsta dagsnivån är också DAGENS MÅL (dailyGoal), och 100 ord kräver
// flera pass – en ny användare ska kunna nå målet på ett pass och få fira det.
const DEFAULT_DAY_TIERS = [50, 100, 150];
const DEFAULT_WEEK_GOAL = 500;
function levels() {
  const o = loadLS(LEVELS_KEY)[unitUser()] || {};
  let days = Array.isArray(o.days) && o.days.length === 3 ? o.days.map((n) => parseInt(n, 10)) : null;
  if (!days || days.some((n) => !Number.isFinite(n) || n < 1)) days = DEFAULT_DAY_TIERS.slice();
  let week = parseInt(o.week, 10);
  if (!Number.isFinite(week) || week < 1) week = DEFAULT_WEEK_GOAL;
  return { days, week };
}
function dayTiers() { return levels().days; }
function dailyGoal() { return levels().days[0]; } // lägsta dagsnivån = "dagens mål"
function weeklyGoal() { return levels().week; }
// Emoji per dagsnivå (nivå 1/2/3). Både nivåinställningen och Klar-skärmen läser dessa.
const DAY_TIER_ICONS = ["💪", "⚡️", "🥇"];
// Ikonen för antal kort idag = högsta uppnådda dagsnivå (💪 → ⚡️ → 🥇).
function dayTierIcon(count) {
  const t = dayTiers();
  return count >= t[2] ? DAY_TIER_ICONS[2] : count >= t[1] ? DAY_TIER_ICONS[1] : DAY_TIER_ICONS[0];
}
function saveLevels(days, week) {
  const o = loadLS(LEVELS_KEY);
  o[unitUser()] = { days, week };
  lsSet(LEVELS_KEY, JSON.stringify(o));
}
function unitUser() { return currentUser || "guest"; }
function ymdLocal(d) { return d.toLocaleDateString("sv-SE"); }
// Datumsträngar mån–sön för veckan som innehåller idag
function currentWeekDates() {
  const t = new Date(); t.setHours(12, 0, 0, 0);
  const mon = new Date(t); mon.setDate(t.getDate() - ((t.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => { const d = new Date(mon); d.setDate(mon.getDate() + i); return ymdLocal(d); });
}

// Registrera en flipp. Returnerar { dayCount, weekCount, crossedDay, crossedWeek }.
function recordUnitFlip(card, dir) {
  const sid = currentSubject && currentSubject.id;
  if (!sid) return null;
  const user = unitUser();
  const today = todayStr();
  const unit = `${cardKeyOf(card)}|${dir}`;

  // Dagsmängder (rullande fönster, se UNIT_SET_DAYS)
  const units = loadLS(UNITS_KEY);
  const us = ((units[user] || (units[user] = {}))[sid] || (units[user][sid] = {}));
  const week = currentWeekDates();
  const keepFrom = ymdLocal((() => { const d = new Date(); d.setDate(d.getDate() - (UNIT_SET_DAYS - 1)); return d; })());
  Object.keys(us).forEach((d) => { if (d < keepFrom) delete us[d]; });
  // Dagsposten ska vara en array. Är den det inte (trasig eller äldre form i
  // localStorage) skulle .includes() kasta och slå ut hela svarshanteringen.
  if (!Array.isArray(us[today])) us[today] = [];
  const dayArr = us[today];
  const isNew = !dayArr.includes(unit);
  if (isNew) dayArr.push(unit);
  const distinctWeek = new Set();
  week.forEach((d) => { if (Array.isArray(us[d])) us[d].forEach((k) => distinctWeek.add(k)); });
  lsSet(UNITS_KEY, JSON.stringify(units));

  const dayCount = dayArr.length, weekCount = distinctWeek.size;

  // Långsiktig dagssiffra (för heatmap), rensad ~140 dagar
  const counts = loadLS(UNITCOUNT_KEY);
  const cs = ((counts[user] || (counts[user] = {}))[sid] || (counts[user][sid] = {}));
  cs[today] = dayCount;
  const cutoff = ymdLocal((() => { const d = new Date(); d.setDate(d.getDate() - 140); return d; })());
  Object.keys(cs).forEach((d) => { if (d < cutoff) delete cs[d]; });
  lsSet(UNITCOUNT_KEY, JSON.stringify(counts));

  recordAchv(user, sid, dayCount, weekCount); // livstidshistorik för prestationer

  // dagströskel som passerades just nu (se dayTiers) – för firande-toast
  const dayCrossed = isNew && dayTiers().includes(dayCount) ? dayCount : 0;
  return { dayCount, weekCount, dayCrossed, crossedWeek: isNew && weekCount === weeklyGoal() };
}

// Läs dagens + veckans distinkta för ett ämne (read-only, för Klar-skärmen)
function getUnitProgress(sid) {
  const us = ((loadLS(UNITS_KEY)[unitUser()] || {})[sid]) || {};
  const dayCount = (us[todayStr()] || []).length;
  const wk = new Set(); currentWeekDates().forEach((d) => (us[d] || []).forEach((k) => wk.add(k)));
  return { dayCount, weekCount: wk.size };
}

const KORT_MODE_KEY = "flippa-kort-mode"; // "kort" (svep/repetitioner) | "unika"
// Exakt antal distinkta ord+riktning i perioden: dagsmängderna slås ihop till EN mängd,
// så ett ord du mött både måndag och onsdag räknas en gång. Dagar utan sparad mängd
// (äldre än fönstret, eller innan appen började spara dem) kan inte avdubblas – då
// används dagens summa i stället. Siffran blir alltså exakt för 7 och 30 dagar så fort
// fönstret hunnit fyllas, och är fram till dess densamma som förut för de äldsta dagarna.
function uniqueUnitsDistinct(subjects, cutoff) {
  const units = loadLS(UNITS_KEY)[unitUser()] || {};
  const cu = loadLS(UNITCOUNT_KEY)[unitUser()] || {};
  const set = new Set();
  let utanMangd = 0;
  subjects.forEach((s) => {
    const us = units[s.id] || {}, cs = cu[s.id] || {};
    Object.keys(cs).forEach((d) => {
      if (cutoff && d < cutoff) return;
      if (Array.isArray(us[d])) us[d].forEach((k) => set.add(s.id + "|" + k)); // ämnet i nyckeln: samma ord i två ämnen är två ord
      else utanMangd += cs[d];
    });
  });
  return set.size + utanMangd;
}

// =========================================================================
//  Prestationer (livstid): antal dagar med 100+/150+/250+ ord, veckor med 1000+
// =========================================================================
// Livstidshistorik som INTE rensas (unitcount rensas ~140 dagar). user → subject →
// { d:{datum:maxdagssiffra}, w:{ISO-vecka:maxveckosiffra} }. Skrivs vid varje flipp.
const ACHV_KEY = "flippa-achv-v1";

// ISO-veckonyckel "ÅÅÅÅ-Www" (måndagsstart, torsdagen avgör år/vecka)
function isoWeekKey(date) {
  const dt = new Date(date); dt.setHours(12, 0, 0, 0);
  dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7) + 3); // torsdagen i veckan
  const firstThu = new Date(dt.getFullYear(), 0, 4);
  firstThu.setDate(firstThu.getDate() - ((firstThu.getDay() + 6) % 7) + 3);
  const week = 1 + Math.round((dt - firstThu) / (7 * 86400000));
  return `${dt.getFullYear()}-W${String(week).padStart(2, "0")}`;
}

function achvSlot(achv, user, sid) {
  const a = ((achv[user] || (achv[user] = {}))[sid] || (achv[user][sid] = { d: {}, w: {} }));
  if (!a.d) a.d = {}; if (!a.w) a.w = {};
  return a;
}

// Uppdatera livstidshistoriken (max per dag/vecka) – anropas i recordUnitFlip
function recordAchv(user, sid, dayCount, weekCount) {
  const achv = loadLS(ACHV_KEY);
  const a = achvSlot(achv, user, sid);
  const today = todayStr();
  a.d[today] = Math.max(a.d[today] || 0, dayCount);
  const wk = isoWeekKey(new Date());
  a.w[wk] = Math.max(a.w[wk] || 0, weekCount);
  lsSet(ACHV_KEY, JSON.stringify(achv));
}

// Självläkande: bygg prestationernas DAG-räknare ur unitcount (~140 dgr) vid VARJE
// start. Idempotent (Math.max) → nollställs de nånsin (t.ex. localStorage-vräkning)
// men dagshistoriken finns kvar, återställs de automatiskt. Veckor kan inte återskapas
// (bara distinkt-per-vecka räknas, och den detaljen sparas bara för innevarande
// vecka) → de ackumuleras live framåt.
function backfillAchvDays() {
  const counts = loadLS(UNITCOUNT_KEY);
  const achv = loadLS(ACHV_KEY);
  let changed = false;
  Object.keys(counts).forEach((user) => Object.keys(counts[user]).forEach((sid) => {
    const a = achvSlot(achv, user, sid), cs = counts[user][sid];
    Object.keys(cs).forEach((d) => { const v = Math.max(a.d[d] || 0, cs[d]); if (v !== (a.d[d] || 0)) { a.d[d] = v; changed = true; } });
  }));
  if (changed) lsSet(ACHV_KEY, JSON.stringify(achv));
}

// Räkna prestationer för en scope (summerar per-ämnessiffror per dag/vecka)
function getAchievements(subjects) {
  const achv = loadLS(ACHV_KEY)[unitUser()] || {};
  const perDay = {}, perWeek = {};
  subjects.forEach((s) => {
    const a = achv[s.id] || {}, ad = a.d || {}, aw = a.w || {};
    Object.keys(ad).forEach((d) => { perDay[d] = (perDay[d] || 0) + ad[d]; });
    Object.keys(aw).forEach((w) => { perWeek[w] = (perWeek[w] || 0) + aw[w]; });
  });
  const dayVals = Object.values(perDay), weekVals = Object.values(perWeek);
  return {
    days: dayTiers().map((t) => dayVals.filter((v) => v >= t).length),
    weeks: weekVals.filter((v) => v >= weeklyGoal()).length,
  };
}

// Popup: ställ in nivåtrösklarna (per profil). Räknarna är livstidshistorik så de
// räknas bara om mot de nya trösklarna – ingen data går förlorad.
function openLevelsModal() {
  const lv = levels();
  const icos = DAY_TIER_ICONS;
  const dayRows = [0, 1, 2].map((i) =>
    `<label class="lvl-row"><span>${icos[i]} Nivå ${i + 1}</span><input type="number" inputmode="numeric" min="1" id="lvl-d${i}" value="${lv.days[i]}" autocomplete="off" /></label>`).join("");
  const m = openModal(`
    <h3>Ändra nivåer</h3>
    <p class="modal-hint">Antal kort som krävs för varje nivå. (Övar du samma kort åt samma håll flera gånger räknas det bara som ett.)</p>
    <div class="lvl-sec">PER DAG</div>
    ${dayRows}
    <div class="lvl-sec">PER VECKA</div>
    <label class="lvl-row"><span>🏆 Vecka</span><input type="number" inputmode="numeric" min="1" id="lvl-w" value="${lv.week}" autocomplete="off" /></label>
    <p class="lvl-reset-wrap"><button type="button" class="link-action" id="lvl-reset">Återställ till standard (${DEFAULT_DAY_TIERS.join("/")} · ${DEFAULT_WEEK_GOAL})</button></p>
    <div class="modal-actions">
      <button class="btn-secondary" id="lvl-cancel">Avbryt</button>
      <button class="btn-primary" id="lvl-save">Spara</button>
    </div>`);
  m.querySelector("#lvl-reset").onclick = () => {
    [0, 1, 2].forEach((i) => { m.querySelector(`#lvl-d${i}`).value = DEFAULT_DAY_TIERS[i]; });
    m.querySelector("#lvl-w").value = DEFAULT_WEEK_GOAL;
  };
  m.querySelector("#lvl-cancel").onclick = closeModal;
  m.querySelector("#lvl-save").onclick = () => {
    const d = [0, 1, 2].map((i) => parseInt(m.querySelector(`#lvl-d${i}`).value, 10));
    const w = parseInt(m.querySelector("#lvl-w").value, 10);
    if (d.some((n) => !Number.isFinite(n) || n < 1) || !Number.isFinite(w) || w < 1) {
      toast("Fyll i positiva heltal på alla nivåer", 3500, "error"); return;
    }
    if (!(d[0] < d[1] && d[1] < d[2])) { toast("Dagsnivåerna måste öka: nivå 1 < 2 < 3", 4000, "error"); return; }
    saveLevels(d, w);
    closeModal();
    renderStats(); // uppdatera trösklar + räknare direkt
  };
}

// =========================================================================
//  Favoriter (stjärnord) & pausade lektioner – personligt per profil
// =========================================================================
// Favoriter nycklas per ORD (cardKeyOf) så en stjärna följer ordet mellan lektioner.
// Paus lagras per lektions-id. Båda är PER PROFIL (nycklade på unitUser()).
// OBS: SRS är det INTE. `srs` är ett platt objekt per ENHET (flashcards-srs-v1),
// nycklat på front|back|riktning och aldrig omtilldelat vid profilbyte – samma ord
// delar alltså inlärning mellan lektioner, områden OCH profiler på samma enhet.
// Statistiken är däremot per profil (rec.user i commitSessionStats).
const FAV_KEY = "flippa-fav-v1";        // profil → [ordnyckel]
const PAUSED_KEY = "flippa-paused-v1";  // profil → [lektions-id]

function favList() { return loadLS(FAV_KEY)[unitUser()] || []; }
function isFavKey(key) { return favList().includes(key); }
function isFav(card) { return card ? isFavKey(cardKeyOf(card)) : false; }
function setFavKey(key, on) {
  const o = loadLS(FAV_KEY), u = unitUser();
  const set = new Set(o[u] || []);
  on ? set.add(key) : set.delete(key);
  o[u] = [...set];
  lsSet(FAV_KEY, JSON.stringify(o));
}
function toggleFav(card) { const on = !isFav(card); setFavKey(cardKeyOf(card), on); return on; }

// ---- Pausade ord (experimentellt, se PAUSORD_PROFILER) ----------------------
// Ett pausat ord är tyst: det räknas inte som förfallet, kommer inte med i något
// pass och försvinner direkt ur det pågående. SRS-lådan rörs INTE – återupptar man
// ordet ligger inlärningen kvar precis där den var. Nyckeln är ordet (cardKeyOf),
// samma som favoriter och SRS, så pausen följer ordet även mellan lektioner.
const PAUSORD_KEY = "flippa-pausade-ord-v1";   // profil → [ordnyckel]
// Stjärnan byts mot paus BARA för de här profilerna. Gästerna kan använda stjärnan
// och ska inte få en funktion de inte bett om.
const PAUSORD_PROFILER = ["tom", "maria", "lucas"];
function pausordPa() { return PAUSORD_PROFILER.includes(currentUser); }
function pausadeOrd() { return loadLS(PAUSORD_KEY)[unitUser()] || []; }
function ordPausat(card) {
  if (!card || !pausordPa()) return false;     // av för andra profiler → allt är aktivt
  return pausadeOrd().includes(cardKeyOf(card));
}
function setOrdPausat(card, pa) {
  const o = loadLS(PAUSORD_KEY), u = unitUser(), k = cardKeyOf(card);
  const lista = new Set(o[u] || []);
  if (pa) lista.add(k); else lista.delete(k);
  o[u] = [...lista];
  lsSet(PAUSORD_KEY, JSON.stringify(o));
}
function toggleOrdPaus(card) { const pa = !ordPausat(card); setOrdPausat(card, pa); return pa; }

// Får kortet vara med i ett pass? Prio-filtret OCH pausen. Allt som väljer kort går
// via den här, så ett pausat ord kan inte smita in någonstans.
function kortAktivt(c, sid) { return prioAllowed(c, sid) && !ordPausat(c); }

function pausedList() { return loadLS(PAUSED_KEY)[unitUser()] || []; }
function isLessonPaused(lid) { return pausedList().includes(lid); }
function setLessonPaused(lid, on) {
  const o = loadLS(PAUSED_KEY), u = unitUser();
  const set = new Set(o[u] || []);
  on ? set.add(lid) : set.delete(lid);
  o[u] = [...set];
  lsSet(PAUSED_KEY, JSON.stringify(o));
}
function toggleLessonPause(lid) { const on = !isLessonPaused(lid); setLessonPaused(lid, on); return on; }
// Lektioner som "Dags att öva" får dra ifrån (pausade exkluderas helt ur autopasset)
function activeLessons(subject) { return subject ? subject.lessons.filter((l) => !isLessonPaused(l.id)) : []; }

// =========================================================================
//  Daglig introduktion av nya ord (max 10/dag per ämne, proportionellt)
// =========================================================================
// "Dags att öva" tar in nya ord (låda 0) men släpper in högst 10 nya per dag
// och ämne, slumpat proportionellt över lektionerna. Uppsättningen väljs en
// gång per dag och persisteras (hård gräns – ingen påfyllning samma dag).
const NEW_INTRO_KEY = "flippa-newintro-v1";
const NEW_PER_DAY_KEY = "flippa-new-per-day";
// Antal nya kort per dag (inställbart, default 10). 0 = pausa nya ord. Eftersom dagens
// uppsättning väljs en gång och låses, slår en ändring igenom först nästa dag.
function newPerDay() {
  const n = parseInt(localStorage.getItem(NEW_PER_DAY_KEY), 10);
  return Number.isFinite(n) ? n : 10;
}

function todayStr() {
  return new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD i lokal tid
}

// ---- Prio per kort ----
// prio = relativ centralitet inom kortets tema: 1 = kärna, 2 = vanlig, 3 = nisch.
// Saknat/ogiltigt fält tolkas som 2 vid läsning men skrivs aldrig till Firebase –
// oklassat innehåll beter sig då exakt som före prio-funktionen (allt lika).
function cardPrio(c) { return c.prio === 1 || c.prio === 3 ? c.prio : 2; }
// Priofilter: personligt + per ämne (profil → ämnes-id → [nivåer]). Frånvarande = alla.
const PRIO_FILTER_KEY = "flippa-priofilter-v1";
function prioFilterFor(subjectId) {
  try {
    const arr = (JSON.parse(localStorage.getItem(PRIO_FILTER_KEY) || "{}")[unitUser()] || {})[subjectId];
    return Array.isArray(arr) && arr.length && arr.length < 3 ? arr : null; // null = alla nivåer
  } catch { return null; }
}
function setPrioFilter(subjectId, levels) {
  let all; try { all = JSON.parse(localStorage.getItem(PRIO_FILTER_KEY) || "{}"); } catch { all = {}; }
  const u = unitUser();
  all[u] = all[u] || {};
  if (!levels || levels.length >= 3) delete all[u][subjectId]; // alla valda = frånvarande (= alla)
  else all[u][subjectId] = levels.slice().sort();
  lsSet(PRIO_FILTER_KEY, JSON.stringify(all));
}
// Behörighet: kortets prio (frånvarande = 2) ∈ valda nivåer. Frånvarande filter = alla.
function prioAllowed(c, sid) {
  const id = sid || (currentSubject && currentSubject.id);
  if (!id) return true;
  const f = prioFilterFor(id);
  return !f || f.includes(cardPrio(c));
}
// Introduktionsvikter per prio: 15/4/1 → 75/20/5 när alla band har nya ord.
const PRIO_WEIGHTS = { 1: 15, 2: 4, 3: 1 };

// Viktat urval av n kort ur en pool enligt prio-banden (15/4/1, största-rest,
// spill i prio-ordning) – samma fördelningsprincip som todaysNewCards men utan
// lektionsdimensionen. Utan prio-data (allt band 2) = som förut.
// keepOrder: behåll poolens ordning inom banden (t.ex. mest-förfallet-först)
// i stället för att slumpa – då blir urvalet "viktat mellan band, äldst inom band".
function pickWeightedByPrio(cards, n, keepOrder) {
  if (n >= cards.length) return [...cards];
  const bands = [1, 2, 3];
  const buckets = bands.map((p) => {
    const b = cards.filter((c) => cardPrio(c) === p);
    return keepOrder ? b : shuffleInPlace(b);
  });
  const weights = bands.map((p, i) => (buckets[i].length ? PRIO_WEIGHTS[p] : 0));
  const wSum = weights.reduce((a, b) => a + b, 0);
  const ideal = weights.map((w) => (wSum ? (n * w) / wSum : 0));
  const take = ideal.map((v, i) => Math.min(buckets[i].length, Math.floor(v)));
  let rest = n - take.reduce((a, b) => a + b, 0);
  ideal
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac)
    .forEach(({ i }) => { if (rest > 0 && take[i] < buckets[i].length) { take[i]++; rest--; } });
  bands.forEach((_, i) => { while (rest > 0 && take[i] < buckets[i].length) { take[i]++; rest--; } });
  return buckets.flatMap((b, i) => b.slice(0, take[i]));
}

// Hamilton/största-rest: fördela `total` platser proportionellt mot bucket-storlekar.
function allocProportional(counts, total) {
  const sum = counts.reduce((a, b) => a + b, 0);
  if (sum <= total) return counts.slice(); // alla ryms
  const ideal = counts.map((n) => (total * n) / sum);
  const base = ideal.map(Math.floor);
  let rest = total - base.reduce((a, b) => a + b, 0);
  // dela ut återstoden till största bråkdelarna
  const order = ideal
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac);
  for (let k = 0; k < order.length && rest > 0; k++, rest--) base[order[k].i]++;
  return base;
}

// Returnerar dagens valda nya kort (objekt) för ett ämne som FORTFARANDE är låda 0.
// Väljer (och persisterar) uppsättningen första gången den efterfrågas en ny dag.
function todaysNewCards(subject) {
  if (!subject) return [];
  let ledger;
  try { ledger = JSON.parse(localStorage.getItem(NEW_INTRO_KEY) || "{}"); } catch { ledger = {}; }
  const today = todayStr();
  const lessons = activeLessons(subject); // pausade lektioner bidrar inte med nya ord
  // ...och ett pausat ORD ska inte heller introduceras som nytt.
  let entry = ledger[subject.id];
  if (!entry || entry.date !== today) {
    // Dagens nya ord väljs i två steg: (1) kvoten fördelas över prio-banden med
    // vikterna 15/4/1 (→ 75/20/5 när alla band har nya ord; underskott spiller
    // till nästa band, kärna först), (2) varje bands andel fördelas
    // proportionellt över lektionerna som tidigare. Utan prio-data hamnar allt
    // i band 2 → identiskt beteende med före prio-funktionen.
    const newByLesson = lessons.map((l) => l.cards.filter((c) => isNewCard(c) && kortAktivt(c, subject.id)));
    const totalNew = newByLesson.reduce((a, b) => a + b.length, 0);
    const quota = Math.min(newPerDay(), totalNew);
    const bands = [1, 2, 3];
    const bandBuckets = bands.map((p) => newByLesson.map((cs) => cs.filter((c) => cardPrio(c) === p)));
    const bandAvail = bandBuckets.map((buckets) => buckets.reduce((a, b) => a + b.length, 0));
    // Viktad fördelning över banden (största-rest), med tak = tillgängligt antal
    const weights = bands.map((p, bi) => (bandAvail[bi] > 0 ? PRIO_WEIGHTS[p] : 0));
    const wSum = weights.reduce((a, b) => a + b, 0);
    const ideal = weights.map((w) => (wSum ? (quota * w) / wSum : 0));
    const bandTake = ideal.map((v, bi) => Math.min(bandAvail[bi], Math.floor(v)));
    let rest = quota - bandTake.reduce((a, b) => a + b, 0);
    ideal
      .map((v, bi) => ({ bi, frac: v - Math.floor(v) }))
      .sort((a, b) => b.frac - a.frac)
      .forEach(({ bi }) => { if (rest > 0 && bandTake[bi] < bandAvail[bi]) { bandTake[bi]++; rest--; } });
    bands.forEach((_, bi) => { // spill: fyll ur banden i prio-ordning om rest kvarstår
      while (rest > 0 && bandTake[bi] < bandAvail[bi]) { bandTake[bi]++; rest--; }
    });
    const ids = [];
    bands.forEach((_, bi) => {
      const alloc = allocProportional(bandBuckets[bi].map((b) => b.length), bandTake[bi]);
      bandBuckets[bi].forEach((cards, i) => {
        const shuffled = cards
          .map((c) => ({ c, r: Math.random() }))
          .sort((a, b) => a.r - b.r)
          .map((x) => x.c);
        shuffled.slice(0, alloc[i]).forEach((c) => ids.push(c.id));
      });
    });
    entry = { date: today, ids, freed: 0, freedIds: [] };
    ledger[subject.id] = entry;
    lsSet(NEW_INTRO_KEY, JSON.stringify(ledger));
  }
  const idSet = new Set(entry.ids);
  const out = [];
  lessons.forEach((l) => // bara aktiva lektioner – pausade ord faller bort även om de valdes tidigare idag
    l.cards.forEach((c) => {
      if (idSet.has(c.id) && isNewCard(c) && prioAllowed(c, subject.id)) out.push(c); // ej graderat + inom filtret (skärpning slår direkt)
    })
  );
  return out;
}

// Loosening (bocka i en nivå mitt på dagen): fyll på dagens nyords-set med nyss
// tillåtna nivåers nya ord UPP TILL dagskvoten. Redan valda rörs ej (ingen churn),
// och vi spränger inte "N nya/dag". Idempotent. Skärpning behöver inget – filtret
// döljer live i todaysNewCards ovan. Mogna/förfallna ord räknas alltid live.
function topUpTodaysNew(subject) {
  if (!subject) return;
  let ledger; try { ledger = JSON.parse(localStorage.getItem(NEW_INTRO_KEY) || "{}"); } catch { ledger = {}; }
  const entry = ledger[subject.id];
  if (!entry || entry.date !== todayStr()) { todaysNewCards(subject); return; } // inget för idag än → normal beräkning
  // Rum = kvot − introducerade + friade (nya ord man kunde direkt frigör sin plats).
  const room = newPerDay() - entry.ids.length + (entry.freed || 0);
  if (room <= 0) return; // dagskvoten redan fylld
  const have = new Set(entry.ids);
  const eligible = [];
  activeLessons(subject).forEach((l) => l.cards.forEach((c) => {
    if (isNewCard(c) && prioAllowed(c, subject.id) && !have.has(c.id)) eligible.push(c);
  }));
  if (!eligible.length) return;
  const add = pickWeightedByPrio(eligible, Math.min(room, eligible.length)); // kärnord först
  if (!add.length) return;
  entry.ids = entry.ids.concat(add.map((c) => c.id));
  ledger[subject.id] = entry;
  lsSet(NEW_INTRO_KEY, JSON.stringify(ledger));
}

// Ett av dagens nya ord besvarades kan/kan bra → det "kunde du redan", så det ska inte
// belasta dagskvoten. Räkna det som friat (en gång) och fyll direkt på med nästa nya ord,
// så auto-passet "Dags att öva" fortsätter mata nya i stället för att fastna på 0.
function freeNewCardSlot(card) {
  if (!currentSubject) return;
  let ledger; try { ledger = JSON.parse(localStorage.getItem(NEW_INTRO_KEY) || "{}"); } catch { return; }
  const entry = ledger[currentSubject.id];
  if (!entry || entry.date !== todayStr()) return;
  if (!entry.ids.includes(card.id)) return;      // bara ord som introducerats via dagskvoten
  entry.freedIds = entry.freedIds || [];
  if (entry.freedIds.includes(card.id)) return;  // räkna varje ord högst en gång (skydd mot ångra/omsvar)
  entry.freedIds.push(card.id);
  entry.freed = (entry.freed || 0) + 1;
  ledger[currentSubject.id] = entry;
  lsSet(NEW_INTRO_KEY, JSON.stringify(ledger));
  topUpTodaysNew(currentSubject); // öppna platsen direkt → nästa nya ord blir tillgängligt
}

// Migrera gammal statistik (nycklad på kort-ID "cardId:dir") till ordnyckeln.
// Idempotent: kör säkert flera ggr; behåller starkaste posten vid krock.
const SRS_MIGRATED_KEY = "flippa-srs-keyed-by-word";
function migrateSrsKeys(contentArr) {
  let changed = false;
  contentArr.forEach((s) =>
    s.lessons.forEach((l) =>
      l.cards.forEach((c) => {
        ["f2b", "b2f"].forEach((dir) => {
          const old = srs[`${c.id}:${dir}`];
          if (!old || !(old.box > 0 || old.due > 0)) return;
          const k = srsKey(c, dir);
          const cur = srs[k];
          if (!cur || (old.box || 0) > (cur.box || 0)) {
            srs[k] = { box: old.box || 0, due: old.due || 0, lastSeen: old.lastSeen || 0 };
            changed = true;
          }
        });
      })
    )
  );
  if (changed) saveSRS();
}

// =========================================================================
//  Datalager – Firebase + localStorage-cache
// =========================================================================
// (CACHE_PREFIX/cacheKeyFor deklareras högre upp, före första anropet vid boot)

function loadCachedContent(owner) {
  if (!owner) return [];
  try {
    const a = JSON.parse(localStorage.getItem(cacheKeyFor(owner)));
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

function cacheContent(owner, c) {
  if (!owner) return;
  cacheOwner = owner;
  lsSet(cacheKeyFor(owner), JSON.stringify(c));
}

// =========================================================================
// Offlineredigering – durabel outbox (docs/framtida-utveckling.md avsnitt 14).
// STEG 1: ren grund (ingen wiring än). Ops lagras med path RELATIVT
// "content/subjects" (t.ex. "<sid>/lessons/<lid>/cards/<cid>"). Tre idempotenta
// primitiver: set / update / remove. Lokal vy räknas (i steg 2) som
// content = normalize(applyOutbox(serverRaw, outbox)).
const OUTBOX_KEY = "flippa-outbox-v1";
function loadOutbox() { try { return JSON.parse(localStorage.getItem(OUTBOX_KEY)) || []; } catch { return []; } }
function saveOutbox(ops) { lsSet(OUTBOX_KEY, JSON.stringify(ops)); }
function splitPath(path) { return String(path || "").split("/").filter(Boolean); }

// Applicerar EN op på ett rått trädobjekt (muterar in-place, returnerar roten).
// Skapar mellanled vid behov. remove på saknad path = no-op.
function applyOpInPlace(root, op) {
  if (op.op === "batch") { // flera path→värde i ett svep (null = radera); matchar Firebase multi-path update
    const u = op.updates || {};
    for (const p of Object.keys(u)) applyOpInPlace(root, u[p] === null ? { op: "remove", path: p } : { op: "set", path: p, value: u[p] });
    return root;
  }
  const segs = splitPath(op.path);
  if (op.op === "set" && segs.length === 0) return op.value; // ersätt hela roten
  if (op.op === "remove") {
    let o = root;
    for (let i = 0; i < segs.length - 1; i++) { if (!o || typeof o !== "object") return root; o = o[segs[i]]; }
    if (o && typeof o === "object") delete o[segs[segs.length - 1]];
    return root;
  }
  let o = root;
  for (let i = 0; i < segs.length - 1; i++) {
    if (o[segs[i]] == null || typeof o[segs[i]] !== "object") o[segs[i]] = {};
    o = o[segs[i]];
  }
  const key = segs[segs.length - 1];
  if (op.op === "set") o[key] = op.value;
  else if (op.op === "update") {
    if (o[key] == null || typeof o[key] !== "object") o[key] = {};
    Object.assign(o[key], op.value || {});
  }
  return root;
}

// Foldar hela outboxen ovanpå en (djupkopierad) rå server-snapshot. Rör aldrig
// indatat. Idempotent: samma outbox två ggr ger samma resultat.
function applyOutbox(base, ops) {
  let acc = base ? JSON.parse(JSON.stringify(base)) : {};
  for (const op of (ops || [])) acc = applyOpInPlace(acc, op);
  return acc;
}

// -------------------------------------------------------------------------
// STEG 2+3: wiring bakom Tom-först-grind. Grind AV = exakt dagens beteende
// (skriv direkt, ingen outbox). Grind PÅ = optimistisk lokal skrivning +
// durabel outbox + flush vid återanslutning. Kill-switch: localStorage
// "flippa-offline-edit" = "0".
// Utrullad för alla (v303). Kill-switch kvar: localStorage "flippa-offline-edit"="0".
function offlineEditEnabled() {
  return localStorage.getItem("flippa-offline-edit") !== "0";
}

// OBS: tidigare fanns här en RÅ innehållscache (flippa-content-raw-v1) vid sidan av
// den normaliserade – dubbel lagring som sprängde iOS localStorage-kvot (~5 MB) →
// QuotaExceededError (kod 22) → outboxen kunde inte sparas. Borttagen i v300; vi
// härleder i stället serverRaw ur den normaliserade cachen via denormalize().
const RAW_CACHE_KEY = "flippa-content-raw-v1"; // behålls bara för engångsrensning i boot()

// Invers av normalize(): array → Firebase-format. Ger serverRaw-bas ur cachen.
// applyOutbox är idempotent, så att basen redan innehåller köade ändringar gör inget.
function denormalize(arr) {
  const out = {};
  (arr || []).forEach((s) => {
    out[s.id] = { name: s.name, order: s.order ?? 0, lang: s.lang || null, owner: s.owner || null, lessons: {} };
    if (s.forms) out[s.id].forms = true;
    (s.lessons || []).forEach((l) => {
      const lo = { name: l.name, order: l.order ?? 0, cards: {} };
      (l.cards || []).forEach((c) => {
        const card = { front: c.front, back: c.back, order: c.order ?? 0 };
        if (c.hint) card.hint = c.hint;
        if (c.form) card.form = c.form;
        if (c.prio === 1 || c.prio === 2 || c.prio === 3) card.prio = c.prio;
        lo.cards[c.id] = card;
      });
      out[s.id].lessons[l.id] = lo;
    });
  });
  return out;
}

let serverRaw = content.length ? denormalize(content) : null;

// Prenumerationen är avgränsad till en ägare, men outboxen kan innehålla ops för en
// annan profil (t.ex. redigering som gäst strax före ett byte). Filtret gör att en
// sådan op aldrig kan måla upp ett främmande område i den valda profilens vy.
function ownedByCurrent(list) {
  return currentUser ? list.filter((s) => s.owner === currentUser) : [];
}

// Lokal vy = normalize(serverRaw + outbox). Anropas vid varje mutate och server-eko.
function recomputeContent() {
  content = ownedByCurrent(normalize(applyOutbox(serverRaw || {}, loadOutbox())));
  cacheContent(currentUser, content);
  renderCurrentScreen();
}

let opSeq = 0;
function stampOp(op) { return { id: "op" + Date.now() + "_" + (opSeq++), ts: Date.now(), ...op }; }

// Choke-point för ALLA innehållsskrivningar.
function enqueue(ops) {
  if (!Array.isArray(ops)) ops = [ops];
  if (!offlineEditEnabled()) {
    // Grind AV → skriv direkt (dagens beteende, byte-för-byte).
    return Promise.all(ops.map((op) => flushOne(op).catch(writeError)));
  }
  saveOutbox(loadOutbox().concat(ops.map(stampOp)));
  recomputeContent();      // optimistisk lokal syn direkt
  updatePendingStatus();
  flushOutbox();           // försök skicka om vi är anslutna
  return Promise.resolve();
}

// Ersätt server-value-sentinels ({".sv":...}) med klientklocka. En serialiserad
// TIMESTAMP-sentinel blir ett rått objekt med "."-nyckel som Firebase kan avvisa
// vid skrivning → byt mot ett vanligt tal (createdAt är bara metadata).
function sanitizeServerValues(v) {
  if (v === null || typeof v !== "object") return v;
  if (v[".sv"] !== undefined) return Date.now();
  if (Array.isArray(v)) return v.map(sanitizeServerValues);
  const out = {};
  for (const k of Object.keys(v)) out[k] = sanitizeServerValues(v[k]);
  return out;
}

// Skickar EN op till Firebase (returnerar promisen; resolvar först när servern nås).
function flushOne(op) {
  if (op.op === "batch") return db.ref("content/subjects").update(sanitizeServerValues(op.updates));
  const ref = db.ref("content/subjects" + (op.path ? "/" + op.path : ""));
  if (op.op === "set") return ref.set(sanitizeServerValues(op.value));
  if (op.op === "update") return ref.update(sanitizeServerValues(op.value));
  if (op.op === "remove") return ref.remove();
  return Promise.resolve();
}

let dbConnected = false, flushing = false, lastFlushError = null;
async function flushOutbox() {
  if (flushing || !offlineEditEnabled() || !dbConnected || !auth.currentUser) return;
  let ops = loadOutbox();
  if (!ops.length) { updatePendingStatus(); return; }
  flushing = true;
  try {
    while (ops.length && dbConnected) {
      await flushOne(ops[0]);          // väntar tills skrivningen når servern
      ops = loadOutbox(); ops.shift(); // ta bort den flushade (nya ops läggs sist)
      saveOutbox(ops);
      lastFlushError = null;
      updatePendingStatus();
    }
  } catch (e) {
    // Nätfel → sluta, försök igen vid nästa connected-event. Permanent fel (t.ex.
    // PERMISSION_DENIED / QuotaExceededError) ligger kvar i kön; ytas i inspektorn.
    const quota = e && (e.code === 22 || /quota/i.test(e.name || "") || /quota/i.test(e.message || ""));
    lastFlushError = quota ? "lagring full (QuotaExceededError) – frigör utrymme" : ((e && (e.code || e.message)) || String(e));
    console.warn("flush stoppad:", lastFlushError);
  } finally {
    flushing = false;
    updatePendingStatus();
  }
}

// Beställ beständig lagring så iOS inte vräker ut outboxen (viktigt för offline-
// durabilitet – installerad PWA på iOS 16.4+ beviljar oftast). null = okänt/ej stött.
let persistGranted = null;
async function ensurePersistentStorage() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      const already = navigator.storage.persisted ? await navigator.storage.persisted() : false;
      persistGranted = already ? true : await navigator.storage.persist();
      updatePendingStatus();
    }
  } catch (_) { persistGranted = null; }
}

// Liten badge – syns BARA när det finns osynkade ändringar (annars inget brus).
// Tryckbar → kö-inspektor. Röd bara när pending + lagring ej beständig (verklig risk).
function updatePendingStatus() {
  if (!offlineEditEnabled()) return;
  const n = loadOutbox().length;
  let b = document.getElementById("sync-badge");
  // Dölj under pass och på Klar-skärmen (i vägen där; man är snart på lektionslistan igen).
  const hideHere = shownScreen === "training" || shownScreen === "congrats";
  if (!n || hideHere) { if (b) b.style.display = "none"; return; }
  if (!b) {
    b = document.createElement("div");
    b.id = "sync-badge";
    b.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);bottom:64px;z-index:60;border-radius:20px;padding:6px 14px;font-size:12px;box-shadow:0 8px 24px rgba(0,0,0,.4);cursor:pointer;max-width:80vw;";
    b.onclick = showOutboxDetail;
    document.body.appendChild(b);
  }
  b.style.display = "";
  const warn = persistGranted === false; // osynkat + vräkbar lagring = varna (rött)
  b.style.background = warn ? "#5a1f1f" : "var(--surface-2,#1f2c4d)";
  b.style.border = "1px solid " + (warn ? "#a33" : "var(--line,#2c3c63)");
  b.style.color = "var(--text,#f2f4f8)";
  const s = n > 1 ? "ar" : "";
  const base = dbConnected ? `Synkar ${n} ändring${s}…` : `${n} ändring${s} väntar på nät`;
  b.textContent = warn ? `⚠︎ ${base} (lagring ej beständig)` : base;
}

// Inspektera synk-kön (och lagringsstatus) – observerbarhet under testning.
function showOutboxDetail() {
  const ops = loadOutbox();
  const rows = ops.length
    ? ops.map((o) => {
        const label = o.op === "batch" ? `batch · ${Object.keys(o.updates || {}).length} paths` : `${o.op} · ${o.path}`;
        return `<li><code>${esc(label)}</code></li>`;
      }).join("")
    : "<li class=\"dup-lesson\">Kön är tom.</li>";
  const persist = persistGranted === true ? "ja ✓" : persistGranted === false ? "NEJ ⚠️ (risk för dataförlust vid iOS-rensning)" : "okänt/ej stött";
  const errLine = lastFlushError ? `<p class="modal-hint" style="color:#ff8a8a">Senaste synkfel: <b>${esc(lastFlushError)}</b></p>` : "";
  const conn = `${dbConnected ? "ansluten" : "offline"}${auth.currentUser ? "" : " · ej inloggad"}`;
  const m = openModal(`<h3>Synk-kö (${ops.length})</h3>
    <p class="modal-hint">Beständig lagring: <b>${persist}</b> · ${conn}</p>
    ${errLine}
    <ul class="dup-list">${rows}</ul>
    <div class="modal-actions"><button class="btn-secondary" id="ob-retry">Försök synka nu</button><button class="btn-primary" id="ob-close">Stäng</button></div>`);
  m.querySelector("#ob-close").onclick = closeModal;
  m.querySelector("#ob-retry").onclick = () => { lastFlushError = null; closeModal(); flushOutbox().then(() => setTimeout(showOutboxDetail, 500)); };
}

// Kopplas upp i boot(): .info/connected driver flush, window-online som backup.
function setupConnectivity() {
  ensurePersistentStorage();
  try {
    db.ref(".info/connected").on("value", (s) => { dbConnected = !!s.val(); updatePendingStatus(); if (dbConnected) flushOutbox(); });
  } catch (_) {}
  window.addEventListener("online", flushOutbox);
}

const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0);

function normalize(subjectsObj) {
  return Object.entries(subjectsObj || {})
    .map(([id, s]) => ({
      id,
      name: s.name,
      order: s.order ?? 0,
      lang: s.lang || null,
      owner: s.owner || null,
      forms: !!s.forms, // visa böjningsfält för det här ämnet
      lessons: Object.entries(s.lessons || {})
        .map(([lid, l]) => ({
          id: lid,
          name: l.name,
          order: l.order ?? 0,
          cards: Object.entries(l.cards || {})
            .map(([cid, c]) => ({
              id: cid, front: c.front, back: c.back, hint: c.hint ?? null,
              form: c.form ?? null, // böjning, t.ex. "o casă, două case"
              tr: c.tr ?? null,     // translitterering, t.ex. "salâm" (visas för persiska)
              prio: c.prio === 1 || c.prio === 2 || c.prio === 3 ? c.prio : null,
              order: c.order ?? 0,
            }))
            .sort(byOrder),
        }))
        .sort(byOrder),
    }))
    .sort(byOrder);
}

function showStatus(msg) {
  if (!msg) {
    statusBanner.classList.add("hidden");
    return;
  }
  statusBanner.textContent = msg;
  statusBanner.classList.remove("hidden");
}

function boot() {
  backfillAchvDays(); // självläkande: bygg dag-räknarna ur dagshistoriken varje start
  try { localStorage.removeItem(RAW_CACHE_KEY); } catch (_) {} // återvinn utrymmet från v297–299:s dubbla cache
  // v1-cachen höll HELA trädet (alla ägares områden, ~1,7 MB). Cachen är nu per
  // profil, så den gamla nyckeln är död vikt – ta bort den en gång och återvinn
  // utrymmet direkt (den var en huvudorsak till att lagringen tog slut).
  try { localStorage.removeItem(CACHE_KEY_V1); } catch (_) {}
  setupConnectivity();
  // Vid grind PÅ: väv in ev. osynkade offline-ändringar redan innan render.
  if (offlineEditEnabled() && (serverRaw || loadOutbox().length)) {
    content = ownedByCurrent(normalize(applyOutbox(serverRaw || {}, loadOutbox())));
  }
  // Visa cachat innehåll direkt (funkar offline).
  // Utan vald profil MÅSTE vi rita ändå: då finns inget innehåll att vänta på och
  // listenContent() startar ingen prenumeration (den kräver en ägare), så "Ansluter …"
  // hade blivit stående för evigt och profilväljaren aldrig ritats. Det slog bara mot
  // en enhet som var både ny OCH utan vald profil – alltså första gången någon annan
  // installerar appen.
  if (content.length || !currentUser) renderSubjects();
  else showStatus("Ansluter …");
  // Året med Flippa: visa direkt ur cachen (funkar offline) – men inte när starten
  // har ett annat ärende (återställning efter uppdatering, öppnad från en notis).
  if (!pendingRestore && !pendingPushOpen) aretVidStart();
  updatePendingStatus();

  auth.signInAnonymously().catch((err) => {
    console.error(err);
    if (content.length) {
      showStatus("Offline – visar sparat innehåll");
    } else {
      showStatus("Kunde inte ansluta: " + (err.code || err.message));
    }
  });

  auth.onAuthStateChanged((user) => {
    if (!user) return;
    contentAuthed = true; // först nu får setUser byta prenumeration på egen hand
    listenContent();
    flushOutbox(); // inloggad → försök tömma ev. kö (undviker auth-race på .info/connected)
  });
}

// Prenumerationen omfattar BARA den valda profilens områden. Kräver indexet
// ".indexOn": ["owner"] på content/subjects i databasreglerna – utan det hämtar
// Firebase ändå hela trädet och filtrerar i klienten (bara en konsolvarning).
let contentQuery = null;    // aktiv fråga
let contentHandler = null;  // dess value-lyssnare, sparad för att kunna kopplas loss
let contentAuthed = false;  // sant när anonym inloggning gått igenom

function stopListenContent() {
  if (contentQuery && contentHandler) contentQuery.off("value", contentHandler);
  contentQuery = null;
  contentHandler = null;
}

function listenContent() {
  stopListenContent();
  const owner = currentUser;
  if (!owner) return; // ingen profil vald → välkomstvyn, inget att hämta
  contentQuery = db.ref("content/subjects").orderByChild("owner").equalTo(owner);
  contentHandler = (snap) => {
    // Svar som hinner komma in efter ett profilbyte hör till fel profil – släng det.
    if (owner !== currentUser) return;
    // Tomt svar betyder "profilen har inga områden än", INTE "databasen är tom".
    // (Därför seedas inget här; renderSubjects() visar tomvyn med ＋.)
    serverRaw = snap.val() || {};
    // Reconciliation: lägg ev. osynkade outbox-ops ovanpå serverns tillstånd
    // (grind AV → outbox tom → identiskt med normalize(val)).
    content = ownedByCurrent(normalize(applyOutbox(serverRaw, loadOutbox())));
    if (!localStorage.getItem(SRS_MIGRATED_KEY)) {
      migrateSrsKeys(content);
      lsSet(SRS_MIGRATED_KEY, "1");
    }
    migrateOwners(); // no-op numera: alla områden har ägare (se funktionen)
    cacheContent(owner, content);
    showStatus(null);
    renderCurrentScreen();
    flushOutbox(); // hört från servern → försök tömma ev. kö
    // Tre sätt att hamna rätt, i fallande prioritet. Som en if/else-kedja åt den
    // FÖRSTA grenen flaggan även när den inte flyttade något – stod man på
    // ämneslistan när appen uppdaterade sig hade pendingRestore inget ämne att gå
    // till, och kallstartsåterställningen blev då aldrig av.
    let flyttad = false;
    if (pendingRestore) {
      const p = pendingRestore; pendingRestore = null;
      flyttad = restorePlaceAfterUpdate(p);
    }
    if (!flyttad && pendingPushOpen) { pendingPushOpen = false; openLastSubjectFromPush(); flyttad = true; }
    if (!flyttad && forstaSvaret && content.length) {
      // Kallstart: fortsätt i ämnet man senast övade i. Bara om man står kvar på
      // ämneslistan – har man hunnit navigera själv under laddningen ska appen inte
      // rycka undan skärmen.
      const s = lastSubject();
      if (s && activeScreen === "subjects") openSubject(s.id);
    }
    // Bränn inte flaggan på ett tomt svar: Firebase kan leverera en tom ögonblicksbild
    // före den riktiga, och då hade återställningen förbrukats utan att ha något att gå på.
    if (content.length) forstaSvaret = false;
    if (!flyttad) aretVidStart();   // no-op om den redan visats ur cachen
  };
  contentQuery.on("value", contentHandler, (err) => {
    console.error(err);
    showStatus("Läsfel: " + (err.code || err.message));
  });
}


// =========================================================================
//  Navigation / rendering
// =========================================================================
// Skärm-djup styr glidriktningen: djupare = push (in från höger), grundare = pop.
const SCREEN_DEPTH = { subjects: 0, lessons: 1, editor: 2, training: 2, congrats: 3, settings: 1, gnugga: 2 };
const NAV_DUR = 220;
const NAV_EASE = "cubic-bezier(.4,0,.2,1)";
const prefersReducedMotion = !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
let shownScreen = "subjects";
let navCleanup = null; // avslutar pågående övergång

function setOnlyScreen(screenName) {
  Object.entries(screens).forEach(([name, el]) => el.classList.toggle("hidden", name !== screenName));
}

function show(screenName) {
  const from = shownScreen;
  // Lämnar man Klar-skärmen (Grymt!/Fortsätt) avbryts röstlyssning och ångra-möjligheten.
  if (from === "congrats" && screenName !== "congrats") { stopCongratsListen(); lastSession = null; }
  if (navCleanup) navCleanup(); // snabbspola ev. pågående glid innan nästa
  const fromEl = screens[from];
  // Ingen animation: samma skärm, okänd ursprungsskärm, reducerad rörelse, eller
  // att ursprunget inte var synligt (t.ex. allra första renderingen).
  if (screenName === from || !fromEl || prefersReducedMotion || fromEl.classList.contains("hidden")) {
    setOnlyScreen(screenName);
    shownScreen = screenName;
    updateTabbar();
    latchAppHeight();
    updatePendingStatus();
    return;
  }
  const dir = (SCREEN_DEPTH[screenName] ?? 0) >= (SCREEN_DEPTH[from] ?? 0) ? 1 : -1;
  const inEl = screens[screenName], outEl = fromEl;
  inEl.classList.remove("hidden");
  inEl.classList.add("nav-anim");
  outEl.classList.add("nav-anim");
  inEl.style.zIndex = "2"; outEl.style.zIndex = "1"; // inkommande ovanpå
  inEl.style.transition = "none";
  outEl.style.transition = "none";
  inEl.style.transform = `translateX(${dir > 0 ? 100 : -100}%)`;
  inEl.style.opacity = "1";
  outEl.style.transform = "none";
  outEl.style.opacity = "1";
  void inEl.offsetWidth; // tvinga startläge
  inEl.style.transition = `transform ${NAV_DUR}ms ${NAV_EASE}`;
  // Gamla skärmen glider undan OCH fejdar ut, så inget gammalt skräp ligger kvar och stör.
  outEl.style.transition = `transform ${NAV_DUR}ms ${NAV_EASE}, opacity ${NAV_DUR}ms ease-out`;
  inEl.style.transform = "none";
  outEl.style.transform = `translateX(${dir > 0 ? -22 : 22}%)`;
  outEl.style.opacity = "0";
  shownScreen = screenName;
  updateTabbar();
  latchAppHeight();
  updatePendingStatus();

  const cleanup = () => {
    navCleanup = null;
    [inEl, outEl].forEach((el) => {
      el.classList.remove("nav-anim");
      el.style.transition = ""; el.style.transform = ""; el.style.zIndex = ""; el.style.opacity = "";
    });
    setOnlyScreen(screenName);
  };
  navCleanup = cleanup;
  setTimeout(() => { if (navCleanup === cleanup) cleanup(); }, NAV_DUR + 40);
}

let activeScreen = "subjects";

// ---- Bottenflikar (Flippa / Statistik) ----
let activeTab = "flippa";
let statsScope = null; // ämnes-id eller "all"
let statsPrioPopOpen = false;    // PRIO-dropdownen i statistikens Leitner-rad öppen?
let statsPrioOutsideBound = false; // dokument-lyssnare för utsidesklick bunden en gång

function setTab(tab) {
  activeTab = tab;
  closeChoosers(); // stäng ev. öppen väljare vid flikbyte
  $("screens").classList.toggle("hidden", tab !== "flippa");
  $("stats-screen").classList.toggle("hidden", tab !== "stats");
  $("help-screen").classList.toggle("hidden", tab !== "help");
  if (tab === "stats") {
    // Default: ämnet man har aktivt i Flippa-fliken, annars Alla ämnen
    statsScope = currentSubject ? currentSubject.id : "all";
    statsPrioPopOpen = false; // PRIO-dropdownen börjar stängd
    renderStats();
  }
  updateTabbar();
}

function updateTabbar() {
  document.querySelectorAll("#tabbar .tab-btn").forEach((b) => b.classList.toggle("on", b.dataset.tab === activeTab));
  // Dölj flikfältet under pågående pass / klar-skärm / inbäddade Gnugga i Flippa-fliken
  const hide = activeTab === "flippa" && (shownScreen === "training" || shownScreen === "congrats" || shownScreen === "gnugga");
  $("tabbar").classList.toggle("hidden", hide);
  // Flikfältet är fixed → reservera dess höjd på innehållet bara när det syns
  document.body.classList.toggle("tabbar-on", !hide);
  if (!hide) {
    const sank = tabSank();   // före mätningen: sänkningen ändrar fältets höjd
    if (sank === null) document.documentElement.style.removeProperty("--tab-sank");
    else document.documentElement.style.setProperty("--tab-sank", sank + "px");
    const h = $("tabbar").offsetHeight; // tvingar reflow → korrekt höjd (inkl. env-padding)
    if (h) document.documentElement.style.setProperty("--tabbar-h", h + "px");
  }
}

// Hur långt flikfältet får sjunka in i hemindikatorns marginal. I hemskärmsappen slutar
// fönstret normalt en statusradshöjd ovanför skärmens nederkant (812 av 874 på Toms
// telefon), så marginalen behövs knappt: 30 px av den dras av. Men når fönstret ända ner
// (874, sett 2026-12-22) finns ingen skärm under det, och då ska hela marginalen gälla –
// annars hamnar flikarna över hemindikatorn. null = inte hemskärmsappen i stående läge;
// då gäller stilmallens 30 px som förut.
function tabSank() {
  if (navigator.standalone !== true || window.innerWidth !== screen.width) return null;
  return Math.max(0, Math.min(30, Math.round(screen.height) - Math.round(window.innerHeight)));
}

// iOS rapporterar safe-area-insetet först EFTER cold launch (när hemindikatorn dyker
// upp), vilket annars får layouten att hoppa. Latcha största sedda värdet i --sab så
// att det bara växer (krymper aldrig vid resume) → ingen återkommande glidning.
function latchSafeArea() {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;left:0;bottom:0;width:0;height:env(safe-area-inset-bottom);visibility:hidden;pointer-events:none;";
  document.body.appendChild(probe);
  const v = probe.getBoundingClientRect().height;
  probe.remove();
  const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sab")) || 0;
  // Klampa: hemindikatorns inset är ~34px; tillåt lite marginal men låt aldrig ett
  // tillfälligt uppblåst värde fastna och ge för mycket luft i nederkant.
  const capped = Math.min(v, 36);
  if (capped > 0 && capped > cur) document.documentElement.style.setProperty("--sab", capped + "px");
}
// Samma familj av iOS-bugg, men för HELA skalet: i standalone-läge kan 100dvh
// resolva till mindre än skärmen efter en kallstart. Allt hänger på body-höjden
// (body → #app-main → .screen → .card-area är en kedja av flex:1), så blir den för
// kort trycks gloskortet ihop till nästan kvadratiskt och en tom remsa blir kvar
// nedtill. Det självläker vid nästa navigering, vilket gör det svårt att fånga.
//
// window.innerHeight är rätt även när dvh är fel. Mät skillnaden och sätt --app-h
// BARA när den är verklig: går dvh rätt tas variabeln bort och ingenting ändras.
// Tröskeln skyddar mot att avrundning får oss att skriva över en korrekt layout.
const APP_H_TROSKEL = 24;
function latchAppHeight() {
  const vh = Math.round(window.innerHeight);
  if (!vh) return;
  const rot = document.documentElement.style;
  // Mät alltid UTAN vårt eget värde, annars jämför vi med oss själva och låser fast
  // en höjd som aldrig släpper när iOS väl börjat svara rätt.
  rot.removeProperty("--app-h");
  rot.removeProperty("--vp-glapp");
  const faktisk = Math.round(document.body.getBoundingClientRect().height);
  if (hojdProv) {
    // Manuellt prov (Inställningar → Om → Skärmmått), se skarmMatt() nedan.
    const m = skarmMatt();
    if (m.glapp > APP_H_TROSKEL) {
      rot.setProperty("--app-h", m.full + "px");
      rot.setProperty("--vp-glapp", m.glapp + "px");
      return;
    }
  }
  if (vh - faktisk > APP_H_TROSKEL) {
    rot.setProperty("--app-h", vh + "px");
  }
}

// --- Skärmmått: mätning, manuella prov och automatisk knuff ---
// Skyddet ovan räcker inte för den andra varianten av felet: efter en utflykt till en
// extern sida i appens inbyggda webbläsare (AI-kontext, Bildsök) kan iOS lämna kvar
// HELA fönstret för kort – innerHeight, dvh och allt som är fixed mot botten – så att
// appen fyller ungefär tre fjärdedelar av skärmen tills telefonen vrids. Öppen
// WebKit-bugg sedan 2022: https://bugs.webkit.org/show_bug.cgi?id=244264
//
// Raden Skärmmått under Inställningar → Om visar måtten och en logg över vad
// automatiken (längre ner) har gjort, och därifrån går två lagningar att prova för hand.
let hojdProv = false;
const FONSTER = { pagar: 0, nr: 0, start: Date.now(), borta: false, utflykt: 0, vakt: null, uppgiven: null, tider: [], logg: [], sat: 0 };
function matProb(css) {
  const p = document.createElement("div");
  p.style.cssText = "position:fixed;left:0;top:0;width:0;visibility:hidden;pointer-events:none;" + css;
  document.body.appendChild(p);
  const h = Math.round(p.getBoundingClientRect().height);
  p.remove();
  return h;
}
// Statusradens höjd. iOS svarar ibland 0 strax efter start, så den mäts tills den finns
// och sparas sedan. Taket: ett uppblåst värde skulle få ett för kort fönster att se friskt ut.
function toppInset() {
  if (!FONSTER.sat) FONSTER.sat = Math.max(0, Math.min(70, matProb("height:env(safe-area-inset-top)")));
  return FONSTER.sat;
}
// Så länge statusraden inte gått att mäta antas den vara så hög den kan bli. Fel åt det
// hållet betyder bara att ett lite för kort fönster lämnas i fred; fel åt andra hållet
// knuffar ett friskt fönster, vilket var v450:s fel.
const FONSTER_TOPP_OKAND = 70;
function friskHojd() {
  return Math.round(screen.height) - (toppInset() || FONSTER_TOPP_OKAND);
}
function skarmMatt() {
  const vv = window.visualViewport;
  const m = {
    skarm: Math.round(screen.height),
    fonster: Math.round(window.innerHeight),
    synlig: vv ? Math.round(vv.height) : 0,
    forskjut: vv ? Math.round(vv.offsetTop) : 0,
    dvh: matProb("height:100dvh"), lvh: matProb("height:100lvh"), svh: matProb("height:100svh"),
    fast: matProb("bottom:0"),
    body: Math.round(document.body.getBoundingClientRect().height),
    sab: matProb("height:env(safe-area-inset-bottom)"),
    sat: toppInset(),
  };
  // Facit finns bara i hemskärmsappen på iOS i stående läge, och det är skärmen MINUS
  // statusraden: iOS drar av den från fönstret även när webbvyn ritas under den (Toms
  // telefon: skärm 874, statusrad 62, friskt fönster 812). v450 räknade med hela
  // skärmen och knuffade därför ett friskt fönster vid varje start.
  // I en vanlig flik äter verktygsfälten av höjden och fönstret är det som gäller.
  // iOS rapporterar alltid skärmens stående mått, därav breddjämförelsen.
  const helskarm = navigator.standalone === true && window.innerWidth === screen.width;
  m.full = Math.max(m.fonster, helskarm ? friskHojd() : 0);
  m.glapp = m.full - m.fonster;
  return m;
}
function skarmMattText(m) {
  return `skärm ${m.skarm} · fönster ${m.fonster} · synlig ${m.synlig}${m.forskjut ? "+" + m.forskjut : ""}`
    + ` · dvh ${m.dvh} · lvh ${m.lvh} · svh ${m.svh} · fast ${m.fast} · body ${m.body} · sab ${m.sab} · topp ${m.sat}`;
}
// Knuffen: få iOS att räkna om viewporten utan att telefonen vrids. Viewport-metan
// byts och sätts tillbaka, och sidan knuffas en pixel (i buggrapporten rättar en
// scrollning dvh). På Toms telefon tog den 682 → 812 när den kördes för hand.
function knuffaViewport() {
  const meta = document.querySelector('meta[name="viewport"]');
  if (!meta) return;
  // Målet att återställa till räknas ut, det läses inte av: överlappar två knuffar står
  // metan på auto när den andra börjar, och den fick då "återställa" dit.
  const c = meta.getAttribute("content").replace("viewport-fit=auto", "viewport-fit=cover");
  const y = Math.round(window.scrollY) || 0;   // en scrollad sida ska inte hoppa till toppen
  meta.setAttribute("content", c.replace("viewport-fit=cover", "viewport-fit=auto"));
  window.scrollTo(0, y + 1);
  let klar = false;
  const aterstall = () => {
    if (klar) return;
    klar = true;
    meta.setAttribute("content", c);
    window.scrollTo(0, y);
    latchAppHeight();
  };
  requestAnimationFrame(() => requestAnimationFrame(aterstall));
  // requestAnimationFrame står still när sidan inte ritas. Metan får aldrig bli kvar
  // på auto, så en timer tar över. Kortare än FONSTER_VANTA_MS, som mäter resultatet.
  setTimeout(aterstall, 200);
}
// Raden syns för Tom alltid (för att kunna jämföra friskt läge med trasigt) och för
// alla andra bara när fönstret faktiskt är för kort.
function skarmMattRad() {
  const m = skarmMatt();
  if (currentUser !== "tom" && m.glapp <= APP_H_TROSKEL && !hojdProv) return "";
  return `<button class="set-row" id="set-matt" type="button">
        <span class="set-body"><span class="set-t">Skärmmått${hojdProv ? " · prov på" : ""}</span><span class="set-d${m.glapp > APP_H_TROSKEL ? " bad" : ""}">${esc(skarmMattText(m))}</span></span>
        <span class="set-chev">›</span></button>`;
}
async function openSkarmMatt() {
  const m = skarmMatt();
  const val = await actionSheet("Skärmmått", [
    { label: "Knuffa viewporten (prov 1)", value: "knuff" },
    { label: hojdProv ? "Sluta fylla skärmen" : "Fyll skärmen (prov 2)", value: "fyll" },
  ], skarmMattText(m) + (m.glapp > APP_H_TROSKEL ? ` – fönstret är ${m.glapp} för kort.` : " – fönstret har rätt höjd.") + fonsterLoggText());
  if (val === "knuff") fonsterKnuffa("hand", "hand");
  if (val === "fyll") { hojdProv = !hojdProv; latchAppHeight(); updateTabbar(); }
  // Rita om raden när iOS hunnit svara, så en skärmdump visar måtten EFTER provet.
  if (val) setTimeout(() => { if (activeScreen === "settings") renderSettingsScreen(); }, 400);
}

// --- Automatisk knuff (v450, omgjord i v451, snabbad i v452) ---
// Toms telefon (skärm 874): friskt fönster 812, efter AI-kontext 682, och knuffen för
// hand tar 682 → 812. v450 körde knuffen av sig själv men gjorde två fel: den trodde att
// 812 var 62 för kort (och knuffade ett friskt fönster till 874), och när knuffen vid
// resize inte tog spärrade den även trycken efteråt, så felet blev kvar.
//
// Vi vet fortfarande inte vilka händelser iOS skickar när den inbyggda webbläsaren
// öppnas och stängs. Därför flera lager, där varje lager klarar sig utan de andra:
//   1. händelserna (synlig, fokus, pageshow, resize) och tre fördröjda försök efter en miss
//   2. en vakt som under en utflykt ser efter när appen har fokus igen
//   3. trycket – det enda som säkert betyder att man är tillbaka. Två försök per höjd.
// Allt hamnar i en logg som syns under Skärmmått, så en skärmdump visar vad som hände.
//
// v451 på Toms telefon 2026-12-22 07:29: rutan lagades av sig själv, men först två
// sekunder efter återkomsten, och vid start knuffades fönstret till 874 igen. Loggen:
//   - iOS öppnar appen med fönster 676 som strax blir 812 av sig självt. Knuffen mitt i
//     det gav 874. Därför knuffas ingenting de första sekunderna (FONSTER_START_MS).
//   - Fönstret krymper redan när webbläsaren ÖPPNAS (resize 682 före "dold"). Glidvägen
//     saknade utflyktsmärkningen, så en knuff startade då, blev hängande medan appen var
//     dold och spärrade alla försök vid återkomsten som "pågår". Nu märker även
//     markExternalNav ut utflykten, och en hängande knuff tas över (FONSTER_PAGAR_MAX_MS).
//   - Det försök som tog kom 1,2 s efter en miss. Nu mäts och provas det om tätare.
const FONSTER_TAK_PER_MIN = 8;       // hårt tak, vad som än utlöser. En återkomst kan ta fyra.
const FONSTER_VANTA_MS = 300;        // så länge får iOS på sig innan resultatet mäts
const FONSTER_SENARE_MS = [200, 500, 1000];   // väntan före varje fördröjt försök efter en miss
const FONSTER_PAGAR_MAX_MS = 1500;   // äldre än så har knuffen blivit hängande (timrar står still när appen är dold)
const FONSTER_START_MS = 2500;       // så länge efter start får iOS ställa in fönstret i fred
const FONSTER_TRYCK_MS = 250;        // låter trycket bli klart före kollen
const FONSTER_TRYCK_FORSOK = 2;      // misslyckade knuffar efter tryck, per höjd
const FONSTER_VAKT_MS = 700;
const FONSTER_VAKT_NAD = 4;          // varv vakten väntar på att se appen tappa fokus
const FONSTER_VAKT_VARV = 900;       // ≈ tio minuter, sedan ger den sig
const FONSTER_LOGG_MAX = 12;
const FONSTER_ATERKOMST = ["synlig", "fokus", "pageshow", "åter"];
function fonsterGlapp() {
  // Samma facit som skarmMatt(): skärmen minus statusraden, bara i hemskärmsappen i
  // stående läge. Högre än så är inget glapp.
  const helskarm = navigator.standalone === true && window.innerWidth === screen.width;
  return helskarm ? Math.max(0, friskHojd() - Math.round(window.innerHeight)) : 0;
}
// Ska vi knuffa nu? uppgiven = { hojd, tryck, senare }: höjden där en knuff inte tog och
// hur många tryck respektive fördröjda försök som provat där. En händelse provar inte om
// på samma höjd; trycket och de fördröjda försöken har egna försök. Ändras höjden eller
// kommer man tillbaka till appen börjar allt om. pagar och start är klockslag (0 = nej).
function fonsterBeslut(st, hojd, glapp, nu, ursprung) {
  if (glapp <= APP_H_TROSKEL) return { knuffa: false, uppgiven: null, skal: "" };
  if (st.start && nu - st.start < FONSTER_START_MS) return { knuffa: false, uppgiven: st.uppgiven, skal: "start" };
  if (st.pagar && nu - st.pagar < FONSTER_PAGAR_MAX_MS) return { knuffa: false, uppgiven: st.uppgiven, skal: "pågår" };
  if (st.borta) return { knuffa: false, uppgiven: st.uppgiven, skal: "borta" };
  const u = st.uppgiven && st.uppgiven.hojd === hojd && !FONSTER_ATERKOMST.includes(ursprung) ? st.uppgiven : null;
  if (u) {
    const kvar = ursprung === "tryck" ? u.tryck < FONSTER_TRYCK_FORSOK : ursprung === "senare" ? u.senare < FONSTER_SENARE_MS.length : false;
    if (!kvar) return { knuffa: false, uppgiven: u, skal: "gett upp" };
  }
  if (st.tider.filter((t) => nu - t < 60000).length >= FONSTER_TAK_PER_MIN) return { knuffa: false, uppgiven: u, skal: "tak" };
  return { knuffa: true, uppgiven: u, skal: "" };
}
// Knuffen flyttar sidan en pixel och byter viewport-metan: inte mitt i en inmatning,
// och inte medan appen ligger dold.
function fonsterHinder() {
  if (document.visibilityState !== "visible") return true;
  const el = document.activeElement;
  return !!(el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable));
}
function fonsterLogga(rad) {
  const sist = FONSTER.logg[FONSTER.logg.length - 1];
  if (sist && sist.orsak === rad.orsak && sist.fore === rad.fore && sist.efter === rad.efter && (sist.skal || "") === (rad.skal || "")) {
    sist.n = (sist.n || 1) + 1;
    return;
  }
  FONSTER.logg = FONSTER.logg.concat(rad).slice(-FONSTER_LOGG_MAX);
}
function fonsterLoggText() {
  if (!FONSTER.logg.length) return "";
  const kl = (t) => new Date(t).toLocaleTimeString("sv-SE") + "," + Math.floor((t % 1000) / 100);   // tiondelar: ordningen inom en sekund är det intressanta
  const rad = (r) => `${kl(r.nar)} ${r.orsak} ${r.fore}${r.efter === undefined ? "" : "→" + r.efter}${r.skal ? " (" + r.skal + ")" : ""}${r.n > 1 ? " ×" + r.n : ""}`;
  return " Logg: " + FONSTER.logg.map(rad).join(" · ") + ".";
}
// Utflykt: en extern sida öppnas ovanpå appen (eller appen tappar fokus av annat skäl).
// Fönstret krymper ofta redan då, och en knuff under webbläsaren är bortkastad – så
// inget knuffas förrän man är tillbaka. Vakten finns för att iOS kanske inte säger till.
function fonsterBorta(orsak) {
  if (navigator.standalone !== true) return;
  fonsterLogga({ nar: Date.now(), orsak, fore: Math.round(window.innerHeight) });
  if (FONSTER.borta) return;
  FONSTER.borta = true;
  FONSTER.utflykt++;
  let varv = 0, settBorta = false;
  FONSTER.vakt = setInterval(() => {
    varv++;
    const hemma = document.visibilityState === "visible" && document.hasFocus();
    if (!hemma) settBorta = true;
    // Har vakten aldrig sett appen tappa fokus märker hasFocus() kanske inte webbläsaren
    // ovanpå. Då väntar den några varv och släpper sedan, så resize och tryck får ta över.
    if (hemma && (settBorta || varv >= FONSTER_VAKT_NAD)) fonsterKoll("åter");
    else if (varv >= FONSTER_VAKT_VARV) fonsterHemma();
  }, FONSTER_VAKT_MS);
}
function fonsterHemma() {
  FONSTER.borta = false;
  if (FONSTER.vakt) { clearInterval(FONSTER.vakt); FONSTER.vakt = null; }
}
// ursprung styr vad en miss leder till: "hand" (Skärmmått) loggas bara.
function fonsterKnuffa(orsak, ursprung) {
  const fore = Math.round(window.innerHeight), nu = Date.now(), nr = ++FONSTER.nr;
  FONSTER.pagar = nu;
  if (ursprung !== "hand") FONSTER.tider = FONSTER.tider.filter((t) => nu - t < 60000).concat(nu);
  knuffaViewport();
  setTimeout(() => {
    // En nyare knuff har tagit över: den här blev hängande och har inget att säga till om.
    if (nr !== FONSTER.nr) { fonsterLogga({ nar: nu, orsak, fore, skal: "avbruten" }); return; }
    FONSTER.pagar = 0;
    const efter = Math.round(window.innerHeight), frisk = fonsterGlapp() <= APP_H_TROSKEL;
    fonsterLogga({ nar: nu, orsak, fore, efter });
    updateTabbar();
    if (ursprung === "hand") return;
    track("fonster/knuff/" + (frisk ? "hel" : efter > fore ? "delvis" : "ingen"));
    if (frisk) { FONSTER.uppgiven = null; return; }
    if (efter > fore) { fonsterKoll("omprov"); return; }   // hjälpte halvvägs: prova om resten släpper
    const u = FONSTER.uppgiven && FONSTER.uppgiven.hojd === efter ? FONSTER.uppgiven : { hojd: efter, tryck: 0, senare: 0 };
    const ny = { hojd: efter, tryck: u.tryck + (ursprung === "tryck" ? 1 : 0), senare: u.senare + (ursprung === "senare" ? 1 : 0) };
    FONSTER.uppgiven = ny;
    // En händelse kan ha kommit mitt i stängningen av webbläsaren: nya försök strax, med
    // växande mellanrum. Trycket har sina egna.
    if (ursprung !== "tryck" && ny.senare < FONSTER_SENARE_MS.length) setTimeout(() => fonsterKoll("senare"), FONSTER_SENARE_MS[ny.senare]);
  }, FONSTER_VANTA_MS);
}
function fonsterKoll(orsak) {
  const varBorta = FONSTER.borta;
  if (orsak === "tryck" || FONSTER_ATERKOMST.includes(orsak)) fonsterHemma();
  const fore = Math.round(window.innerHeight), nu = Date.now();
  const b = fonsterBeslut(FONSTER, fore, fonsterGlapp(), nu, orsak);
  FONSTER.uppgiven = b.uppgiven;
  const skal = !b.knuffa ? b.skal || (varBorta ? "friskt" : "") : fonsterHinder() ? "skriver/dold" : "";
  if (skal) fonsterLogga({ nar: nu, orsak, fore, skal });
  if (b.knuffa && !skal) fonsterKnuffa(orsak, orsak);
}
// pointerup kommer före click. Trycket som ÖPPNAR en extern sida får inte räknas som att
// man är tillbaka, så kollen körs bara om ingen utflykt har börjat sedan trycket.
function fonsterTryck() {
  const utflykt = FONSTER.utflykt;
  setTimeout(() => { if (utflykt === FONSTER.utflykt) fonsterKoll("tryck"); }, FONSTER_TRYCK_MS);
}

latchSafeArea();
latchAppHeight();
// Händelserna under uppstarten avvisas, så en egen koll när karensen är över.
setTimeout(() => fonsterKoll("efterstart"), FONSTER_START_MS + 100);
["resize", "orientationchange"].forEach((ev) =>
  window.addEventListener(ev, () => { latchSafeArea(); latchAppHeight(); updateTabbar(); fonsterKoll("resize"); }));
window.addEventListener("pageshow", () => { latchSafeArea(); latchAppHeight(); updateTabbar(); fonsterKoll("pageshow"); });
window.addEventListener("focus", () => fonsterKoll("fokus"));
window.addEventListener("blur", () => fonsterBorta("blur"));
// Skulle iOS inte skicka någon av händelserna fångar trycket felet. Kollen är två
// egenskapsläsningar när fönstret är friskt.
document.addEventListener("pointerup", fonsterTryck, { passive: true, capture: true });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") { fonsterBorta("dold"); return; }
  latchSafeArea(); latchAppHeight(); updateTabbar();
  fonsterKoll("synlig");
  // Appen kan ha legat i bakgrunden medan nya uttalsfiler publicerades.
  if (currentSubject) loadAudioMap(subjectLang(currentSubject));
});

function renderCurrentScreen() {
  if (activeScreen === "subjects") renderSubjects();
  else if (activeScreen === "lessons") renderLessons();
  else if (activeScreen === "editor") renderEditor();
  else if (activeScreen === "settings") renderSettingsScreen();
}

function renderSubjects() {
  if (rowDrag && rowDrag.active) return; // rita inte om mitt i en drag-omordning
  activeScreen = "subjects";
  show("subjects");
  const list = $("subjects-list");
  clearListShadow(list);
  // Avataren (→ inställningar) speglar vald användare; ＋ och avatar döljs tills man valt
  const av = $("profile-btn");
  av.classList.toggle("hidden", !currentUser);
  av.textContent = currentUser ? userName(currentUser).charAt(0) : "";
  av.style.background = currentUser ? profileColor(currentUser) : "";
  $("add-subject").classList.toggle("hidden", !currentUser);
  // Välkomstvyn har egen logga+rubrik → dölj den vanliga "Flippa"-headern där (sparar höjd)
  $("subjects-screen").classList.toggle("welcome-active", !currentUser);

  // Ingen profil vald (t.ex. ny enhet) → välkomst-/väljarvy
  if (!currentUser) {
    list.innerHTML = welcomeHTML();
    list.querySelectorAll("[data-profile]").forEach((el) =>
      el.addEventListener("click", () => selectProfile(el.dataset.profile)));
    return;
  }
  // Bara den valda användarens områden
  const mine = content.filter((s) => s.owner === currentUser);
  if (!mine.length) {
    // Tilltala den som läser, inte profilen. "Inga ämnen för Lucas än" är skrivet över
    // axeln på användaren – han vet vem han är.
    list.innerHTML = `<p class="empty">Du har inga ämnen än. Tryck ＋ för att skapa ett.</p>`;
    return;
  }
  list.innerHTML = mine
    .map((s) => {
      const cardCount = s.lessons.reduce((n, l) => n + l.cards.length, 0);
      const flag = subjectFlag(s);
      return `<div class="row" data-subject="${s.id}">
        <span class="row-title">${flag ? flag + " " : ""}${esc(s.name)}</span>
        <span class="row-meta">${s.lessons.length} lekt · ${cardCount} ord</span>
      </div>`;
    })
    .join("");
  // Ingen penna här – namn/språk/ägare redigeras inne i området (✎ uppe på lektionsskärmen).
  list.querySelectorAll(".row").forEach((row) => {
    row.addEventListener("click", () => {
      if (suppressSubjectClick) return; // precis avslutat en drag-omordning
      openSubject(row.dataset.subject);
    });
    row.addEventListener("pointerdown", (e) => onRowPointerDown(e, row, list, subjectDragCfg));
  });
  maybeReloadForUpdate(); // säker plats → applicera ev. väntande app-uppdatering
}

// Profilväljaren: tryck → välj användare (enkel lista, lätt att utöka)
// Profilfärg för avatar/väljare (matchar mockupen). Fallback = accent.
const PROFILE_COLORS = { tom: "#5b8cff", hedvig: "#ff3d8f", wille: "#5bbf72", karin: "#c77dff", martin: "#ff8a3d", maria: "#2ec4b6", harry: "#e5484d", guest: "#9aa3b2" };
function profileColor(id) { return PROFILE_COLORS[id] || "var(--accent)"; }

// Väljer en profil (med lösenordslås vid byte till annan låst profil). true = bytt.
async function selectProfile(id) {
  const u = USERS.find((x) => x.id === id);
  if (!u) return false;
  if (u.lock && id !== currentUser) {
    const pw = await askPassword(`Lösenord för ${u.name}`);
    if (pw == null) return false;           // avbröt
    if (!(await verifyLock(u, pw.trim()))) { toast("Fel lösenord", 2500, "error"); return false; }
  }
  setUser(id);
  return true;
}

// Väljarlista (actionSheet) – används av "Byt användare" i inställningarna.
async function pickUser() {
  const choice = await actionSheet("Vem är du?", USERS.map((u) => ({ label: u.name + (u.lock ? " 🔒" : ""), value: u.id })));
  if (choice) await selectProfile(choice);
}

// Välkomst-/väljarvy vid first launch (ingen profil vald).
function welcomeHTML() {
  const cards = USERS.map((u) =>
    `<button class="welcome-card" data-profile="${u.id}" type="button">
       <span class="wc-av" style="background:${profileColor(u.id)}">${esc(u.name.charAt(0))}</span>
       <span class="wc-name">${esc(u.name)}</span>
       ${u.lock ? `<span class="wc-lock">${IC_LOCK}</span>` : ""}
     </button>`).join("");
  return `<div class="welcome">
      <div class="welcome-hero"><div class="welcome-logo"><img src="./icon-192.png" alt="Flippa"></div>
        <h2>Välkommen till Flippa</h2><p>Vem är du?</p></div>
      <div class="welcome-list">${cards}</div>
    </div>`;
}

// ---- Inställningsskärm (nås via avataren på ämnesskärmen) ----
function renderSettingsScreen() {
  const body = $("settings-body");
  body.innerHTML = `
    <div class="set-sec">Profil</div>
    <div class="set-card set-prof">
      <span class="set-av" style="background:${profileColor(currentUser)}">${esc(userName(currentUser).charAt(0))}</span>
      <span class="set-prof-name">${esc(userName(currentUser))}</span>
      <button class="set-switch-btn" id="set-switch" type="button">Byt</button>
    </div>
    ${notifSettingsHTML()}
    <div class="set-sec">Träning</div>
    <div class="set-card">
      <button class="set-row" id="set-levels" type="button">
        <span class="set-body"><span class="set-t">Mål & nivåer</span><span class="set-d">Kort/dag och veckomål</span></span>
        <span class="set-chev">›</span></button>
    </div>
    <div class="set-sec">AI</div>
    <div class="set-card">
      <button class="set-row" id="set-ai" type="button">
        <span class="set-body"><span class="set-t">AI-hjälp</span><span class="set-d">${
          aiPref() ? (aiPref() === "copy" ? "Kopierar frågan" : "Öppnar " + AI_TARGETS[aiPref()].namn)
                   : "Frågar varje gång"}</span></span>
        <span class="set-chev">›</span></button>
    </div>
    <div class="set-sec">Data</div>
    <div class="set-card">
      <button class="set-row" id="set-backup" type="button">
        <span class="set-body"><span class="set-t">Säkerhetskopiera</span><span class="set-d">Exportera / importera statistik</span></span>
        <span class="set-chev">›</span></button>${tradgardRad()}
    </div>
    <div class="set-sec">Om</div>
    <div class="set-card">
      <button class="set-row" id="set-changelog" type="button">
        <span class="set-body"><span class="set-t">Vad är nytt</span><span class="set-d">Flippa ${APP_VERSION}${latestChangelogDate() ? " · senast " + latestChangelogDate() : ""}</span></span>
        <span class="set-chev">›</span></button>${skarmMattRad()}
    </div>`;
  const sm = $("set-matt");
  if (sm) sm.onclick = openSkarmMatt;
  $("set-switch").onclick = pickUser;
  const scl = $("set-changelog");
  if (scl) scl.onclick = openChangelog;
  $("set-levels").onclick = openLevelsModal;
  $("set-ai").onclick = openAiPrefModal;
  $("set-backup").onclick = openBackup;
  const tg = $("set-tradgard");
  if (tg) tg.onclick = openTradgard;
  const pt = $("push-toggle");
  if (pt) pt.onclick = () => { const l = pushLocal(); if (l.enabled) disablePush(); else enablePush(l.time || "08:00"); };
  const ptime = $("push-time");
  if (ptime) ptime.onchange = () => setPushTime(ptime.value);
  const ptest = $("push-test");
  if (ptest) ptest.onclick = testPush;
}
// Ett val i taget med bock på det valda, i stället för en rad knappar: man ser
// nuvarande val redan i dialogen (actionSheet visade det bara i listan man kom
// från), och Spara/Avbryt gör det tydligt att inget ändras förrän man bekräftar.
function openAiPrefModal() {
  const nuvarande = aiPref() || "";
  let valt = nuvarande;
  const VAL = [
    { v: "claude", ic: () => AI_LOGO_CLAUDE, t: "Öppna Claude" },
    { v: "gpt",    ic: () => AI_LOGO_GPT,    t: "Öppna ChatGPT" },
    { v: "copy",   ic: () => scaleIcon(COPY_ICON_SVG, 18.0), t: "Kopiera frågan" },
    { v: "",       ic: () => scaleIcon(AI_STARS_SVG, 19.8),  t: "Fråga varje gång" },
  ];
  const m = openModal(`
    <h3>AI-hjälp</h3>
    <p class="modal-hint">Vad ska hända när du trycker <b>Ta hjälp av AI</b>?</p>
    <div class="pick-list" id="ai-pick">
      ${VAL.map((o) => `<button type="button" class="pick-item${o.v === valt ? " on" : ""}" data-v="${o.v}"><span class="pick-ic">${o.ic()}</span>${esc(o.t)}</button>`).join("")}
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" id="ai-cancel">Avbryt</button>
      <button class="btn-primary" id="ai-save">Spara</button>
    </div>`);
  m.querySelectorAll("#ai-pick .pick-item").forEach((b) => {
    b.onclick = () => {
      valt = b.dataset.v;
      m.querySelectorAll("#ai-pick .pick-item").forEach((x) => x.classList.toggle("on", x === b));
    };
  });
  m.querySelector("#ai-cancel").onclick = closeModal;
  m.querySelector("#ai-save").onclick = () => {
    closeModal();
    if (valt === nuvarande) return;      // inget ändrat → logga inget
    setAiPref(valt);
    track("ai-val-installning/" + (valt || "fraga"));
    renderSettingsScreen();
  };
}

function openSettings() {
  if (!currentUser) return;
  activeScreen = "settings";
  renderSettingsScreen();
  show("settings");
  track("oppna-installningar");
}
// Backup av statistik (flyttad hit från gamla ⋯-menyn)
async function openBackup() {
  const a = await actionSheet("Backup av statistik", [
    { label: "⬆︎ Exportera statistik", value: "export" },
    { label: "⬇︎ Importera statistik", value: "import" },
  ]);
  if (a === "export") openExport();
  else if (a === "import") openImport();
}

// =========================================================================
//  Push-notiser (daglig påminnelse) – beta. VAPID-publik nyckel; privat + DB-secret
//  ligger som GitHub-secrets och används av scripts/send-push.js (GitHub Actions).
// =========================================================================
const VAPID_PUBLIC = "BLOmvL_k3k4gnRqJ0bZ3-sBMJDZimWQrKLmDmq32p8fqQaL2dVWE1_NCPVLQCFzPC-sibyUlfwN8_R9jteHeBJs";
const PUSH_LOCAL_KEY = "flippa-push-local";     // { enabled, time } – lokal spegel för UI
const DEVICE_KEY = "flippa-device-id";          // slump-id per enhet (nyckel i /push)
const LAST_SUBJECT_KEY = "flippa-last-subject"; // senast öppnade ämnet, per profil
let pendingPushOpen = false;                    // sätts vid kallstart via #pushopen
// Plats att återgå till efter en uppdaterings-omladdning. sessionStorage överlever
// reload i samma flik men är tom vid äkta kallstart – så en gammal plats kan inte spöka.
let pendingRestore = null;
try {
  const raw = sessionStorage.getItem("flippa-restore");
  if (raw) { sessionStorage.removeItem("flippa-restore"); pendingRestore = JSON.parse(raw); }
} catch (_) { pendingRestore = null; }

// Återgå till ämnet – och lektionen – man var på före omladdningen. Hoppar tyst över
// om något hunnit försvinna (raderat på en annan enhet), då blir det startskärmen.
function restorePlaceAfterUpdate(p) {
  if (!p || !currentUser) return false;
  const s = p.subject && content.find((x) => x.id === p.subject && x.owner === currentUser);
  if (!s) return false;
  openSubject(s.id);
  if (p.screen === "editor" && p.lesson && s.lessons.some((l) => l.id === p.lesson)) openEditor(p.lesson);
  return true;
}

function deviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) { id = "d" + Math.random().toString(36).slice(2) + Date.now().toString(36); lsSet(DEVICE_KEY, id); }
  return id;
}
function pushSupported() { return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window; }
function isStandalone() { return (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true; }
function pushLocal() { try { return JSON.parse(localStorage.getItem(PUSH_LOCAL_KEY) || "{}"); } catch { return {}; } }
function setPushLocal(o) { lsSet(PUSH_LOCAL_KEY, JSON.stringify(o)); }
function localToday() { return new Date().toLocaleDateString("sv-SE"); } // YYYY-MM-DD
// lastSent-startvärde: har vald tid redan passerat idag → sätt idag (undvik direkt-knuff);
// ligger tiden framåt → null så den fyras idag vid rätt tid.
function lastSentInit(time) {
  const d = new Date(), nowMin = d.getHours() * 60 + d.getMinutes();
  const [th, tm] = String(time || "08:00").split(":").map(Number);
  return nowMin >= (th * 60 + tm) ? localToday() : null;
}
function urlB64ToUint8(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const s = (b64 + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(s), arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

async function enablePush(time) {
  time = time || "08:00";
  if (!pushSupported()) { toast("Notiser stöds inte i den här webbläsaren", 3500, "error"); return; }
  if (!isStandalone()) { toast("Lägg till Flippa på hemskärmen först – notiser kräver den installerade appen", 4500, "error"); return; }
  let perm;
  try { perm = await Notification.requestPermission(); } catch (_) { perm = Notification.permission; }
  if (perm !== "granted") {
    toast(perm === "denied" ? "Notiser är blockerade – slå på i telefonens inställningar" : "Du nekade notiser", 4000, "error");
    renderSettingsScreen(); return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(VAPID_PUBLIC) });
    await db.ref("push/" + deviceId()).set({
      subscription: JSON.parse(JSON.stringify(sub)),
      time, enabled: true, lastSent: lastSentInit(time),
      user: currentUser || null, ua: (navigator.userAgent || "").slice(0, 120),
      updatedAt: firebase.database.ServerValue.TIMESTAMP,
    });
    setPushLocal({ enabled: true, time });
    track("push-pa");
  } catch (e) { console.error(e); toast("Kunde inte slå på notiser", 3500, "error"); }
  renderSettingsScreen();
}
async function disablePush() {
  try { const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); if (sub) await sub.unsubscribe(); } catch (_) {}
  try { await db.ref("push/" + deviceId()).remove(); } catch (_) {}
  setPushLocal({ enabled: false, time: pushLocal().time || "08:00" });
  track("push-av");
  renderSettingsScreen();
}
async function setPushTime(time) {
  setPushLocal({ enabled: true, time });
  try { await db.ref("push/" + deviceId()).update({ time, lastSent: lastSentInit(time) }); } catch (_) {}
}
async function testPush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification("Dags att flippa!", { body: "Kör ett pass direkt", icon: "./icon-192.png", badge: "./icon-192.png", tag: "flippa-test" });
  } catch (_) { toast("Kunde inte visa testnotis", 3000, "error"); }
}
// Notis-tryck → hoppa in i senast valda ämne (annars huvudskärmen).
// Per profil: enheten delas, och Hedvigs spanska ska inte öppnas för Wille. Den
// gamla globala nyckeln läses som fallback så ingen tappar sin plats vid bytet.
function setLastSubject(id) {
  const alla = loadLS(LAST_SUBJECT_KEY);
  if (currentUser) { alla[currentUser] = id; lsSet(LAST_SUBJECT_KEY, JSON.stringify(alla)); }
}
function lastSubjectId() {
  const rå = localStorage.getItem(LAST_SUBJECT_KEY) || "";
  if (rå && rå[0] !== "{") return rå;                 // äldre format: ett enda id
  try { return (JSON.parse(rå || "{}"))[currentUser] || ""; } catch (_) { return ""; }
}
function lastSubject() {
  const id = lastSubjectId();
  return (id && content.find((x) => x.id === id && x.owner === currentUser)) || null;
}
function openLastSubjectFromPush() {
  if (!currentUser) { renderSubjects(); return; }
  const s = lastSubject();
  if (s) openSubject(s.id); else renderSubjects();
}

// Notis-sektionen i inställningarna – olika states beroende på miljö/behörighet.
function notifSettingsHTML() {
  const beta = `<span class="beta-badge">beta</span>`;
  const head = `<div class="set-sec">Påminnelser ${beta}</div>`;
  if (!pushSupported() || !isStandalone()) {
    return head + `<div class="set-note">📲 Lägg till Flippa på hemskärmen först – dagliga påminnelser funkar bara i den installerade appen (särskilt på iPhone).</div>`;
  }
  if (Notification.permission === "denied") {
    return head + `<div class="set-card"><div class="set-row static">
      <span class="set-body"><span class="set-t">Daglig påminnelse</span><span class="set-d bad">Notiser är blockerade för Flippa</span></span>
      <span class="sw dis"></span></div></div>
      <div class="set-note">Slå på igen i telefonens Inställningar → Flippa → Notiser.</div>`;
  }
  const local = pushLocal();
  const on = Notification.permission === "granted" && !!local.enabled;
  const time = local.time || "08:00";
  let rows = `<div class="set-row" id="push-toggle-row">
      <span class="set-body"><span class="set-t">Daglig påminnelse</span>${on ? "" : `<span class="set-d">Slå på för en daglig pushnotis</span>`}</span>
      <span class="sw ${on ? "on" : ""}" id="push-toggle"></span></div>`;
  if (on) {
    rows += `<div class="set-row static">
      <span class="set-body"><span class="set-t">Påminn mig</span><span class="set-d">Kommer inom en kvart efter vald tid</span></span>
      <input type="time" id="push-time" class="set-time" value="${time}"></div>`;
    rows += `<button class="set-row" id="push-test" type="button">
      <span class="set-body"><span class="set-t">Testa notisen</span><span class="set-d">Visa en direkt på den här enheten</span></span>
      <span class="set-chev">›</span></button>`;
  }
  return head + `<div class="set-card">${rows}</div>`;
}

// ---- Versionshistorik ("Vad är nytt") – höjdpunkter (C) + hela listan under fler-knapp (A) ----
function changelogLog() { return (typeof CHANGELOG !== "undefined" && Array.isArray(CHANGELOG)) ? CHANGELOG : []; }
// Slå ihop poster med samma datum (max en per dag). Loggen är nyast först → första
// förekomsten av ett datum bär senaste versionen den dagen; övriga items läggs under.
function mergedByDay(log) {
  const out = [], idx = {};
  log.forEach((e) => {
    if (idx[e.date] == null) { idx[e.date] = out.length; out.push({ date: e.date, ver: e.ver, items: e.items.slice() }); }
    else out[idx[e.date]].items.push(...e.items);
  });
  return out;
}
// Håll ihop dag+månad (hårt mellanslag), men låt året få radbryta: "4 juli 2026" → "4 juli 2026".
function nbspDate(d) { return String(d).replace(" ", " "); }
// Datum för senaste FRAMHÄVDA posten (visas på ingångsraderna).
function latestChangelogDate() {
  const e = changelogLog().find((x) => x.items.some((i) => i.hi));
  return e ? e.date : "";
}
function renderChangelog() {
  const merged = mergedByDay(changelogLog());
  const hi = [];
  merged.forEach((e) => e.items.forEach((i) => { if (i.hi) hi.push({ ...i, when: e.date }); }));
  // Visa ALLA höjdpunkter (ej bara senaste X) – vi släpper nytt ofta. Små
  // månadsavgränsare (samma stil som lektionsrubrikerna i globala sök) delar upp dem.
  let curMonth = "";
  const cards = hi.map((i) => {
    const parts = String(i.when).split(" "); // "9 juli 2026" → ["9","juli","2026"]
    const mk = parts.length >= 3 ? parts[1] + " " + parts[2] : i.when;
    let sep = "";
    if (mk !== curMonth) { curMonth = mk; sep = `<div class="c-month">${esc(mk)}</div>`; }
    return sep + `<div class="c-card"><div class="c-ico">${i.ico || "✨"}</div>
      <div><div class="c-title">${esc(i.t.split(" – ")[0])}<span class="c-when">${esc(nbspDate(i.when))}</span></div>
      <div class="c-desc">${esc(i.desc || i.t)}</div></div></div>`;
  }).join("");
  const full = merged.map((e) =>
    `<div class="a-entry"><div class="a-head"><span class="a-date">${esc(nbspDate(e.date))}</span><span class="a-ver">${esc(e.ver)}</span></div>
      <ul class="a-bullets">${e.items.map((i) => `<li>${esc(i.t)}</li>`).join("")}</ul></div>`).join("");
  $("clog-body").innerHTML =
    `<div class="c-intro">Större nyheter i Flippa.</div>${cards}
     <button class="clog-more" id="clog-more" type="button">Visa hela versionshistoriken</button>
     <div class="clog-full hidden" id="clog-full">${full}</div>`;
  $("clog-more").onclick = () => {
    const f = $("clog-full"); f.classList.toggle("hidden");
    const open = !f.classList.contains("hidden");
    $("clog-more").textContent = open ? "Dölj versionshistoriken" : "Visa hela versionshistoriken";
    // Listan fälls ut NEDANFÖR det synliga, så utan scroll ser det ut som att inget hände.
    // scrollIntoView räckte inte: knappen ligger sist i en maskad scrollyta och
    // offsetParent är overlayn (position:fixed), inte scrollytan – så vi räknar fram
    // positionen ur rect-differensen i stället. Deterministiskt och testbart.
    if (open) requestAnimationFrame(() => {
      const body = $("clog-body"), btn = $("clog-more");
      if (!body || !btn) return;
      const top = body.scrollTop + btn.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
      body.scrollTo({ top: Math.max(0, top), behavior: prefersReducedMotion ? "auto" : "smooth" });
    });
  };
}
function openChangelog() {
  renderChangelog();
  const el = $("changelog-screen");
  el.classList.remove("hidden");
  if (prefersReducedMotion) { el.classList.add("open"); }
  else { void el.offsetWidth; el.classList.add("open"); } // reflow → transition triggar (glid in från höger)
  track("oppna-changelog");
}
function closeChangelog() {
  const el = $("changelog-screen");
  if (prefersReducedMotion) { el.classList.remove("open"); el.classList.add("hidden"); return; }
  el.classList.remove("open"); // glid ut åt höger
  let done = false;
  const finish = () => { if (done) return; done = true; el.classList.add("hidden"); el.removeEventListener("transitionend", finish); };
  el.addEventListener("transitionend", finish);
  setTimeout(finish, 300); // fallback om transitionend uteblir
}

function openSubject(id) {
  currentSubject = content.find((s) => s.id === id);
  setLastSubject(id); // notis-tryck OCH "fortsätt där du var" vid kallstart
  $("lessons-search").value = "";
  syncLessonsClear();
  renderLessons();
  requestAnimationFrame(() => lessonsSearchCtl && lessonsSearchCtl.hideAtRest()); // sökfältet dolt vid entré
}

function dueCountForLessons(lessons, starredOnly) {
  const now = Date.now();
  const dirMode = dirSelect.value; // räkna i vald riktning (matchar vad passet ger)
  // Dagens nya ord (låda 0) räknas också – men de väljs per ämne, så vi
  // begränsar setet till de lektioner vi räknar på.
  const newSet = new Set(todaysNewCards(currentSubject).map((c) => c.id));
  let n = 0;
  lessons.forEach((l) =>
    l.cards.forEach((c) => {
      if ((isDueNow(c, dirMode, now) || newSet.has(c.id)) && (!starredOnly || isFav(c)) && kortAktivt(c)) n++;
    })
  );
  return n;
}

function renderLessons(keepChoosers) {
  if (currentSubject) {
    loadAudioMap(subjectLang(currentSubject)); // färdiga uttalsfiler, om språket har några
    applySavedDir();                           // ämnets egen riktning
    if (libIndex) uppdateraBibliotekUI();
    else loadLibrary().then(uppdateraBibliotekUI);
  }
  if (!currentSubject) return renderSubjects();
  stopHandsfree();
  if (!keepChoosers) closeChoosers(); // priofilter-toggle uppdaterar listan men håller väljaren öppen
  syncOptionPills();
  if (rowDrag && rowDrag.active) return; // rita inte om mitt i en drag-omordning
  // Plocka färsk referens (innehåll kan ha uppdaterats från Firebase)
  currentSubject = content.find((s) => s.id === currentSubject.id) || currentSubject;
  activeScreen = "lessons";
  show("lessons");
  $("lessons-title").textContent = (subjectFlag(currentSubject) ? subjectFlag(currentSubject) + " " : "") + currentSubject.name;

  const dueBtn = $("due-btn");
  const focus = onlyStarred();
  const due = dueCountForLessons(activeLessons(currentSubject), focus); // matchar passet: pausade (och ev. ostjärnade) räknas inte
  if (due > 0) {
    dueBtn.textContent = focus ? `⭐ Stjärnord att öva (${due})` : `⏰ Dags att öva (${due})`;
    dueBtn.classList.remove("hidden");
    dueBtn.onclick = () => startDueSession(); // ej (event) → continuing=false → runSeen nollställs (ny runda)
  } else {
    dueBtn.classList.add("hidden");
  }
  // Tom-not: filter aktivt + inget behörigt just nu + det FINNS ord på urbockade nivåer
  const pf = prioFilterFor(currentSubject.id);
  const prioActive = !!pf;
  const hasExcluded = prioActive && activeLessons(currentSubject).some((l) => l.cards.some((c) => !prioAllowed(c)));
  $("prio-empty-note").classList.toggle("hidden", !(due === 0 && hasExcluded));

  // Glosor/Grammatik-toggeln: bara för språk med en deployad Gnugga. I grammatik-
  // läget döljs glosinnehållet (pillren, dags-knappen, listan) och grammatikvyn
  // visas i stället – due-knappens och tom-notens ordinarie logik ovan har redan
  // körts, så här räcker det att gömma dem ovanpå.
  const gnuggaUrl = gnuggaUrlFor(currentSubject);
  if (currentSubject.id !== lessonsViewSubjectId) { lessonsViewSubjectId = currentSubject.id; lessonsView = "glosor"; }
  const grammatik = !!gnuggaUrl && lessonsView === "grammatik";
  $("lessons-seg").classList.toggle("hidden", !gnuggaUrl);
  $("seg-glosor").className = grammatik ? "" : "on-blue";
  $("seg-grammatik").className = grammatik ? "on-mint" : "";
  document.querySelector("#lessons-screen .opt-wrap").classList.toggle("hidden", grammatik);
  $("lessons-search-btn").classList.toggle("hidden", grammatik);
  $("lessons-scroll").classList.toggle("hidden", grammatik);
  $("grammatik-view").classList.toggle("hidden", !grammatik);
  if (grammatik) {
    dueBtn.classList.add("hidden");
    $("prio-empty-note").classList.add("hidden");
    renderGrammatik(gnuggaUrl);
    return;
  }
  const list = $("lessons-list");
  clearListShadow($("lessons-scroll"));
  const filter = ($("lessons-search").value || "").trim().toLowerCase();
  if (!currentSubject.lessons.length) {
    // Tomt område är enda stället där erbjudandet är efterfrågat i stället för i vägen.
    list.innerHTML = `<p class="empty">Inga lektioner än. Tryck ＋ för att skapa en.</p>`
      + `<button type="button" class="lib-promo hidden" id="lib-promo">
           <span class="lib-ico" aria-hidden="true">📚</span>
           <span class="lib-txt">
             <span class="lib-t">Hämta färdigt innehåll</span>
             <span class="lib-d">Kurerade ordlistor för det här språket – klara att träna på.</span>
           </span>
         </button>`;
    const promo = $("lib-promo");
    if (promo) promo.onclick = () => { track("bibliotek/via-tomt-omrade"); openLibrary(); };
    uppdateraBibliotekUI();
    return;
  }
  // Global sök: visa matchande ORD direkt (platt lista grupperad per lektion) i stället
  // för att filtrera lektionslistan. Lektionerna sorteras alfabetiskt (ingen relevans-
  // viktning – alla substrängsträffar är likvärdiga, så alfabetiskt är mest förutsägbart).
  // Tak på antal träffar skyddar mot skenande listor. Tryck på en träff → öppnar ordets
  // redigeringsdialog direkt (lektionen renderas bakom, så Stäng → editorn, Bakåt → listan).
  if (filter) {
    const raw = ($("lessons-search").value || "").trim();
    const CAP = 50;
    const groups = [];
    let totalMatches = 0;
    currentSubject.lessons.forEach((l) => {
      const hits = l.cards.filter((c) => cardMatchesQuery(c, filter));
      if (hits.length) { groups.push({ l, hits }); totalMatches += hits.length; }
    });
    groups.sort((a, b) => sortCollator.compare(a.l.name, b.l.name)); // alfabetiskt per lektionsnamn
    if (!totalMatches) {
      const canLookUp = !!subjectLang(currentSubject); // uppslag kräver att ämnet har ett språk
      list.innerHTML = `<p class="empty">Inga ord matchar "${esc(raw)}".</p>`
        + (canLookUp ? `<p class="empty"><button type="button" class="link-action" id="lookup-add">${IC_LOOKUP} Slå upp &amp; lägg till</button></p>` : "");
      if (canLookUp) $("lookup-add").onclick = () => openAddDialog({ segment: "lookup", prefill: raw, pickLesson: true });
      return;
    }
    // Markera första träffen (skydda mot HTML i speglat innehåll via esc). fold=true på
    // målspråkssidan, så markeringen hittar samma träff som filtret gjorde.
    const hl = (text, fold) => {
      const hay = fold ? foldLower(text) : String(text || "").toLowerCase();
      const needle = fold ? foldDia(filter) : filter;
      const i = hay.indexOf(needle);
      if (i < 0) return esc(text);
      return esc(text.slice(0, i)) + "<mark>" + esc(text.slice(i, i + needle.length)) + "</mark>" + esc(text.slice(i + needle.length));
    };
    let shown = 0, truncated = false, html = "";
    for (const g of groups) {
      if (shown >= CAP) { truncated = true; break; }
      let rows = "";
      for (const c of g.hits) {
        if (shown >= CAP) { truncated = true; break; }
        rows += `<div class="row search-hit" data-lesson="${g.l.id}" data-card="${c.id}"><span class="sh-front" dir="auto">${hl(c.front, true)}</span><span class="sh-back" dir="auto">${hl(c.back)}</span></div>`;
        shown++;
      }
      html += `<div class="search-group"><span class="sg-name">${esc(g.l.name)}</span><span class="sg-count">${g.hits.length}</span></div>` + rows;
    }
    if (truncated) html += `<p class="search-more">+ ${totalMatches - shown} till – förfina sökningen</p>`;
    list.innerHTML = html;
    list.querySelectorAll(".search-hit").forEach((row) =>
      row.addEventListener("click", () => { openEditor(row.dataset.lesson); editWord(row.dataset.card); }));
    return;
  }
  const lessonsToShow = currentSubject.lessons;
  // Behärskning per lektion: andel ord i låda ≥ 4 ("inlärt"), på väg = låda 1–3, ny = låda 0.
  // Riktningen följer den valda dir-selecten (blandat = svagaste av de två riktningarna),
  // samma logik som Leitner-stapeln på statistikfliken. Icke-muterande läsning ur srs.
  const dirMode = $("dir-select").value;
  const boxOf = (c) => {
    const fb = (srs[srsKey(c, "f2b")] || {}).box || 0;
    const bb = (srs[srsKey(c, "b2f")] || {}).box || 0;
    return dirMode === "f2b" ? fb : dirMode === "b2f" ? bb : Math.min(fb, bb);
  };
  list.innerHTML = lessonsToShow
    .map((l) => {
      const paused = isLessonPaused(l.id);
      const d = dueCountForLessons([l]);
      const dueTag = d > 0 ? `<span class="due-tag">⏰ ${d}</span>` : "";
      const pauseIco = paused ? ` <span class="lesson-paused-ico" title="Pausad" aria-label="Pausad">${IC_PAUSE}</span>` : "";
      // Behärskning mäts mot valda prio-nivåer (filtret). Utan aktivt filter = alla ord.
      const scope = l.cards.filter((c) => prioAllowed(c));
      const total = scope.length;
      let learned = 0, learning = 0;
      scope.forEach((c) => { const bx = boxOf(c); if (bx >= 4) learned++; else if (bx >= 1) learning++; });
      const pct = total ? Math.round((learned / total) * 100) : 0;
      const lw = total ? (learned / total) * 100 : 0;
      const gw = total ? (learning / total) * 100 : 0;
      // Filter aktivt: "212 ord (320)" = 212 på valda nivåer av 320 totalt i lektionen.
      const cntLabel = prioActive ? `${total} ord (${l.cards.length})` : `${total} ord`;
      return `<div class="row lesson-row${paused ? " paused" : ""}" data-lesson="${l.id}">
        <div class="row-l1">
          <span class="row-title"><span class="row-name">${esc(l.name)}</span>${pauseIco}</span>
          <span class="row-r">${dueTag}<button class="row-edit" data-edit="${l.id}" title="Öppna lektionen för att ändra">›</button></span>
        </div>
        <div class="row-l2">
          <span class="mbar"><i class="m-learned" style="width:${lw}%"></i><i class="m-learning" style="width:${gw}%"></i></span>
          <span class="m-pct">${pct}%</span>
          <span class="m-cnt">${cntLabel}</span>
        </div>
      </div>`;
    })
    .join("");
  list.querySelectorAll(".row").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest(".row-edit")) return;
      if (suppressLessonClick) return; // precis avslutat en drag-omordning
      startLessonSession(row.dataset.lesson); // pausad lektion går fortfarande att öva manuellt
    });
    row.addEventListener("pointerdown", (e) => onRowPointerDown(e, row, list, lessonDragCfg));
  });
  list.querySelectorAll(".row-edit").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openEditor(btn.dataset.edit);
    });
  });
  maybeReloadForUpdate(); // säker plats → applicera ev. väntande app-uppdatering
}

// ---- Gnugga inbäddad (testvecka B-lite) ----
// Fullskärmstakeover à la träningspasset: Flippas tabbar döljs (updateTabbar),
// kvar är ‹-raden + iframen. Iframen skapas vid första öppningen och ligger
// sedan kvar monterad, så Gnugga står där man lämnade den om man går in igen.
// Grammatikvyn: ingångskortet + status läst ur Gnuggas localStorage. Apparna delar
// origin, så Gnuggas nycklar (gnugga-<språk>-progress) ligger i samma lagring och
// uppdateras live när man gnuggat och kommer tillbaka (renderLessons körs på retur).
function renderGrammatik(url) {
  $("gnugga-entry").onclick = () => openGnugga(url);
  gnuggaPull(); // färska siffror ur iframen om den är öppnad (retur från ett pass)
  const box = $("gnugga-status");
  let P = null;
  try { P = JSON.parse(localStorage.getItem(`gnugga-${gnuggaLangKey(currentSubject)}-progress`)); } catch (_) {}
  const rad = (ico, text) => `<div class="gs-row"><span class="gs-i">${ico}</span><span class="gs-m">${text}</span></div>`;
  const dagar = P && P.days ? Object.keys(P.days) : [];
  if (!dagar.length) {
    box.innerHTML = rad("✨", "Inget gnuggat på den här enheten än – kör första passet!");
    return;
  }
  // Gnuggas datum är lokala "ÅÅÅÅ-MM-DD"-strängar; jämför i lokal tid
  const dag = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
  const nu = new Date(); const idag = new Date(nu.getFullYear(), nu.getMonth(), nu.getDate());
  const diffDagar = (s) => Math.round((idag - dag(s)) / 86400000);
  const senaste = diffDagar(dagar.slice().sort().pop());
  const senasteText = senaste <= 0 ? "i dag" : senaste === 1 ? "i går" : `för ${senaste} dagar sedan`;
  const vecka = dagar.filter((s) => { const d = diffDagar(s); return d >= 0 && d < 7; }).length;
  const ord = Object.keys(P.items || {}).length;
  const monster = Object.values(P.pat || {}).filter((s) => s && s.seen > 0).length;
  box.innerHTML =
    rad("🗓️", `Senast gnuggat: <b>${senasteText}</b>`) +
    rad("🔥", `${vecka} av 7 dagar senaste veckan`) +
    rad("📚", `${ord} ord gnuggade · ${monster} mönster påbörjade`);
}

// ---- Lagringsbrygga Flippa ↔ Gnugga-iframen ----
// Flippas egen localStorage är sanningskällan för gnuggframstegen. På vissa
// iOS-versioner får iframes i standalone-PWA:er FLYKTIG lagring (nollas när
// appen startas om), så iframens lagring behandlas som arbetskopia: när ramen
// laddats seedas den från Flippas kopia (och laddas om en gång om något skrevs),
// och speglas tillbaka vid retur, var 20:e sekund och när appen göms. Delar
// iframe och värdapp redan lagring (samma origin, normalfallet) blir bryggan
// en ofarlig no-op: alla jämförelser är då lika och inget skrivs eller laddas om.
let gnuggaFrame = null, gnuggaFrameLang = null, gnuggaPullTimer = null;
function gnuggaSyncKeys() { return [`gnugga-${gnuggaFrameLang}-progress`, "gnugga-settings"]; }
function gnuggaFrameStorage() {
  try { return gnuggaFrame && gnuggaFrame.contentWindow && gnuggaFrame.contentWindow.localStorage; }
  catch (_) { return null; }
}
function gnuggaPull() { // iframen → Flippas lagring
  const fs = gnuggaFrameStorage(); if (!fs || !gnuggaFrameLang) return;
  gnuggaSyncKeys().forEach((k) => {
    try { const v = fs.getItem(k); if (v != null && v !== localStorage.getItem(k)) lsSet(k, v); } catch (_) {}
  });
}
function gnuggaSeed() { // Flippas lagring → iframen; ladda om ramen om något faktiskt skrevs
  const fs = gnuggaFrameStorage(); if (!fs || !gnuggaFrameLang) return;
  let seedat = false;
  gnuggaSyncKeys().forEach((k) => {
    try { const v = localStorage.getItem(k); if (v != null && v !== fs.getItem(k)) { fs.setItem(k, v); seedat = true; } } catch (_) {}
  });
  if (seedat) { try { gnuggaFrame.contentWindow.location.reload(); } catch (_) {} }
}
document.addEventListener("visibilitychange", () => { if (document.hidden) gnuggaPull(); });
window.addEventListener("pagehide", gnuggaPull);

function openGnugga(url) {
  if (!gnuggaFrame) {
    gnuggaFrameLang = gnuggaLangKey(currentSubject);
    gnuggaFrame = document.createElement("iframe");
    gnuggaFrame.id = "gnugga-frame";
    gnuggaFrame.src = url;
    gnuggaFrame.title = "Gnugga – grammatikdrill";
    gnuggaFrame.addEventListener("load", gnuggaSeed); // körs även efter seed-omladdningen: då är allt lika → ingen loop
    $("gnugga-holder").appendChild(gnuggaFrame);
  }
  activeScreen = "gnugga";
  show("gnugga");
  clearInterval(gnuggaPullTimer);
  gnuggaPullTimer = setInterval(() => { if (shownScreen === "gnugga") gnuggaPull(); else { clearInterval(gnuggaPullTimer); gnuggaPullTimer = null; } }, 20000);
  track("/gnugga-oppnad");
}
$("seg-glosor").addEventListener("click", () => { if (lessonsView !== "glosor") { lessonsView = "glosor"; renderLessons(); } });
$("seg-grammatik").addEventListener("click", () => { if (lessonsView !== "grammatik") { lessonsView = "grammatik"; renderLessons(); } });

// ---- Drag & drop-omordning av rader (långtryck) – lektioner och ämnen ----
// Generisk motor: raderna som ligger i listEl dras om; en liten cfg avgör
// vilka id:n som omordnas, hur ordningen sparas och vilken klick-spärr som sätts.
let rowDrag = null;
let suppressLessonClick = false;
let suppressSubjectClick = false;

function onRowPointerDown(e, row, listEl, cfg) {
  if (e.target.closest(".row-edit")) return;
  if (e.button != null && e.button > 0) return;
  const state = { row, listEl, cfg, pointerId: e.pointerId, startY: e.clientY, active: false };
  rowDrag = state;
  state.moveHandler = (ev) => onRowPointerMove(ev, state);
  state.upHandler = (ev) => onRowPointerUp(ev, state);
  window.addEventListener("pointermove", state.moveHandler, { passive: false });
  window.addEventListener("pointerup", state.upHandler);
  window.addEventListener("pointercancel", state.upHandler);
  state.holdTimer = setTimeout(() => beginRowDrag(state), 420);
}

function cleanupRowDrag(state) {
  clearTimeout(state.holdTimer);
  window.removeEventListener("pointermove", state.moveHandler);
  window.removeEventListener("pointerup", state.upHandler);
  window.removeEventListener("pointercancel", state.upHandler);
  if (state.touchBlocker) document.removeEventListener("touchmove", state.touchBlocker);
  if (rowDrag === state) rowDrag = null;
}

function beginRowDrag(state) {
  const rows = [...state.listEl.querySelectorAll(".row")];
  state.rows = rows;
  state.rects = rows.map((r) => r.getBoundingClientRect());
  state.index = rows.indexOf(state.row);
  if (state.index < 0) { cleanupRowDrag(state); return; }
  state.gap = state.rects[0].height + 10;
  state.targetIndex = state.index;
  state.active = true;
  state.row.classList.add("dragging");
  try { state.row.setPointerCapture(state.pointerId); } catch (e) {}
  state.touchBlocker = (te) => te.preventDefault(); // stoppa sidans scroll under drag (iOS)
  document.addEventListener("touchmove", state.touchBlocker, { passive: false });
  if (navigator.vibrate) navigator.vibrate(12);
}

function onRowPointerMove(ev, state) {
  if (!state.active) {
    if (Math.abs(ev.clientY - state.startY) > 8) cleanupRowDrag(state); // rörde sig = scroll, avbryt
    return;
  }
  ev.preventDefault();
  const dy = ev.clientY - state.startY;
  state.row.style.transform = `translateY(${dy}px) scale(1.03)`;
  const draggedCenter = state.rects[state.index].top + state.rects[state.index].height / 2 + dy;
  let newIndex = 0;
  state.rects.forEach((r, i) => {
    if (i === state.index) return;
    if (r.top + r.height / 2 < draggedCenter) newIndex++;
  });
  state.targetIndex = newIndex;
  state.rows.forEach((r, i) => {
    if (i === state.index) return;
    let shift = 0;
    if (state.index < state.targetIndex && i > state.index && i <= state.targetIndex) shift = -state.gap;
    else if (state.index > state.targetIndex && i >= state.targetIndex && i < state.index) shift = state.gap;
    r.style.transform = shift ? `translateY(${shift}px)` : "";
  });
}

function onRowPointerUp(ev, state) {
  if (!state.active) { cleanupRowDrag(state); return; }
  const fromIndex = state.index;
  const toIndex = state.targetIndex;
  state.rows.forEach((r) => (r.style.transform = ""));
  state.row.classList.remove("dragging");
  state.active = false;
  cleanupRowDrag(state);
  state.cfg.setSuppress(true);
  setTimeout(() => state.cfg.setSuppress(false), 350);
  if (fromIndex !== toIndex) {
    const ids = state.cfg.getIds();
    const [moved] = ids.splice(fromIndex, 1);
    ids.splice(toIndex, 0, moved);
    state.cfg.persist(ids);
  }
}

const lessonDragCfg = {
  getIds: () => currentSubject.lessons.map((l) => l.id),
  persist: persistLessonOrder,
  setSuppress: (v) => { suppressLessonClick = v; },
};
const subjectDragCfg = {
  getIds: () => content.filter((s) => s.owner === currentUser).map((s) => s.id),
  persist: persistSubjectOrder,
  setSuppress: (v) => { suppressSubjectClick = v; },
};

function persistLessonOrder(orderedIds) {
  const subj = content.find((s) => s.id === currentSubject.id) || currentSubject;
  orderedIds.forEach((id, i) => {
    const les = subj.lessons.find((l) => l.id === id);
    if (les) les.order = i;
  });
  subj.lessons.sort(byOrder);
  currentSubject = subj;
  renderLessons(); // optimistisk omritning
  const updates = {};
  orderedIds.forEach((id, i) => (updates[`${subj.id}/lessons/${id}/order`] = i));
  enqueue([{ op: "batch", updates }]);
}

function persistSubjectOrder(orderedIds) {
  orderedIds.forEach((id, i) => {
    const s = content.find((x) => x.id === id);
    if (s) s.order = i;
  });
  content.sort(byOrder);
  renderSubjects(); // optimistisk omritning
  const updates = {};
  orderedIds.forEach((id, i) => (updates[`${id}/order`] = i));
  enqueue([{ op: "batch", updates }]);
}

// Back-knappar
document.querySelectorAll("[data-back]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.back;
    closeChoosers(); // stäng ev. öppen väljare när man backar
    if (activeScreen === "training") { commitSessionStats(); session = null; } // logga avbrutet pass
    if (target === "subjects") renderSubjects();
    else if (target === "lessons") renderLessons();
  });
});

// Svep höger för att gå tillbaka (lektion → ämne, ämne → huvudskärm). Ignorerar
// vertikala svep (scroll) och vänster-svep (radera-svep). Navigerar direkt och
// sväljer den efterföljande klicken så att radens klick (öppna/starta) inte triggas.
let swipeNavGuard = false;
document.addEventListener("click", (e) => {
  if (swipeNavGuard) { e.stopPropagation(); e.preventDefault(); }
}, true);
function enableBackSwipe(screenEl) {
  let sx = 0, sy = 0, lx = 0, ly = 0, tracking = false, decided = false, horiz = false;
  // Avgör riktningen utifrån en förflyttning. Bryts ut ur pointermove eftersom ett
  // riktigt snabbt svep kan ge NOLL move-händelser – då måste beslutet kunna tas
  // vid släppet i stället, annars händer ingenting alls. (Buggrapport: svårt att
  // svepa tillbaka när man sveper fort.)
  const avgor = (x, y) => {
    if (decided) return;
    const dx = x - sx, dy = y - sy;
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
    decided = true;
    horiz = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.3; // tydligt höger-svep
    if (!horiz) tracking = false; // vertikalt/vänster → lämna (scroll / radera-svep)
  };
  screenEl.addEventListener("pointerdown", (e) => {
    if (e.button != null && e.button > 0) return;
    sx = lx = e.clientX; sy = ly = e.clientY;
    tracking = true; decided = false; horiz = false;
  });
  screenEl.addEventListener("pointermove", (e) => {
    if (!tracking) return;
    lx = e.clientX; ly = e.clientY;
    avgor(lx, ly);
  });
  const end = (x, y) => {
    if (!tracking) return;
    avgor(x, y);                     // hann ingen move avgöra riktningen: gör det nu
    const ok = tracking && horiz && (x - sx) > 70;
    tracking = false;
    if (!ok) return;
    swipeNavGuard = true;                              // svälj efterföljande klick
    setTimeout(() => { swipeNavGuard = false; }, 400);
    const target = screenEl.querySelector(".back-btn") && screenEl.querySelector(".back-btn").dataset.back;
    closeChoosers();
    if (target === "subjects") renderSubjects();
    else if (target === "lessons") renderLessons();
  };
  screenEl.addEventListener("pointerup", (e) => end(e.clientX, e.clientY));
  // pointercancel = webbläsaren tog över gesten. Hade svepet redan passerat tröskeln
  // var avsikten tydlig, så det får räknas – annars tappas snabba svep som systemet
  // hinner klassa som scroll. Sista kända position används, eftersom cancel-eventets
  // koordinater inte är att lita på.
  screenEl.addEventListener("pointercancel", () => end(lx, ly));
}
enableBackSwipe($("lessons-screen"));  // ämne → huvudskärm
enableBackSwipe($("editor-screen"));   // lektion → ämne
enableBackSwipe($("settings-screen")); // inställningar → huvudskärm

$("congrats-done").addEventListener("click", () => renderLessons());

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// =========================================================================
//  Träning – sessionskö
// =========================================================================
const card = $("card");
const cardInner = card.querySelector(".card-inner");
const cardFront = $("card-front");
const cardFrontText = $("card-front-text");
const cardFrontHint = $("card-front-hint");
const cardAnswer = $("card-answer");
const cardHint = $("card-hint");
const cardFrontForm = $("card-front-form");
const cardForm = $("card-form");
const cardFrontTr = $("card-front-tr");
const cardTr = $("card-tr");
// Translitterering (fältet "tr" på kortet): latinsk uttalsform av det utländska ordet,
// för den som inte läser skriften än. HÅRDKODAT till persiska så länge – det här är
// ett försök, och först när mekaniken visat sig bära är det värt att bygga ut den till
// redigering, CSV-import och AI-prompt.
function subjectUsesTranslit() {
  return String(subjectLang(currentSubject) || "").split("-")[0].toLowerCase() === "fa";
}
// Böjningen hör till det UTLÄNDSKA ordet och följer med dit det visas: i f2b står
// det på frågesidan (syns direkt), i b2f på svarssidan (efter flippen). Tomt när
// ämnet inte har böjning påslaget, så inget renderas för andras ämnen.
function paintCardForm(c, showFrontFirst) {
  const v = (currentSubject && currentSubject.forms && c && c.form) ? c.form : "";
  cardFrontForm.textContent = showFrontFirst ? v : "";
  cardForm.textContent = showFrontFirst ? "" : v;
}
// Följer det utländska ordet på samma sätt som böjningen: syns där ordet syns.
function paintCardTranslit(c, showFrontFirst) {
  const v = (subjectUsesTranslit() && c && c.tr) ? c.tr : "";
  cardFrontTr.textContent = showFrontFirst ? v : "";
  cardTr.textContent = showFrontFirst ? "" : v;
}
const dirSelect = $("dir-select");
const progressPill = $("progress-pill");
const feedbackEl = $("swipe-feedback");
const feedbackLabelEl = $("swipe-feedback-label");

let session = null; // { queue:[card], dirMode, current, shownDir }
let undoStack = [];  // shake-to-undo: snapshots av state före varje svar i sessionen

// Ångra-knappen i topprutan. Den finns inte alls förrän passets första svar är lagt –
// ingen nedtonad knapp att undra över på kort ett. Första gången den dyker upp glider
// den in uppifrån; sedan står den kvar resten av passet (stacken töms sällan).
const undoBtn = $("undo-btn");
let undoBtnShown = false;
function updateUndoBtn(){
  const show = activeScreen === "training" && !!session && undoStack.length > 0;
  if (show === undoBtnShown) return;   // rör inget om läget är oförändrat → ingen omstartad animation
  undoBtnShown = show;
  undoBtn.classList.toggle("hidden", !show);
  if (show) { undoBtn.classList.remove("slide-in"); void undoBtn.offsetWidth; undoBtn.classList.add("slide-in"); }
}
undoBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  track("angra/knapp");
  undoLastAnswer(true); // knapp → snabb inglidning utan paus
});
// Samma knapp på Klar-skärmen. Den går via undoFromCongrats (återupptar passet först).
const congratsUndoBtn = $("congrats-undo");
if (congratsUndoBtn) congratsUndoBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  track("angra/knapp-klar");
  undoFromCongrats();
});
// Kort som redan visats i den pågående "Fortsätt"-kedjan (rundan). Nollställs vid ny
// runda (när man startar från knappen, inte via Fortsätt) så att fel-svarade ord inte
// kommer tillbaka förrän man tryckt Klar och börjar om.
let runSeen = new Set();

// ---- Antal kort per pass ----
const SESSION_LIMIT_KEY = "flashcards-session-limit";
const sessionLimitSel = $("session-limit");
// "Alla" togs bort som val: med "Fortsätt med X till" på Klar-skärmen är ett obegränsat
// pass bara ett pass utan slut. Ett värde som inte finns bland alternativen – "0" ur
// localStorage eller ur en backup tagen före v401 – gör att <select> visar TOMT och
// passet blir obegränsat utan att det syns någonstans. Allt sådant landar därför på
// största kvarvarande steget. Går via samma funktion vid start och vid återställning.
function settSessionLimit(v, spara) {
  sessionLimitSel.value = String(v == null ? "" : v);
  if (!sessionLimitSel.value) { sessionLimitSel.value = "50"; spara = true; }
  if (spara) lsSet(SESSION_LIMIT_KEY, sessionLimitSel.value);
}
// Default på ny enhet: 5 kort/pass. Ett kort pass som går att avsluta slår ett långt
// man ger upp – vill man mer finns "Fortsätt med X till" på Klar-skärmen.
settSessionLimit(localStorage.getItem(SESSION_LIMIT_KEY) || "5", false);
sessionLimitSel.addEventListener("change", () => {
  lsSet(SESSION_LIMIT_KEY, sessionLimitSel.value);
});
function sessionLimit() {
  return parseInt(sessionLimitSel.value, 10) || 0; // 0 = obegränsat (inget val ger det längre)
}

// ---- Fokuspass: bara stjärnmärkta ord (förfallna) i "Dags att öva" ----
const ONLY_STARRED_KEY = "flippa-only-starred";
// Profiler med PAUS i stället för stjärna har ingen stjärna att fokusera på. Inställningen
// döljs för dem (se syncOptionPills) – men den måste också sluta GÄLLA: hade man
// fokuspasset påslaget innan bytet låg det annars kvar och filtrerade bort nästan allt,
// osynligt, utan någon reglage att hitta.
function onlyStarred() {
  if (pausordPa()) return false;
  return localStorage.getItem(ONLY_STARRED_KEY) === "1";
}
const onlyStarredToggle = $("only-starred-toggle");
onlyStarredToggle.checked = onlyStarred();
onlyStarredToggle.addEventListener("change", () => {
  lsSet(ONLY_STARRED_KEY, onlyStarredToggle.checked ? "1" : "0");
  syncOptionPills();
  if (activeScreen === "lessons") renderLessons(); // uppdatera due-knappens antal/etikett
});

// ---- Riktning (kommer ihåg senaste valet) ----
// Riktningen sparas PER ÄMNE: persiskan vill man kanske läsa åt ena hållet och
// italienskan åt det andra, och en global inställning kändes som att den nollställdes
// när man bytte ämne. Den gamla globala nyckeln får leva kvar som utgångsvärde för
// ämnen man inte ställt in – och som default för helt nya användare ("Från svenska").
const DIR_KEY = "flashcards-dir";
const dirKeyFor = (sid) => (sid ? `${DIR_KEY}-${sid}` : DIR_KEY);
function savedDir(sid) {
  return localStorage.getItem(dirKeyFor(sid)) || localStorage.getItem(DIR_KEY) || "b2f";
}
function applySavedDir() { dirSelect.value = savedDir(currentSubject && currentSubject.id); }
function saveDir() {
  lsSet(dirKeyFor(currentSubject && currentSubject.id), dirSelect.value);
  lsSet(DIR_KEY, dirSelect.value);   // senaste valet blir utgångsvärde för nya ämnen
}
dirSelect.value = savedDir(null);
dirSelect.addEventListener("change", saveDir);

// ---- Alternativ-pills: riktning + kort per pass (lektionsskärmen) ----
const dirPill = $("dir-pill"), limitPill = $("limit-pill");
const dirChooser = $("dir-chooser"), limitChooser = $("limit-chooser");
function closeChoosers() {
  dirChooser.classList.remove("open");
  limitChooser.classList.remove("open");
  $("opt-backdrop").classList.remove("show");
}
function toggleChooser(which) {
  const open = which === "dir" ? dirChooser : limitChooser;
  const other = which === "dir" ? limitChooser : dirChooser;
  other.classList.remove("open");
  const willOpen = !open.classList.contains("open");
  open.classList.toggle("open", willOpen);
  $("opt-backdrop").classList.toggle("show", willOpen);
}
function syncOptionPills() {
  const dirOpt = dirSelect.options[dirSelect.selectedIndex];
  $("dir-val").textContent = dirOpt ? dirOpt.text : "Från svenska";
  // "Översätt" säger mer än "Riktning" – men bara för språkämnen. Morsekod och
  // Learning science A översätts inte, och där får etiketten stå kvar.
  $("dir-lbl").textContent = subjectLang(currentSubject) ? "ÖVERSÄTT" : "RIKTNING";
  const pf = currentSubject ? prioFilterFor(currentSubject.id) : null;
  const dots = pf ? ' <span class="limit-dots">' + [1, 2, 3].map((l) => `<i class="p${l}${pf.includes(l) ? "" : " off"}"></i>`).join("") + "</span>" : "";
  $("limit-val").innerHTML = esc(sessionLimitSel.value) + (onlyStarred() ? " ⭐" : "") + dots;
  if (onlyStarredToggle.checked !== onlyStarred()) onlyStarredToggle.checked = onlyStarred();
  // Stjärnan är utbytt mot paus för vissa profiler – då hör fokuspasset inte hit.
  $("only-starred-row").classList.toggle("hidden", pausordPa());
  $("only-starred-note").classList.toggle("hidden", pausordPa());
  dirChooser.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.v === dirSelect.value));
  $("limit-segs").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.v === sessionLimitSel.value));
  const npd = String(newPerDay());
  $("newperday-segs").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.v === npd));
  const pfSet = pf || [1, 2, 3];
  $("prio-filter").querySelectorAll("button").forEach((b) => b.classList.toggle("on", pfSet.includes(Number(b.dataset.lvl))));
}
dirPill.onclick = () => toggleChooser("dir");
limitPill.onclick = () => toggleChooser("limit");
$("opt-backdrop").onclick = closeChoosers;
$("dir-segs").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  dirSelect.value = b.dataset.v;
  saveDir();
  syncOptionPills(); closeChoosers();
  // Behärskningen per lektion (procenten och stapeln) räknas i VALD riktning, så
  // listan måste ritas om – annars står siffrorna kvar från den förra riktningen.
  // Det var därför allt såg nollställt ut efter ett byte till Till svenska och
  // tillbaka: procenten var räknad för en riktning man inte tränat i, och frös där.
  // Priofiltret gjorde redan detta (rad ~2521); riktningen gjorde det aldrig.
  if (activeScreen === "lessons") renderLessons(true);
});
$("limit-segs").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  sessionLimitSel.value = b.dataset.v;
  sessionLimitSel.dispatchEvent(new Event("change")); // sparar SESSION_LIMIT_KEY
  syncOptionPills(); closeChoosers();
});
// Nya kort per dag – höjning slår igenom DIREKT (som prio-filtret): topUpTodaysNew
// fyller på dagens nyord upp till nya kvoten. Sänkning kan inte av-introducera redan
// visade ord → topUp gör inget då, så en sänkning gäller i praktiken från imorgon.
$("newperday-segs").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  lsSet(NEW_PER_DAY_KEY, b.dataset.v);
  if (currentSubject) topUpTodaysNew(currentSubject);
  track("newperday/" + b.dataset.v);
  syncOptionPills();
  if (activeScreen === "lessons") renderLessons(true); // uppdatera räknare, behåll väljaren öppen
});
// Priofilter – toggla nivå (minst en måste vara vald). Stäng inte väljaren.
$("prio-filter").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b || !currentSubject) return;
  const lvl = Number(b.dataset.lvl);
  const cur = prioFilterFor(currentSubject.id) || [1, 2, 3];
  const next = cur.includes(lvl) ? cur.filter((x) => x !== lvl) : cur.concat(lvl);
  if (!next.length) return; // minst en nivå
  setPrioFilter(currentSubject.id, next);
  topUpTodaysNew(currentSubject); // ibockning slår igenom direkt (nya ord upp till dagskvoten)
  track("priofilter/" + [1, 2, 3].filter((x) => next.includes(x)).join(""));
  syncOptionPills();
  if (activeScreen === "lessons") renderLessons(true); // uppdatera räknare + tom-not, behåll väljaren öppen
});
syncOptionPills();

function pickDir(dirMode) {
  if (dirMode === "f2b") return "f2b";
  if (dirMode === "b2f") return "b2f";
  return Math.random() < 0.5 ? "f2b" : "b2f";
}

// Fisher-Yates: blanda presentationsordningen i ett pass (efter att urvalet gjorts)
function shuffleInPlace(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function startLessonSession(lessonId, force = false, continuing = false, ignorePrio = false) {
  const lesson = currentSubject.lessons.find((l) => l.id === lessonId);
  if (!lesson) return;
  if (!lesson.cards.length) {
    toast("Inga ord att öva på än. Gå in i lektionen med pilknappen för att börja lägga till innehåll", 4000);
    return;
  }
  if (!continuing) runSeen = new Set(); // ny runda
  const dirMode = dirSelect.value;
  // Bara ord som är aktiva idag: nya + de man svarat fel/hopplöst på (due <= nu).
  // Kan/kan-bra-ord har skjutits framåt och dyker inte upp igen samma dag.
  const now = Date.now();
  const activeToday = (c) =>
    dirMode === "f2b" ? getEntry(c, "f2b").due <= now
    : dirMode === "b2f" ? getEntry(c, "b2f").due <= now
    : (getEntry(c, "f2b").due <= now || getEntry(c, "b2f").due <= now);
  // Priofiltret gäller även manuell träning (vill man t.ex. bara nivå 1). ignorePrio =
  // "Öva alla nivåer"-valet i tom-dialogen kör förbi filtret för just den sessionen.
  const allow = (c) => (ignorePrio || prioAllowed(c)) && !ordPausat(c); // pausen gäller även "Öva alla nivåer"
  const pool = (force ? [...lesson.cards] : lesson.cards.filter(activeToday)).filter((c) => !runSeen.has(c.id) && allow(c));
  if (!pool.length) {
    // Tom lektion → dialog i stället för toast: repetera inlärda / öva alla nivåer.
    // (Nya ord visas redan i vanlig lektionsträning, så "kör nya" är inte relevant här.)
    const filterActive = !!prioFilterFor(currentSubject.id);
    const canWiden = !ignorePrio && filterActive && lesson.cards.some((c) => !prioAllowed(c));
    const canRepeat = lesson.cards.some((c) => allow(c) && !runSeen.has(c.id)); // finns inlärda ord i scope
    const actions = [];
    if (canRepeat) actions.push({ label: "🔁 Repetera inlärda ord", value: "repeat" });
    if (canWiden) actions.push({ label: "Öva alla prio-nivåer", value: "widen" });
    if (!actions.length) { toast("Inget att öva i den här lektionen just nu", 3500); return; }
    const msg = canRepeat
      ? `Du har redan lärt in alla ord ${filterActive && !ignorePrio ? "(på valda prio-nivåer) " : ""}i "${lesson.name}" idag.`
      : `Inga ord på valda prio-nivåer i "${lesson.name}" – vidga för att öva.`;
    const choice = await actionSheet("Inget kvar att öva", actions, msg);
    if (choice === "repeat") { track("lektion-tom/repetera"); startLessonSession(lessonId, true, false, ignorePrio); } // kör igenom (inlärda), svagast först
    else if (choice === "widen") { track("lektion-tom/vidga"); startLessonSession(lessonId, false, false, true); }   // förbi prio-filtret
    return;
  }
  // Urval: svagast först (lägsta låda). I boxen där kort/pass-taket nås görs
  // urvalet prio-viktat (15/4/1) i stället för ren slump – så "10 ord" i en stor
  // olärd lektion blir mest kärnord, precis som i Dags att öva. Presentations-
  // ordningen blandas efteråt som förut.
  const minBox = (c) => Math.min(getEntry(c, "f2b").box || 0, getEntry(c, "b2f").box || 0);
  const lim = sessionLimit();
  let picked;
  if (lim && pool.length > lim) {
    const byBox = new Map();
    pool.forEach((c) => { const b = minBox(c); if (!byBox.has(b)) byBox.set(b, []); byBox.get(b).push(c); });
    picked = [];
    [...byBox.keys()].sort((a, b) => a - b).forEach((b) => {
      const room = lim - picked.length;
      if (room <= 0) return;
      const cards = byBox.get(b);
      picked.push(...(cards.length <= room ? cards : pickWeightedByPrio(cards, room)));
    });
  } else {
    picked = [...pool];
  }
  const queue = shuffleInPlace(picked);
  queue.forEach((c) => runSeen.add(c.id)); // markera som sedda i rundan
  const note = lim && pool.length > queue.length
    ? `Pass klart! 🎉 ${queue.length} av ${pool.length} ord – resten kommer nästa pass.`
    : "";
  if (!continuing) { track("pass-lektion"); track("pass-sprak/" + trackLang()); }
  beginSession({ queue, dirMode, label: lesson.name, note, kind: "lesson", lessonId, forced: force, continueLimit: (lim && pool.length > queue.length) ? lim : 0 });
}

function startDueSession(continuing = false) {
  if (!continuing) runSeen = new Set(); // ny runda
  const now = Date.now();
  const dirMode = dirSelect.value;
  const due = [];
  const inDue = new Set();
  activeLessons(currentSubject).forEach((l) => // hoppa över pausade lektioner
    l.cards.forEach((c) => {
      if (isDueNow(c, dirMode, now) && !runSeen.has(c.id) && kortAktivt(c)) {
        due.push(c); inDue.add(c.id);
      }
    })
  );
  // Lägg till dagens nya ord (låda 0, disjunkt från isDue-mängden).
  todaysNewCards(currentSubject).forEach((c) => {
    if (!inDue.has(c.id) && !runSeen.has(c.id)) { due.push(c); inDue.add(c.id); }
  });
  // Fokuspass: behåll bara stjärnmärkta ord (nya ord begränsas ändå av nyord-kvoten ovan)
  if (onlyStarred()) {
    for (let i = due.length - 1; i >= 0; i--) if (!isFav(due[i])) due.splice(i, 1);
  }
  if (!due.length) return;
  due.sort((a, b) => Math.min(getEntry(a, "f2b").due, getEntry(a, "b2f").due) -
    Math.min(getEntry(b, "f2b").due, getEntry(b, "b2f").due));
  const lim = sessionLimit();
  // Urval vid stor backlogg: prio-viktat mellan banden (15/4/1) så kärnord
  // repeteras först när allt inte hinns med – men mest-förfallet-först INOM
  // varje band (sorteringen ovan behålls av keepOrder). Nisch-bandets andel
  // gör att inga ord svälts helt. Presentationsordningen blandas som förut.
  const queue = shuffleInPlace(lim && due.length > lim ? pickWeightedByPrio(due, lim, true) : [...due]);
  queue.forEach((c) => runSeen.add(c.id)); // markera som sedda i rundan
  const note = lim && due.length > queue.length
    ? `Pass klart! 🎉 ${queue.length} av ${due.length} förfallna ord – resten kvar.`
    : "";
  if (!continuing) { track("pass-dags"); track("pass-sprak/" + trackLang()); }
  beginSession({ queue, dirMode, label: "Dags att öva", note, kind: "due", continueLimit: (lim && due.length > queue.length) ? lim : 0 });
}

// Ta bort fokus från textfält (och stäng tangentbordet) – så iOS inte har någon
// pågående "skrivning" att ångra, vilket annars triggar systemets "Skaka för att
// ångra"-ruta samtidigt som vår egen skak-ångra.
function blurActiveInput() {
  const el = document.activeElement;
  if (el && typeof el.blur === "function" && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) el.blur();
}

// =========================================================================
//  Träningsstatistik (localStorage) – grund för streak/kalender/volym senare
// =========================================================================
const STATS_KEY = "flippa-stats-v1";
const STATS_PERIOD_KEY = "flippa-stats-period"; // ihågkommet periodval i statistikvyn
// Prio-filter för Leitner-fördelningen i statistikvyn (fristående från KORT/PASS-filtret).
// Frånvarande / alla tre = alla nivåer. Minst en måste vara vald.
const STATS_PRIO_KEY = "flippa-stats-prio";
function statsPrioLevels() {
  try {
    const a = JSON.parse(localStorage.getItem(STATS_PRIO_KEY) || "null");
    const f = Array.isArray(a) ? a.filter((x) => x === 1 || x === 2 || x === 3) : [];
    return f.length && f.length < 3 ? f : [1, 2, 3];
  } catch { return [1, 2, 3]; }
}
function setStatsPrio(levels) {
  const s = [...new Set(levels)].sort();
  if (s.length >= 3 || !s.length) localStorage.removeItem(STATS_PRIO_KEY); else lsSet(STATS_PRIO_KEY, JSON.stringify(s));
}
function getStats() {
  try { const a = JSON.parse(localStorage.getItem(STATS_KEY) || "[]"); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
// Idempotent upsert per pass (nyckel = startedAt) – kan kallas flera ggr (slut,
// utbackning, app göms) och uppdaterar samma post med senaste värden.
function commitSessionStats() {
  const s = session;
  if (!s || !s.startedAt) return;
  const reviews = s.reviewCount || 0;
  if (reviews < 1) return; // inget övat → logga inte
  const now = Date.now();
  const rec = {
    ts: s.startedAt,
    d: new Date(s.startedAt).toLocaleDateString("sv-SE"), // YYYY-MM-DD (lokal) för kalender/streak
    ms: Math.max(0, now - s.startedAt),
    reviews,                                  // antal svar (svep) i passet
    cards: s.cardSet ? s.cardSet.size : 0,    // unika kort som mötts
    kind: s.kind || null,                     // "lesson" | "due"
    subject: s.statsSubject || null,
    user: s.statsUser || null,
    dir: s.dirMode || null,
    klar: !!s.klar,                           // hela passet, inte avbrutet
  };
  const arr = getStats();
  const i = arr.findIndex((r) => r.ts === s.startedAt);
  if (i >= 0) arr[i] = rec; else arr.push(rec);
  if (arr.length > 5000) arr.splice(0, arr.length - 5000); // backstopp mot obegränsad tillväxt
  lsSet(STATS_KEY, JSON.stringify(arr));
  skickaTradgard();
}

// ---- Trädgården (Toms andra app) ----
// Lämnar VILKA dagar det flippats: 1 = något svar, 2 = minst ett pass klart, och vilka språk det
// var (koder, till flaggorna där). Inga ord eller tider. Kräver en nyckel som klistras in i Inställningar, och raden
// finns bara i Toms profil. Andra profilers pass på samma enhet räknas aldrig.
const TRADGARD_KEY = "flippa-tradgard";
const TRADGARD_URL = "https://tradgarden-halsa.tomairaksinen.workers.dev/flippa";
function tradgardDagar(stats, user) {
  const ut = {};
  stats.forEach((r) => {
    if (!r || r.user !== user || !r.d || !(r.reviews > 0)) return;
    ut[r.d] = Math.max(ut[r.d] || 0, r.klar ? 2 : 1);
  });
  return ut;
}
// Passposten bär ämnets namn. Språk som inte går att slå upp eller gissa utelämnas.
function tradgardSprak(stats, user, amnen) {
  const ut = {};
  stats.forEach((r) => {
    if (!r || r.user !== user || !r.d || !(r.reviews > 0) || !r.subject) return;
    const namn = String(r.subject).trim().toLowerCase();
    const kod = subjectLang(amnen.find((s) => String(s.name || "").trim().toLowerCase() === namn) || { name: r.subject });
    if (kod && !(ut[r.d] || (ut[r.d] = [])).includes(kod)) ut[r.d].push(kod);
  });
  return ut;
}
// Skickar bara det mottagaren inte redan bekräftat. Utan nät ligger det kvar i
// statistiken och följer med nästa gång. Returnerar antal dagar, eller null vid fel.
async function skickaTradgard() {
  const k = loadLS(TRADGARD_KEY);
  if (!k.nyckel) return null;
  const alla = tradgardDagar(getStats(), k.user), nya = {};
  for (const d in alla) if (alla[d] > ((k.skickat || {})[d] || 0)) nya[d] = alla[d];
  const antal = Object.keys(nya).length;
  // Bara den egna profilens ämnen säger något om språket
  const allaSprak = tradgardSprak(getStats(), k.user, currentUser === k.user ? content : []), sprak = {};
  for (const d in allaSprak) if (allaSprak[d].some((s) => !((k.sprak || {})[d] || []).includes(s))) sprak[d] = allaSprak[d];
  if (!antal && !Object.keys(sprak).length && k.skickat) return 0;
  try {
    const r = await fetch(TRADGARD_URL, { method: "POST", keepalive: true,
      headers: { Authorization: "Bearer " + k.nyckel }, body: JSON.stringify({ dagar: nya, sprak }) });
    const nu = loadLS(TRADGARD_KEY);
    if (nu.nyckel !== k.nyckel) return null; // bytt eller bortkopplad under tiden
    if (!r.ok) { if (r.status === 403) lsSet(TRADGARD_KEY, JSON.stringify({ ...nu, fel: true })); return null; }
    const skickat = {};
    for (const d in alla) skickat[d] = Math.max((nu.skickat || {})[d] || 0, nya[d] || 0);
    lsSet(TRADGARD_KEY, JSON.stringify({ nyckel: k.nyckel, user: k.user, skickat, sprak: { ...nu.sprak, ...sprak } }));
    return antal;
  } catch (_) { return null; }
}
window.addEventListener("online", () => skickaTradgard());
setTimeout(skickaTradgard, 4000); // det som inte kom iväg förra gången

function openTradgard() {
  const k = loadLS(TRADGARD_KEY);
  const m = openModal(`
    <h3>Trädgården</h3>
    <p class="modal-hint">Dagar du flippar växer i Trädgården, och ett helt pass ger lite mer. Skapa nyckeln där: Inställningar → Fler val → Koppla Flippa.</p>
    <input id="tg-nyckel" type="text" placeholder="Klistra in nyckeln" autocomplete="off" autocapitalize="none" spellcheck="false">
    <div class="modal-actions">
      <button class="btn-secondary" id="tg-av">${k.nyckel ? "Koppla bort" : "Avbryt"}</button>
      <button class="btn-primary" id="tg-spara">Koppla</button>
    </div>`);
  m.querySelector("#tg-av").onclick = () => { if (k.nyckel) localStorage.removeItem(TRADGARD_KEY); closeModal(); renderSettingsScreen(); };
  m.querySelector("#tg-spara").onclick = async () => {
    const nyckel = m.querySelector("#tg-nyckel").value.trim();
    if (!nyckel) return;
    lsSet(TRADGARD_KEY, JSON.stringify({ nyckel, user: currentUser }));
    closeModal();
    const n = await skickaTradgard();
    const fel = loadLS(TRADGARD_KEY).fel;
    if (n == null) toast(fel ? "Nyckeln stämmer inte" : "Kopplad, men ingen kontakt just nu. Dagarna skickas senare.", 3500, fel ? "error" : undefined);
    else toast(n ? `Kopplad. ${n} ${n === 1 ? "dag" : "dagar"} skickades` : "Kopplad", 3000);
    if (activeScreen === "settings") renderSettingsScreen();
  };
}
function tradgardRad() {
  if (currentUser !== "tom") return "";
  const k = loadLS(TRADGARD_KEY);
  return `
      <button class="set-row" id="set-tradgard" type="button">
        <span class="set-body"><span class="set-t">Trädgården</span><span class="set-d">${k.fel ? "Nyckeln stämmer inte" : k.nyckel ? "Kopplad" : "Inte kopplad"}</span></span>
        <span class="set-chev">›</span></button>`;
}
// Logga även om appen göms/stängs mitt i ett pass
window.addEventListener("pagehide", commitSessionStats);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") commitSessionStats(); });

// Statistik-fliken (streak + heatmap + Leitner). Scope = ett ämne eller "Alla ämnen".
const STATS_BARS_ICON = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="20" x2="6" y2="12"/><line x1="12" y1="20" x2="12" y2="5"/><line x1="18" y1="20" x2="18" y2="9"/></svg>`;

function renderStats() {
  const host = $("stats-screen");
  const mine = content.filter((s) => s.owner === currentUser);
  // Validera/sätt scope: default aktivt ämne, fall tillbaka på Alla ämnen
  if (statsScope == null) statsScope = currentSubject ? currentSubject.id : "all";
  if (statsScope !== "all" && !mine.some((s) => s.id === statsScope)) statsScope = "all";
  const scopeSubject = statsScope === "all" ? null : mine.find((s) => s.id === statsScope);
  const subjName = scopeSubject ? scopeSubject.name : null;

  // Skal: rubrik + ämnesväljare + kropp (alltid synliga, även utan data).
  // Ämnesväljaren är en popover med mörk/blurrad bakgrund – samma som lektionsskärmen.
  host.innerHTML = `
    <div class="cs-backdrop" id="st-cs-backdrop"></div>
    <header class="stats-header">${STATS_BARS_ICON}<h1>Statistik</h1></header>
    <div id="st-aret"></div>
    <div class="stats-scope cs-overlay" id="st-scope"></div>
    <div id="st-body"></div>`;
  aretBanner($("st-aret"));

  const backdrop = $("st-cs-backdrop");
  const items = [{ value: "all", label: "Alla ämnen" }].concat(
    mine.map((s) => { const f = subjectFlag(s); return { value: s.id, label: (f ? f + " " : "") + s.name }; }));
  const sel = buildSelect(items, statsScope, (v) => { statsScope = v; renderStats(); },
    { onToggle: (open) => backdrop.classList.toggle("show", open) });
  $("st-scope").appendChild(sel.el);
  // Tryck på bakgrunden stänger väljaren
  backdrop.onclick = () => { host.querySelectorAll(".cs-list").forEach((o) => o.classList.remove("open")); backdrop.classList.remove("show"); };

  const body = $("st-body");
  const recs = getStats().filter((r) => r && (!currentUser || r.user === currentUser) && (statsScope === "all" || r.subject === subjName));
  const ymd = (d) => d.toLocaleDateString("sv-SE");
  const addD = (base, n) => { const d = new Date(base); d.setDate(d.getDate() + n); return d; };
  const byDate = {};
  recs.forEach((r) => { if (!r.d) return; (byDate[r.d] || (byDate[r.d] = { cards: 0 })).cards += (r.cards || 0); });
  const today = new Date(); today.setHours(12, 0, 0, 0);

  if (!Object.keys(byDate).length) {
    body.innerHTML = `<p class="empty" style="padding:24px 0">Ingen statistik än – kör ett pass så börjar det fyllas på! 🚀</p>`;
    return;
  }

  // nuvarande streak (tillåt att dagens inte är klar än → börja på gårdagen) – periodoberoende
  let cur = 0; { let d = new Date(today); if (!byDate[ymd(d)]) d = addD(d, -1); while (byDate[ymd(d)]) { cur++; d = addD(d, -1); } }
  // längsta streak (sök 1 år bakåt) – periodoberoende
  let longest = 0, run = 0; { let d = addD(today, -365); for (let i = 0; i <= 365; i++) { if (byDate[ymd(d)]) { run++; if (run > longest) longest = run; } else run = 0; d = addD(d, 1); } }

  // heatmap: 18 veckor, måndag överst, senaste veckan längst till höger (alltid hela historiken)
  const end = addD(today, 6 - ((today.getDay() + 6) % 7)); // söndag i innevarande vecka
  // Dynamisk färgskala: kvartiler av de aktiva dagarna i de 18 visade veckorna, så
  // skalan anpassar sig efter hur mycket man faktiskt pluggar (i st. för fasta nivåer).
  const winVals = [];
  for (let w = 17; w >= 0; w--) for (let dow = 0; dow < 7; dow++) {
    const d = addD(end, -(w * 7) - (6 - dow));
    if (d > today) continue;
    const c = byDate[ymd(d)] ? byDate[ymd(d)].cards : 0;
    if (c > 0) winVals.push(c);
  }
  winVals.sort((a, b) => a - b);
  const qtl = (p) => winVals[Math.min(winVals.length - 1, Math.floor(p * winVals.length))];
  const q1 = qtl(0.25), q2 = qtl(0.5), q3 = qtl(0.75);
  const flat = new Set(winVals).size <= 1; // ingen spridning → enhetlig mellanton
  const heatLevel = (c) => c <= 0 ? "" : flat ? " l3" : c >= q3 ? " l4" : c >= q2 ? " l3" : c >= q1 ? " l2" : " l1";
  let heat = "";
  for (let w = 17; w >= 0; w--) {
    let col = "";
    for (let dow = 0; dow < 7; dow++) {
      const d = addD(end, -(w * 7) - (6 - dow));
      const c = byDate[ymd(d)] ? byDate[ymd(d)].cards : 0;
      let cls = "st-d";
      if (d > today) cls += " fut";
      else if (c) cls += heatLevel(c);
      if (ymd(d) === ymd(today)) cls += " today";
      col += `<div class="${cls}"></div>`;
    }
    heat += `<div class="st-wk">${col}</div>`;
  }

  // Leitner-fördelning: antal kort per låda (i vald riktning; mixed = svagaste lådan)
  const dirMode = dirSelect.value;
  const boxOf = (c) => {
    const fb = (srs[srsKey(c, "f2b")] || {}).box || 0;
    const bb = (srs[srsKey(c, "b2f")] || {}).box || 0;
    return dirMode === "f2b" ? fb : dirMode === "b2f" ? bb : Math.min(fb, bb);
  };
  const ltCounts = [0, 0, 0, 0, 0, 0, 0, 0];
  const ltSubjects = statsScope === "all" ? mine : (scopeSubject ? [scopeSubject] : []);
  const stPrioSel = statsPrioLevels(); // vilka prio-nivåer som räknas i Leitner-fördelningen
  const stPrioOn = (c) => stPrioSel.includes(cardPrio(c));
  // ltAlla = samma kort utan prio-filtret. Står "424 kort" ensamt bredvid "742 UNIKA"
  // ser talen jämförbara ut, fast Leitner då kan vara filtrerad till en prio-nivå och
  // UNIKA räknar alla nivåer (och dessutom per riktning). Filtret ska synas i siffran.
  let ltAlla = 0;
  ltSubjects.forEach((s) => s.lessons.forEach((l) => l.cards.forEach((c) => {
    ltAlla++;
    if (stPrioOn(c)) ltCounts[boxOf(c)]++;
  })));

  // "Nya ord": idag/7/30 bygger på stämplade förstagångsdatum (funkar bara framåt).
  // "Totalt" räknar istället alla kort som lämnat låda 0 (= studerade minst en gång) –
  // det går att läsa direkt ur SRS oavsett historik, så totalsiffran blir korrekt nu.
  const fsMap = loadFirstStudied();
  const seenK = new Set();
  const firstDates = [];
  let studiedEver = 0;
  ltSubjects.forEach((s) => s.lessons.forEach((l) => l.cards.forEach((c) => {
    const k = cardKeyOf(c); if (seenK.has(k)) return; seenK.add(k);
    if (!isNewCard(c)) studiedEver++;
    const d = fsMap[k]; if (d) firstDates.push(d);
  })));
  const ltMax = Math.max(1, ...ltCounts);
  const ltTotal = ltCounts.reduce((a, b) => a + b, 0);
  const LT_LABELS = ["Ny", "1d", "2d", "4d", "8d", "16d", "32d", "64d"];
  const leitner = ltCounts.map((n, i) =>
    `<div class="lt-col"><div class="lt-num">${n || ""}</div><div class="lt-bar b${i}" style="height:${n ? Math.max(6, Math.round(n / ltMax * 100)) : 0}%"></div><div class="lt-lbl">${LT_LABELS[i]}</div></div>`
  ).join("");

  // Prestationer (livstid) – följer vald scope, precis som heatmap & Leitner
  const ach = getAchievements(ltSubjects);
  const lv = levels();
  const achTiles = [
    { ico: "💪", n: ach.days[0], thr: `${lv.days[0]}+`, unit: "dagar", unit1: "dag" },
    { ico: "⚡️", n: ach.days[1], thr: `${lv.days[1]}+`, unit: "dagar", unit1: "dag" },
    { ico: "🥇", n: ach.days[2], thr: `${lv.days[2]}+`, unit: "dagar", unit1: "dag" },
    { ico: "🏆", n: ach.weeks, thr: `${lv.week}+`, unit: "veckor", unit1: "vecka", gold: true },
  ].map((t) =>
    `<div class="st-ach ${t.n ? (t.gold ? "gold" : "on") : "zero"}"><div class="ach-ico">${t.ico}</div><div class="ach-num">${t.n}</div><div class="ach-thr">${t.thr}</div><div class="ach-unit">${t.n === 1 ? t.unit1 : t.unit}</div></div>`
  ).join("");

  // Periodvalet kommer ihåg sig tills man byter
  const PERIODS = [{ v: "1", label: "Idag" }, { v: "7", label: "7 dagar" }, { v: "30", label: "30 dagar" }, { v: "all", label: "Totalt" }];
  let period = localStorage.getItem(STATS_PERIOD_KEY) || "30";
  if (!PERIODS.some((p) => p.v === period)) period = "30";

  function periodKpis(p) {
    const cutoff = p === "all" ? "" : ymd(addD(today, -(parseInt(p, 10) - 1))); // YYYY-MM-DD; sträng-jämförelse funkar
    const pRecs = recs.filter((r) => r.d && (p === "all" || r.d >= cutoff));
    const pass = pRecs.length;
    const kort = pRecs.reduce((a, r) => a + (r.cards || 0), 0);
    // Totalt har inget unika-tal: dagsmängderna sparas bara UNIT_SET_DAYS dagar.
    const unika = p === "all" ? null : uniqueUnitsDistinct(ltSubjects, cutoff);
    const min = Math.round(pRecs.reduce((a, r) => a + (r.ms || 0), 0) / 60000);
    // Totalt = alla kort ute ur låda 0 (livstid); fönster = stämplade datum inom perioden
    const nya = p === "all" ? studiedEver : firstDates.filter((d) => d >= cutoff).length;
    return { pass, kort, unika, min, nya };
  }

  body.innerHTML = `
    <div class="st-hero"><div class="st-big ${byDate[ymd(today)] ? "" : "pending"}">${cur}<span class="st-u"> dagar</span></div><div class="st-cap">🔥 nuvarande streak · längsta ${longest}</div></div>
    <div class="opt-segs st-period" id="st-period"><span class="st-period-thumb" id="st-period-thumb"></span>${PERIODS.map((p) => `<button type="button" data-v="${p.v}">${p.label}</button>`).join("")}</div>
    <div class="st-grid" id="st-grid"></div>
    <div class="st-sec">SENASTE 18 VECKORNA</div>
    <div class="st-heatwrap"><div class="st-heat">${heat}</div></div>
    <div class="st-legend"><span>mindre</span><span class="st-d"></span><span class="st-d l1"></span><span class="st-d l2"></span><span class="st-d l3"></span><span class="st-d l4"></span><span>mer</span></div>
    <div class="st-sec st-leitner-head">
      <span>LEITNER · ${ltTotal < ltAlla ? `${ltTotal} av ${ltAlla}` : ltTotal} kort</span>
      <div class="st-prio-wrap">
        <button type="button" class="st-prio-pill" id="st-prio-pill" aria-haspopup="true">PRIO<span class="limit-dots">${[1, 2, 3].map((l) => `<i class="p${l}${stPrioSel.includes(l) ? "" : " off"}"></i>`).join("")}</span></button>
        <div class="st-prio-pop${statsPrioPopOpen ? "" : " hidden"}" id="st-prio-pop">${[1, 2, 3].map((l) => `<button type="button" data-lvl="${l}" class="${stPrioSel.includes(l) ? "on" : ""}"><span class="prio-dot p${l}"></span>Prio ${l}</button>`).join("")}</div>
      </div>
    </div>
    <div class="st-leitner">${leitner}</div>
    <div class="st-sec">PRESTATIONER</div>
    <div class="st-achv">${achTiles}</div>
    <div class="st-achv-edit"><button type="button" class="link-action" id="achv-edit">Ändra nivåer</button></div>`;

  body.querySelector("#achv-edit").onclick = openLevelsModal;

  // Diskret PRIO-väljare på Leitner-raden: pill (med prickar) → liten dropdown med toggles.
  const stPill = body.querySelector("#st-prio-pill");
  const stPop = body.querySelector("#st-prio-pop");
  if (stPill && stPop) {
    stPill.onclick = () => { statsPrioPopOpen = !statsPrioPopOpen; stPop.classList.toggle("hidden", !statsPrioPopOpen); };
    stPop.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      const lvl = Number(b.dataset.lvl);
      const cur = statsPrioLevels();
      const next = cur.includes(lvl) ? cur.filter((x) => x !== lvl) : cur.concat(lvl);
      if (!next.length) return; // minst en nivå
      setStatsPrio(next);
      track("stats-prio/" + next.slice().sort().join(""));
      statsPrioPopOpen = true; // håll dropdownen öppen medan man togglar
      renderStats();
    });
  }
  // Stäng dropdownen vid klick utanför (bind dokument-lyssnaren en gång).
  if (!statsPrioOutsideBound) {
    statsPrioOutsideBound = true;
    document.addEventListener("pointerdown", (e) => {
      if (!statsPrioPopOpen) return;
      if (e.target.closest("#st-prio-pill") || e.target.closest("#st-prio-pop")) return;
      statsPrioPopOpen = false;
      const p = document.getElementById("st-prio-pop"); if (p) p.classList.add("hidden");
    });
  }

  const segs = body.querySelector("#st-period");
  const grid = body.querySelector("#st-grid");
  const thumb = body.querySelector("#st-period-thumb");
  let thumbInit = false;
  // Flytta highlighten till valt segment. Endast transform glider; bredden sätts
  // direkt (ej transition) så den aldrig animeras → ingen avlång/krympande effekt.
  const moveThumb = () => {
    const on = segs.querySelector("button.on");
    if (!on) return;
    const tr = segs.getBoundingClientRect();
    const r = on.getBoundingClientRect();
    const bl = parseFloat(getComputedStyle(segs).borderLeftWidth) || 0;
    if (!thumbInit) thumb.style.transition = "none"; // ingen glidning vid första render
    thumb.style.width = r.width + "px";              // direkt, ingen width-transition
    thumb.style.transform = `translateX(${r.left - tr.left - bl}px)`;
    if (!thumbInit) { void thumb.offsetWidth; thumb.style.transition = ""; thumbInit = true; }
  };
  const renderKpis = () => {
    segs.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.v === period));
    moveThumb();
    const k = periodKpis(period);
    // Läget kommer ihåg sig, men Totalt visar alltid KORT (det finns inget unika-tal där).
    const unika = localStorage.getItem(KORT_MODE_KEY) === "unika" && k.unika !== null;
    grid.innerHTML = `
      <div class="st-b"><div class="st-v">${k.pass}</div><div class="st-l">PASS</div></div>
      <div class="st-b st-b-tap" id="kpi-kort"><div class="st-v">${unika ? k.unika : k.kort}</div><div class="st-l">${unika ? "UNIKA" : "KORT"}</div></div>
      <div class="st-b"><div class="st-v">${k.min}</div><div class="st-l">MINUTER</div></div>
      <div class="st-b"><div class="st-v">${k.nya}</div><div class="st-l">NYA</div></div>`;
  };
  segs.addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    period = b.dataset.v; lsSet(STATS_PERIOD_KEY, period); renderKpis();
  });
  // Tryck på KORT-rutan → växla mellan svep/repetitioner och unika kort (kommer ihåg läget)
  grid.addEventListener("click", (e) => {
    if (!e.target.closest("#kpi-kort")) return;
    if (period === "all") { // inget att växla till – säg varför i stället för att ignorera trycket
      toast("Unika kort går inte att visa för Totalt – de sparas bara för de senaste 30 dagarna.", 3800);
      track("statistik/unika-totalt");
      return;
    }
    const cur = localStorage.getItem(KORT_MODE_KEY) === "unika" ? "unika" : "kort";
    lsSet(KORT_MODE_KEY, cur === "unika" ? "kort" : "unika");
    renderKpis();
  });
  renderKpis();
}

// ==== ÅRET MED FLIPPA (start) ================================================
// Årssammanfattningen: en handfull skärmar man trycker sig igenom, öppen 1 dec–31 jan.
// Visas i helskärm EN gång per profil och år vid start, och går sedan att öppna igen
// från en rad överst i Statistik.
//
// Allt räknas ur det som redan finns på enheten (passloggen, SRS-lådorna och
// förstagångsdatumen) – inget nytt loggas för berättelsens skull. Siffrorna följer
// Statistik: "kort" är samma mått som KORT där. Enda avvikelsen är tiden, som kapas
// per pass (se ARET_PASS_TAK_MS).
//
// Grinden: null = alla profiler (släppt 2026-12-07). En lista med profil-id
// begränsar till just dem, om något behöver provas på ett konto först.
const ARET_PROFILER = null;
function aretPa() { return !ARET_PROFILER || ARET_PROFILER.includes(currentUser); }
const ARET_MIN_DAGAR = 10;               // färre övade dagar än så → ingen berättelse, bara en rad i Statistik
const ARET_SITTER_LADA = 5;              // låda 5 = ordet har klarat ett uppehåll på minst 8 dagar
const ARET_PASS_TAK_MS = 30 * 60 * 1000; // ett pass som lämnats öppet ska inte bli timmar
const ARET_SETT_KEY = "flippa-aret-sett-v1"; // profil → år som redan visats vid start
const ARET_MANADER = ["januari", "februari", "mars", "april", "maj", "juni", "juli", "augusti", "september", "oktober", "november", "december"];
const ARET_MAN_KORT = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];
const ARET_VECKODAGAR = ["Söndagar", "Måndagar", "Tisdagar", "Onsdagar", "Torsdagar", "Fredagar", "Lördagar"];
const ARET_ORDTAL = ["Noll", "Ett", "Två", "Tre", "Fyra", "Fem", "Sex", "Sju", "Åtta", "Nio", "Tio", "Elva", "Tolv"];

// Vilket år berättelsen gäller just nu: december → innevarande, januari → förra.
// Resten av året finns ingen berättelse (null).
function aretsAr(idag) {
  const d = idag || new Date();
  if (d.getMonth() === 11) return d.getFullYear();
  if (d.getMonth() === 0) return d.getFullYear() - 1;
  return null;
}

// Hur raden överst i Statistik ser ut. REN funktion (testas): gul och iögonfallande
// bara året ut, i januari en stillsam rad – berättelsen finns kvar men tar ingen plats.
function aretBannerSort(idag) {
  const m = (idag || new Date()).getMonth();
  return m === 11 ? "gul" : m === 0 ? "stilla" : null;
}

// Hela årets siffror. REN funktion (testas i test/50-aret.test.mjs): recs är
// passloggen redan filtrerad till profilen, amnen profilens ämnen.
function aretsData(recs, amnen, srsMap, fsMap, ar) {
  const pre = ar + "-";
  const alla = (recs || []).filter((r) => r && typeof r.d === "string" && r.d.length === 10);
  const lokal = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d, 12); };
  const ymd = (dt) => dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0") + "-" + String(dt.getDate()).padStart(2, "0");
  const storst = (arr) => { let i = -1; arr.forEach((v, j) => { if (v > 0 && (i < 0 || v > arr[i])) i = j; }); return i < 0 ? null : i; };

  // Språkgrupper. Passposten bär ämnets NAMN, inte dess id: slå upp ämnet på namnet
  // och gruppera på språkkoden, så att två ämnen i samma språk blir ETT språk. Ämnen
  // utan språk blir en egen grupp. Ett namn som varken finns kvar eller går att gissa
  // (omdöpt eller raderat ämne) hoppas över här men räknas i totalerna.
  const perNamn = new Map();
  amnen = (amnen || []).filter(Boolean);
  amnen.forEach((s) => perNamn.set(String(s.name || "").trim().toLowerCase(), s));
  const grupper = new Map();
  const gruppFor = (namn, amne) => {
    const rent = String(namn || "").trim();
    if (!rent) return null;
    const s = amne || perNamn.get(rent.toLowerCase());
    const kod = String(subjectLang(s || { name: rent }) || "").split("-")[0].toLowerCase();
    if (!kod && !s) return null;
    const id = kod || "amne:" + rent.toLowerCase();
    if (!grupper.has(id)) grupper.set(id, { id, namn: kod ? langLabel(kod) : rent, sprak: !!kod, kort: 0, nya: 0, forst: null });
    return grupper.get(id);
  };

  const perDag = {}, timmar = new Array(24).fill(0), vdagar = new Array(7).fill(0), man = new Array(12).fill(0);
  let pass = 0, kort = 0, svar = 0, ms = 0, forstaNagonsin = null;
  alla.forEach((r) => {
    const g = gruppFor(r.subject);
    if (g && (!g.forst || r.d < g.forst)) g.forst = r.d;       // första passet NÅGONSIN, inte bara i år
    if (!forstaNagonsin || r.d < forstaNagonsin) forstaNagonsin = r.d;
    if (!r.d.startsWith(pre)) return;
    const k = Number(r.cards) || 0;   // Number(): en trasig post får inte göra summan till text
    pass++; kort += k; svar += Number(r.reviews) || 0;
    ms += Math.min(Math.max(Number(r.ms) || 0, 0), ARET_PASS_TAK_MS);
    perDag[r.d] = (perDag[r.d] || 0) + k;
    const tim = r.ts ? new Date(r.ts).getHours() : NaN;
    if (tim >= 0) timmar[tim]++;
    const dt = lokal(r.d);
    vdagar[dt.getDay()] += k;
    man[dt.getMonth()] += k;
    if (g) g.kort += k;
  });
  const datum = Object.keys(perDag).sort();

  const toppDagar = datum.map((d) => ({ d, kort: perDag[d] }))
    .sort((a, b) => b.kort - a.kort || (a.d < b.d ? -1 : 1)).slice(0, 3);

  // Längsta sviten: flest dagar i rad. Lika långa → den första.
  let svit = { n: 0, fran: null, till: null }, lop = 0, start = null;
  datum.forEach((d, i) => {
    const igar = i ? lokal(datum[i - 1]) : null;
    if (igar) igar.setDate(igar.getDate() + 1);
    if (igar && ymd(igar) === d) lop++; else { lop = 1; start = d; }
    if (lop > svit.n) svit = { n: lop, fran: start, till: d };
  });

  // Nya ord: kort vars förstagångsdatum ligger i året. Varje ord räknas en gång, även
  // om det står i två ämnen. Hur långt det hunnit = den BÄSTA av de två riktningarna.
  const sedda = new Set();
  const steg = { sitter: 0, pavag: 0, farska: 0 };
  let nya = 0;
  amnen.forEach((s) => {
    const g = gruppFor(s.name, s);
    (s.lessons || []).forEach((l) => ((l && l.cards) || []).forEach((c) => {
      if (!c) return;
      const k = cardKeyOf(c);
      if (sedda.has(k)) return;
      sedda.add(k);
      if (!String(fsMap[k] || "").startsWith(pre)) return;
      nya++;
      if (g) g.nya++;
      const lada = Math.max((srsMap[srsKey(c, "f2b")] || {}).box || 0, (srsMap[srsKey(c, "b2f")] || {}).box || 0);
      if (lada >= ARET_SITTER_LADA) steg.sitter++; else if (lada >= 2) steg.pavag++; else steg.farska++;
    }));
  });

  const medKort = [...grupper.values()].filter((g) => g.kort > 0)
    .sort((a, b) => b.kort - a.kort || (a.namn < b.namn ? -1 : 1));
  const gruppSumma = medKort.reduce((a, g) => a + g.kort, 0);
  const sprak = medKort.map((g) => ({ id: g.id, namn: g.namn, sprak: g.sprak, kort: g.kort, andel: g.kort / gruppSumma, nya: g.nya }));

  // Årets nykomling: språket man började med senast – men bara om det faktiskt kom
  // till under året, minst en månad efter att man började med Flippa över huvud taget.
  let nykomling = null;
  if (medKort.length >= 2) {
    const sist = medKort.reduce((a, g) => (g.forst > a.forst ? g : a));
    const efter = Math.round((lokal(sist.forst) - lokal(forstaNagonsin)) / 86400000);
    if (sist.forst.startsWith(pre) && efter >= 30) nykomling = { namn: sist.namn, d: sist.forst };
  }

  // Månad för månad, från första till sista månaden med kort (luckor däremellan står kvar som 0)
  const forstaM = man.findIndex((k) => k > 0);
  let sistaM = -1;
  man.forEach((k, m) => { if (k > 0) sistaM = m; });
  const manader = forstaM < 0 ? [] : man.map((k, m) => ({ m, kort: k })).slice(forstaM, sistaM + 1);

  return {
    ar, dagar: datum.length, pass, kort, svar, minuter: Math.round(ms / 60000),
    fran: datum[0] || null, till: datum[datum.length - 1] || null,
    toppDagar, svit, timme: storst(timmar), veckodag: storst(vdagar),
    sprak, nykomling, nya, steg, manader,
  };
}

// Vad profilen ska få se: hela berättelsen, bara en rad i Statistik, eller ingenting.
function aretsLage(d) {
  if (!d || !d.dagar) return null;
  return d.dagar >= ARET_MIN_DAGAR ? "berattelse" : "rad";
}

// Vilka skärmar som ingår. De flesta har ETT språk: då byts språkskärmen mot en
// månadsskärm, och utan nya ord faller den skärmen bort.
function aretSidIds(d) {
  const ids = ["start"];
  if (d.nya > 0) ids.push("nya");
  ids.push("dagen");
  if (d.sprak.length >= 2) ids.push("spraken");
  else if (d.manader.length >= 2) ids.push("manaden");
  ids.push("summering");
  return ids;
}

function aretGenitiv(namn) {
  return /[sxz]$/i.test(namn) ? namn : namn + "s";
}

// "2026-08-14" → "14 augusti" (kort: "14 aug"). Skrivs för hand: toLocaleDateString
// ger olika resultat beroende på enhetens språkinställning.
function aretDatum(s, kort) {
  const [, m, d] = String(s).split("-").map(Number);
  return d + " " + (kort ? ARET_MAN_KORT : ARET_MANADER)[m - 1];
}

// 1840 → "1 840" med hårt mellanslag, så talet aldrig bryts över två rader
function aretTal(n) {
  return String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function aretNu(ar) {
  return aretsData(
    getStats().filter((r) => r && r.user === currentUser),
    content.filter((s) => s.owner === currentUser),
    srs, loadFirstStudied(), ar);
}

// ---- Skärmarna -------------------------------------------------------------
const ARET_B = 390;       // skärmarna är ritade 390 px breda och skalas till enheten
const ARET_MIN_H = 800;   // … och behöver minst så här mycket höjd (lägre skärm → mindre skala)
const ARET_KRYSS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>';
const ARET_PIL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M13 6l6 6-6 6"/></svg>';
const ARET_DELA_IKON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"/><path d="M7 8l5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>';
const ARET_ELD = '<svg viewBox="0 0 24 24" fill="none" stroke="#ff8a3d" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3c1 3 4 5 4 9a4 4 0 0 1-8 0c0-1.5.5-2.5 1.5-3.5C10 10 12 8 12 3z"/><path d="M6.5 14a5.5 5.5 0 0 0 11 0"/></svg>';
const ARET_KLOCKA = '<svg viewBox="0 0 24 24" fill="none" stroke="#f4c542" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';

let aretLaget = null;          // öppen berättelse: { ar, d, ids, i, namn, klar, bild }
let aretVisadVidStart = false;
let aretFinger = null;      // var fingret sattes ner (svep i sidled)
let aretSveptes = 0;        // när senaste svepet bläddrade // startvisningen prövas högst en gång per appstart

function aretOrdtal(n) { return ARET_ORDTAL[n] || String(n); }
function aretStapel(etikett, andel, varde, smal) {
  const b = Math.max(2, Math.round(andel * 100));
  return `<div class="aret-stapel${smal ? " smal" : ""}"><span class="aret-st-namn">${esc(etikett)}</span><span class="aret-st-spar"><i class="aret-fyll" style="width:${b}%"></i></span><span class="aret-st-tal">${esc(varde)}</span></div>`;
}

function aretSidHtml(id, d, namn) {
  const t = aretTal;
  const allaSprak = d.sprak.every((g) => g.sprak);
  if (id === "start") {
    // Flippa började föra statistik 17 juni 2026: den som var med då ska inte tro att
    // våren saknas av misstag. Andra får bara veta varifrån deras eget år räknas.
    let fran = "";
    if (d.fran && d.ar === 2026 && d.fran <= "2026-06-30") fran = `Räknat från ${aretDatum(d.fran)}, då Flippa började föra statistik.`;
    else if (d.fran && d.fran > d.ar + "-01-07") fran = `Räknat från ${aretDatum(d.fran)}, din första dag med Flippa i år.`;
    return `
      <div class="aret-hog" aria-hidden="true">
        <div class="aret-hk aret-hk1"></div><div class="aret-hk aret-hk2"></div>
        <div class="aret-hk aret-hk3"><span>året som gick</span><b>${d.ar}</b></div>
      </div>
      <h1 class="aret-h1">Ditt år<br>med Flippa</h1>
      <p class="aret-ingress">${namn ? esc(namn) + ", du" : "Du"} har flippat en hel del i år. Här är det som stack ut.</p>
      ${fran ? `<p class="aret-fin">${fran}</p>` : ""}`;
  }
  if (id === "nya") {
    let par = "";
    if (d.steg.sitter > 0) par = `<div class="aret-par"><b>${t(d.steg.sitter)}</b><span>av dem sitter redan.</span></div>`;
    else if (d.steg.pavag > 0) par = `<div class="aret-par"><b>${t(d.steg.pavag)}</b><span>av dem är på god väg.</span></div>`;
    let rader = "";
    const medNya = d.sprak.filter((g) => g.nya > 0).sort((a, b) => b.nya - a.nya);
    if (d.sprak.length >= 2 && medNya.length >= 2) {
      // Flera språk: vilka de nya orden hör till. Högst fem rader, resten slås ihop.
      const visa = medNya.length > 5 ? medNya.slice(0, 4) : medNya;
      const rest = medNya.slice(visa.length);
      rader = visa.map((g) => `<div><span>${esc(g.namn)}</span><span>${t(g.nya)}</span></div>`).join("");
      if (rest.length) rader += `<div><span>${aretOrdtal(rest.length)} ${allaSprak ? "språk" : "ämnen"} till</span><span>${t(rest.reduce((a, g) => a + g.nya, 0))}</span></div>`;
    } else {
      // Ett språk: visa i stället hur långt orden hunnit
      if (d.steg.sitter > 0 && d.steg.pavag > 0) rader += `<div><span>På god väg</span><span>${t(d.steg.pavag)}</span></div>`;
      if (d.steg.farska > 0) rader += `<div><span>Nyss påbörjade</span><span>${t(d.steg.farska)}</span></div>`;
    }
    return `
      <p class="aret-over">Nya ord i år</p>
      <h1 class="aret-stor" data-pass>${t(d.nya)}</h1>
      <p class="aret-under">ord du aldrig hade flippat förut</p>
      ${par}
      ${rader ? `<div class="aret-lista">${rader}</div>` : ""}`;
  }
  if (id === "dagen") {
    const topp = d.toppDagar[0];
    const staplar = d.toppDagar.length >= 2
      ? `<div class="aret-block"><p class="aret-blockrub">Dagarna med flest kort</p>${d.toppDagar.map((x) => aretStapel(aretDatum(x.d, true), x.kort / topp.kort, t(x.kort))).join("")}</div>`
      : "";
    const svit = d.svit.n >= 2
      ? `<div class="aret-ruta">${ARET_ELD}<div><b>${t(d.svit.n)} dagar i rad</b><span>Längsta sviten, ${aretDatum(d.svit.fran)} till ${aretDatum(d.svit.till)}</span></div></div>`
      : "";
    const vana = d.timme != null
      ? `<div class="aret-ruta">${ARET_KLOCKA}<div><b>Oftast vid ${d.timme}-tiden</b>${d.veckodag != null ? `<span>${ARET_VECKODAGAR[d.veckodag]} är din flitigaste dag</span>` : ""}</div></div>`
      : "";
    return `
      <p class="aret-over">Dagen du flippade mest</p>
      <h1 class="aret-datum" data-pass>${aretDatum(topp.d)}</h1>
      <div class="aret-par"><b>${t(topp.kort)}</b><span>kort på en enda dag</span></div>
      ${staplar}
      <div class="aret-rutor">${svit}${vana}</div>`;
  }
  if (id === "spraken") {
    const visa = d.sprak.length > 5 ? d.sprak.slice(0, 4) : d.sprak;
    const rest = d.sprak.slice(visa.length);
    const pct = (a) => (a < 0.005 ? "<1" : Math.round(a * 100)) + " %";
    const rader = visa.map((g) => `<div class="aret-andel"><div><span>${esc(g.namn)}</span><span>${pct(g.andel)}</span></div><span class="aret-st-spar"><i class="aret-fyll" style="width:${Math.max(2, Math.round(g.andel * 100))}%"></i></span></div>`).join("");
    const till = rest.length ? `<p class="aret-till"><b>${aretOrdtal(rest.length)} till</b> · ${esc(rest.map((g) => g.namn.toLowerCase()).join(", "))}</p>` : "";
    const ny = d.nykomling ? `<p class="aret-rad-text">Årets nykomling: ${esc(d.nykomling.namn.toLowerCase())}, sedan ${ARET_MANADER[Number(d.nykomling.d.slice(5, 7)) - 1]}.</p>` : "";
    return `
      <p class="aret-over">Du nöjde dig inte med ett</p>
      <div class="aret-antal"><b>${d.sprak.length}</b><h1>${allaSprak ? "språk" : "ämnen"}<br>i år</h1></div>
      <div class="aret-andelar">${rader}${till}</div>
      ${ny}`;
  }
  if (id === "manaden") {
    const basta = d.manader.reduce((a, x) => (x.kort > a.kort ? x : a));
    const namnet = ARET_MANADER[basta.m];
    const smal = d.manader.length > 8;
    const g = d.sprak[0];
    const slut = !g ? "" : g.sprak ? `Ett språk, hela vägen: ${esc(g.namn.toLowerCase())}.` : `Allt i ${esc(g.namn)}.`;
    return `
      <p class="aret-over">Din flitigaste månad</p>
      <h1 class="aret-datum" data-pass>${namnet.charAt(0).toUpperCase() + namnet.slice(1)}</h1>
      <div class="aret-par"><b>${t(basta.kort)}</b><span>kort den månaden</span></div>
      <div class="aret-block"><p class="aret-blockrub">Månad för månad</p>${d.manader.map((x) => aretStapel(ARET_MAN_KORT[x.m], x.kort / basta.kort, t(x.kort), smal)).join("")}</div>
      ${slut ? `<p class="aret-rad-text">${slut}</p>` : ""}`;
  }
  // summering
  const tid = d.minuter >= 120 ? [t(d.minuter / 60), "timmar"] : [t(d.minuter), d.minuter === 1 ? "minut" : "minuter"];
  const fjarde = d.sprak.length >= 2 ? [d.sprak.length, allaSprak ? "språk" : "ämnen"] : [t(d.pass), "pass"];
  return `
    <p class="aret-over aret-over-sum">Så blev ditt ${d.ar}</p>
    <h1 class="aret-h1 aret-h1-sum" data-pass>Vilket år${namn ? ", " + esc(namn) : ""}.</h1>
    <div class="aret-nyckel">
      <div class="aret-bricka"><b style="color:#ff8a3d">${t(d.dagar)}</b><span>dagar med Flippa</span></div>
      <div class="aret-bricka"><b style="color:#5b8cff">${t(d.kort)}</b><span>flippade kort</span></div>
      <div class="aret-bricka"><b style="color:#5bbf72">${tid[0]}</b><span>${tid[1]}</span></div>
      <div class="aret-bricka"><b>${fjarde[0]}</b><span>${fjarde[1]}</span></div>
    </div>
    ${d.nya > 0 ? `<div class="aret-bricka aret-bricka-bred"><span>Nya ord</span><b>${t(d.nya)}${d.steg.sitter > 0 ? ` <em>· ${t(d.steg.sitter)} sitter redan</em>` : ""}</b></div>` : ""}
    ${d.svit.n >= 2 ? `<div class="aret-bricka aret-bricka-gul"><b>${t(d.svit.n)} dagar i rad</b><span>Din längsta svit. Slå den nästa år.</span></div>` : ""}
    <div class="aret-slut">
      <button type="button" class="aret-dela" data-aret="dela">${ARET_DELA_IKON}Dela året</button>
      <button type="button" class="aret-om" data-aret="om">Börja om</button>
    </div>`;
}

function aretRita() {
  const st = aretLaget, rot = $("aret");
  if (!st || !rot) return;
  const id = st.ids[st.i], sist = st.i === st.ids.length - 1;
  rot.dataset.sida = id;
  const seg = st.ids.map((_, j) => `<i${j <= st.i ? ' class="pa"' : ""}></i>`).join("");
  const fot = sist ? "" : `<div class="aret-fot">${st.i === 0
    ? '<span class="aret-tips">Tryck för att börja</span>'
    : '<button type="button" class="aret-bak" data-aret="bak">Tillbaka</button>'}<button type="button" class="aret-nasta" data-aret="nasta" aria-label="Nästa">${ARET_PIL}</button></div>`;
  rot.querySelector(".aret-ram").innerHTML = `
    <div class="aret-seg" aria-hidden="true">${seg}</div>
    <div class="aret-topp"><span>Flippa · Året ${st.ar}</span><button type="button" class="aret-x" data-aret="stang" aria-label="Stäng">${ARET_KRYSS}</button></div>
    <div class="aret-kropp">${aretSidHtml(id, st.d, st.namn)}</div>${fot}`;
  aretPassaIn();
  if (sist) {
    if (!st.klar) { st.klar = true; track("aret/klar"); }
    // Rita delningsbilden i förväg: navigator.share måste anropas direkt i trycket,
    // och hinner inte vänta på en canvas som ritas först då.
    if (!st.bild) st.bild = aretRitaBild(st.d, st.namn).catch((err) => { console.error(err); return null; });
  }
}

// Stora tal och datum får aldrig brytas eller sticka ut: krymp tills de ryms på raden.
function aretPassaIn() {
  const rot = $("aret");
  if (!rot) return;
  rot.querySelectorAll("[data-pass]").forEach((el) => {
    el.style.fontSize = "";
    let px = parseFloat(getComputedStyle(el).fontSize);
    for (let n = 0; n < 30 && el.scrollWidth > el.clientWidth + 1 && px > 22; n++) { px *= 0.95; el.style.fontSize = px.toFixed(1) + "px"; }
  });
}

// Skala den 390 px breda ritningen så den fyller skärmen utan att något hamnar utanför.
function aretSkala() {
  const rot = $("aret");
  if (!rot) return;
  const yta = rot.querySelector(".aret-yta"), ram = rot.querySelector(".aret-ram");
  const b = yta.clientWidth, h = yta.clientHeight;
  if (!b || !h) return;
  const k = Math.min(b / ARET_B, h / ARET_MIN_H, 1.3);
  ram.style.height = Math.round(h / k) + "px";
  ram.style.transform = `scale(${k.toFixed(4)})`;
}

function aretGa(steg) {
  const st = aretLaget;
  if (!st) return;
  const ny = Math.max(0, Math.min(st.ids.length - 1, st.i + steg));
  if (ny === st.i) return;
  st.i = ny;
  aretRita();
}
// Svep i sidled som komplement till knapparna. REN funktion (testas): -1 = bakåt,
// 1 = framåt, 0 = inget svep. Kräver en tydlig rörelse i sidled, så att ett tryck
// med lite darr eller ett drag uppåt/nedåt inte bläddrar.
function aretSvep(dx, dy) {
  if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.5) return 0;
  return dx < 0 ? 1 : -1;
}
function aretTouchStart(ev) {
  const t = ev.touches.length === 1 ? ev.touches[0] : null;
  aretFinger = t ? { x: t.clientX, y: t.clientY } : null;
}
function aretTouchSlut(ev) {
  const f = aretFinger, t = ev.changedTouches[0];
  aretFinger = null;
  if (!f || !t) return;
  const steg = aretSvep(t.clientX - f.x, t.clientY - f.y);
  if (!steg) return;
  aretSveptes = Date.now();   // klicket som kan följa på svepet ska inte bläddra en gång till
  if (!aretBildOppen()) aretGa(steg);
}
function aretKlick(ev) {
  if (Date.now() - aretSveptes < 400) return;
  const b = ev.target.closest("[data-aret]");
  const vad = b ? b.dataset.aret : "nasta";   // tryck var som helst på ytan = nästa
  if (vad === "stang") aretStang();
  else if (vad === "bak") aretGa(-1);
  else if (vad === "om") aretGa(-99);
  else if (vad === "dela") aretVisaBild();       // först förhandsvisningen …
  else if (vad === "skicka") aretDela();         // … därifrån delas bilden
  else if (vad === "bildstang") aretStangBild();
  else if (vad === "nasta") aretGa(1);
  // allt annat (själva bilden i förhandsvisningen) gör ingenting
}
function aretTangent(ev) {
  if (aretBildOppen()) { if (ev.key === "Escape") aretStangBild(); return; }
  if (ev.key === "Escape") aretStang();
  else if (ev.key === "ArrowRight" || ev.key === " ") { ev.preventDefault(); aretGa(1); }
  else if (ev.key === "ArrowLeft") aretGa(-1);
}

function aretOppna(kalla) {
  const ar = aretsAr();
  if (!ar || $("aret")) return false;
  const d = aretNu(ar);
  if (aretsLage(d) !== "berattelse") return false;
  const namn = currentUser && currentUser !== "guest" ? userName(currentUser).split(" ")[0] : "";
  aretLaget = { ar, d, ids: aretSidIds(d), i: 0, namn, klar: false, bild: null };
  const rot = document.createElement("div");
  rot.id = "aret";
  rot.className = "aret";
  rot.setAttribute("role", "dialog");
  rot.setAttribute("aria-modal", "true");
  rot.setAttribute("aria-label", "Året med Flippa");
  rot.innerHTML = '<div class="aret-yta"><div class="aret-ram"></div></div>';
  document.body.appendChild(rot);
  rot.addEventListener("click", aretKlick);
  rot.addEventListener("touchstart", aretTouchStart, { passive: true });
  rot.addEventListener("touchend", aretTouchSlut, { passive: true });
  rot.addEventListener("touchcancel", () => { aretFinger = null; }, { passive: true });
  document.addEventListener("keydown", aretTangent);
  window.addEventListener("resize", aretSkala);
  aretSkala();
  aretRita();
  // Måtten ovan togs kanske med reservtypsnittet – mät om när det riktiga är inläst.
  if (document.fonts && document.fonts.load) {
    document.fonts.load('800 40px "Bricolage Grotesque"').then(aretPassaIn, () => {});
  }
  track("aret/oppnad/" + kalla);
  return true;
}
function aretStang() {
  aretStangBild();
  const rot = $("aret");
  if (rot) rot.remove();
  document.removeEventListener("keydown", aretTangent);
  window.removeEventListener("resize", aretSkala);
  aretLaget = null;
}

// Helskärm vid start, en gång per profil och år. Anropas både när cachat innehåll
// ritats och när databasen svarat; den som hinner först vinner.
function aretVidStart() {
  if (aretVisadVidStart || !aretPa() || !content.length) return;
  const ar = aretsAr();
  if (!ar) return;
  aretVisadVidStart = true;
  // Ligger i startvägen för alla profiler: ett fel här får aldrig stoppa appen.
  try {
    const sett = loadLS(ARET_SETT_KEY) || {};
    if (sett[currentUser] === ar) return;
    if (!aretOppna("start")) return;     // under tröskeln: ingen berättelse, inget att bocka av
    sett[currentUser] = ar;
    lsSet(ARET_SETT_KEY, JSON.stringify(sett));
  } catch (e) {
    console.warn("Året med Flippa gick inte att visa", e);
    aretStang();
  }
}

// Raden överst i Statistik: vägen tillbaka till berättelsen – eller, under tröskeln,
// en stillsam rad om att det finns något att se fram emot.
function aretBanner(host) {
  if (!host) return;
  host.innerHTML = "";
  const ar = aretPa() ? aretsAr() : null;
  if (!ar) return;
  let d;
  try { d = aretNu(ar); } catch (e) { console.warn("Året med Flippa gick inte att räkna", e); return; }   // Statistik ska ritas ändå
  const lage = aretsLage(d), sort = aretBannerSort();
  if (lage === "berattelse") {
    host.innerHTML = sort === "gul"
      ? `<button type="button" class="aret-banner" id="st-aret-btn"><span class="aret-banner-hog" aria-hidden="true"><i></i><i></i></span><span class="aret-banner-txt"><b>Året ${ar}</b><span>Se ditt år med Flippa</span></span>${ARET_PIL}</button>`
      : `<button type="button" class="aret-banner-stilla" id="st-aret-btn"><span>Året ${ar} med Flippa</span>${ARET_PIL}</button>`;
    $("st-aret-btn").onclick = () => aretOppna("statistik");
  } else if (lage === "rad" && sort === "gul") {   // "i år" stämmer bara året ut
    host.innerHTML = `<p class="aret-banner-rad"><b>Året ${ar}.</b> Det blev ${d.dagar === 1 ? "en dag" : d.dagar + " dagar"} med Flippa i år. Fortsätt flippa, så har du ett helt år att se tillbaka på nästa december.</p>`;
  }
}

// ---- Delningsbilden ----------------------------------------------------------
// 1080 × 1350 (4:5), ritad på canvas så att den kan delas som en vanlig bildfil.
// Bara bilden delas – ingen länk och ingen text följer med.
async function aretRitaBild(d, namn) {
  const F = '"Bricolage Grotesque", system-ui, -apple-system, sans-serif';
  if (document.fonts && document.fonts.load) {
    try { await Promise.all([document.fonts.load('800 48px "Bricolage Grotesque"'), document.fonts.load('500 48px "Bricolage Grotesque"')]); } catch (_) {}
  }
  const B = 1080, H = 1350, M = 80;
  const c = document.createElement("canvas");
  c.width = B; c.height = H;
  const x = c.getContext("2d");
  const font = (vikt, px, spar) => { x.font = `${vikt} ${px}px ${F}`; try { x.letterSpacing = (spar || 0) + "px"; } catch (_) {} };
  const text = (s, vikt, px, farg, tx, ty, just, spar) => { font(vikt, px, spar); x.fillStyle = farg; x.textAlign = just || "left"; x.fillText(s, tx, ty); };
  const rundad = (bx, by, bw, bh, r) => {
    x.beginPath();
    x.moveTo(bx + r, by);
    x.arcTo(bx + bw, by, bx + bw, by + bh, r);
    x.arcTo(bx + bw, by + bh, bx, by + bh, r);
    x.arcTo(bx, by + bh, bx, by, r);
    x.arcTo(bx, by, bx + bw, by, r);
    x.closePath();
    x.fill();
  };
  x.fillStyle = "#0d1426";
  x.fillRect(0, 0, B, H);
  x.textBaseline = "alphabetic";

  text("Flippa", 800, 48, "#f2f4f8", M, 124);
  text(namn ? `${aretGenitiv(namn)} ${d.ar}` : String(d.ar), 500, 32, "#9aa3b2", B - M, 120, "right");
  text("Mitt år med Flippa", 800, 80, "#f2f4f8", M, 290, "left", -2);

  // Kortbunten: ett blått kort snett bakom ett gult, med årets största tal på
  const kx = M, ky = 380, kb = B - 2 * M, kh = 500;
  const stort = d.nya > 0 ? [aretTal(d.nya), d.nya === 1 ? "nytt ord" : "nya ord"] : [aretTal(d.kort), "kort"];
  x.save();
  x.translate(kx + kb / 2, ky + kh / 2);
  x.rotate(3 * Math.PI / 180);
  x.fillStyle = "#5b8cff";
  rundad(-kb / 2, -kh / 2, kb, kh, 48);
  x.rotate(-4.5 * Math.PI / 180);
  x.fillStyle = "#f4c542";
  rundad(-kb / 2, -kh / 2, kb, kh, 48);
  let px = 256;
  const bredd = () => { font(800, px, -6); const a = x.measureText(stort[0]).width; font(800, 52, 0); return [a, x.measureText(stort[1]).width]; };
  let [bt, be] = bredd();
  while (bt + 28 + be > kb - 120 && px > 96) { px -= 8; [bt, be] = bredd(); }
  const vx = -(bt + 28 + be) / 2, vy = px * 0.36;
  text(stort[0], 800, px, "#0d1426", vx, vy, "left", -6);
  text(stort[1], 800, 52, "#0d1426", vx + bt + 28, vy);
  x.restore();

  // Tre nyckeltal
  const tre = [[aretTal(d.dagar), "dagar med Flippa", "#ff8a3d"]];
  tre.push(d.sprak.length >= 2
    ? [String(d.sprak.length), d.sprak.every((g) => g.sprak) ? "språk" : "ämnen", "#5b8cff"]
    : [aretTal(d.pass), "pass", "#5b8cff"]);
  tre.push(d.svit.n >= 2
    ? [aretTal(d.svit.n), "dagar i rad", "#5bbf72"]
    : [aretTal(d.kort), "flippade kort", "#5bbf72"]);
  const kol = (B - 2 * M - 2 * 24) / 3;
  tre.forEach((r, i) => {
    const tx = M + i * (kol + 24);
    text(r[0], 800, 96, r[2], tx, 1058, "left", -2);
    text(r[1], 500, 32, "#9aa3b2", tx, 1110);
  });

  if (d.fran && d.till) text(`${aretDatum(d.fran)} till ${aretDatum(d.till)}`, 500, 28, "#9aa3b2", M, H - M);
  text("flippa.tomairaksinen.se", 500, 28, "#9aa3b2", B - M, H - M, "right");

  return new Promise((klar) => c.toBlob(klar, "image/png"));
}

// "Dela året" visar först bilden, så att man ser vad som skickas – delningsbladet i
// iOS visar bara en grå filikon för filer från webben. Bilden är en vanlig <img>,
// så den går också att hålla in och spara.
function aretBildOppen() {
  const rot = $("aret");
  return !!(rot && rot.querySelector(".aret-bild"));
}
async function aretVisaBild() {
  const st = aretLaget;
  if (!st || aretBildOppen()) return;
  const blob = await (st.bild || (st.bild = aretRitaBild(st.d, st.namn).catch(() => null)));
  if (!blob) { toast("Bilden gick inte att skapa", 2600, "error"); return; }
  const rot = $("aret");
  if (aretLaget !== st || !rot || aretBildOppen()) return;   // stängd, eller dubbeltryck medan bilden ritades
  st.fil = new File([blob], `flippa-${st.ar}.png`, { type: "image/png" });
  st.bildUrl = URL.createObjectURL(blob);
  const kanDela = !!(navigator.canShare && navigator.canShare({ files: [st.fil] }));
  const lager = document.createElement("div");
  lager.className = "aret-bild";
  lager.dataset.aret = "bildstang";   // tryck utanför bilden stänger
  lager.innerHTML = `
    <div class="aret-bild-yta"><img src="${st.bildUrl}" alt="Bilden som delas: ditt år med Flippa" data-aret="bild"></div>
    <button type="button" class="aret-bild-dela" data-aret="skicka">${ARET_DELA_IKON}${kanDela ? "Dela bilden" : "Spara bilden"}</button>
    <button type="button" class="aret-bild-bak" data-aret="bildstang">Tillbaka</button>`;
  rot.appendChild(lager);
  track("aret/bild");
}
function aretStangBild() {
  const rot = $("aret"), lager = rot && rot.querySelector(".aret-bild");
  if (lager) lager.remove();
  const st = aretLaget;
  if (st && st.bildUrl) { URL.revokeObjectURL(st.bildUrl); st.bildUrl = null; }
}
async function aretDela() {
  const st = aretLaget;
  if (!st || !st.fil) return;
  const fil = st.fil;
  if (navigator.canShare && navigator.canShare({ files: [fil] })) {
    // Avbryter man delningsbladet kastar share() – det är inget fel och ingen delning,
    // och förhandsvisningen står kvar.
    try { await navigator.share({ files: [fil] }); } catch (_) { return; }
    track("aret/delad");
    aretStangBild();
    return;
  }
  const url = URL.createObjectURL(fil);
  const a = document.createElement("a");
  a.href = url;
  a.download = fil.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  toast("Bilden är sparad");
  track("aret/delad");
  aretStangBild();
}
// ==== ÅRET MED FLIPPA (slut) =================================================

function beginSession({ queue, dirMode, label, note, kind, lessonId, forced, continueLimit }) {
  commitSessionStats(); // logga ev. tidigare (avbrutet) pass innan nytt startar
  closeChoosers(); // stäng ev. öppen riktnings-/kortväljare så popover/bakgrund inte ligger kvar
  blurActiveInput();
  // nollställ ev. kvarvarande svep-feedback så den inte blinkar till vid sessionsstart
  feedbackEl.classList.remove("show", "undo-show", "from-hint");
  feedbackEl.textContent = "";
  feedbackLabelEl.classList.remove("show", "from-hint");
  clearSwipeHint();
  session = { queue: queue.slice(), dirMode, total: queue.length, done: 0, label, note: note || "",
              graded: new Set(), kind: kind || null, lessonId: lessonId || null, forced: forced || false, continueLimit: continueLimit || 0,
              // träningsstatistik (loggas lokalt per pass)
              startedAt: Date.now(), klar: false, reviewCount: 0, cardSet: new Set(),
              statsSubject: currentSubject ? currentSubject.name : null, statsUser: currentUser || null };
  undoStack = []; // ny session → inget att ångra
  updateUndoBtn();
  requestMotionPermissionOnce(); // sker inom klick-gesten (krav på iOS)
  unlockSpeech(); // lås upp TTS i samma gest → första kortets autospeak funkar även vid direktsvep
  show("training");
  activeScreen = "training";
  updateAutospeakRow();
  loadCard();
}

function updateProgress() {
  if (!session) return;
  progressPill.textContent = `${session.queue.length} kvar`;
}

function loadCard(forceDir) {
  if (!session || session.queue.length === 0) {
    finishSession();
    return;
  }
  // Snäpp tillbaka till framsidan UTAN flip-animation, annars hinner baksidan
  // (svaret) skymtas medan nästa kort vänder sig rätt.
  cardInner.style.transition = "none";
  card.classList.remove("flipped");
  void cardInner.offsetWidth; // tvinga omritning så transition:none gäller
  cardInner.style.transition = "";
  const c = session.queue[0];
  const dir = forceDir || pickDir(session.dirMode);
  session.current = c;
  session.shownDir = dir;
  const showFrontFirst = dir === "f2b";
  cardFrontText.textContent = showFrontFirst ? c.front : c.back;
  cardAnswer.textContent = showFrontFirst ? c.back : c.front;
  // Minnesregeln är en svensk hjälp för det UTLÄNDSKA ordet → visa bara när svaret
  // är utländskt (b2f). Kör man TILL svenska vore den en gratisledtråd – göm den.
  cardHint.textContent = !showFrontFirst ? (c.hint || "") : "";
  paintCardForm(c, showFrontFirst);
  paintCardTranslit(c, showFrontFirst);
  cardFrontHint.textContent = ""; cardFrontHint.classList.add("hidden"); // ny ledtråd döljs tills lampan trycks
  updateProgress();
  updateStack();
  showSpeakSoon(300); // döljer klustret och visar rätt läge efter kortbytet
  if (handsfreeActive) { clearTimeout(hfLoadCardTimer); hfLoadCardTimer = setTimeout(() => { if (handsfreeActive) hfSpeakFront(); }, 400); }
}

const DONE_LABELS = ["Grymt!", "Nice!", "Hell yeah!", "Snyggt!", "Kanon!", "Toppen!", "Bra jobbat!", "Yes!", "Så ska det se ut!", "Mästerligt!"];

// Hur många kort återstår faktiskt för en "Fortsätt"-knapp (respekterar runSeen,
// som vid fortsättning inte nollställs – fel-svarade visas inte förrän ny runda).
function remainingForContinue(cont) {
  const now = Date.now();
  if (cont.kind === "due") {
    // Måste spegla startDueSession EXAKT: pausade lektioner hoppas över och
    // stjärn-fokus respekteras – annars blir Klar-skärmens nämnare för hög.
    const dirMode = dirSelect.value;
    const newSet = new Set(todaysNewCards(currentSubject).map((c) => c.id));
    const starred = onlyStarred();
    let n = 0;
    activeLessons(currentSubject).forEach((l) =>
      l.cards.forEach((c) => {
        if (runSeen.has(c.id)) return;
        if ((isDueNow(c, dirMode, now) || newSet.has(c.id)) && kortAktivt(c) && (!starred || isFav(c))) n++;
      })
    );
    return n;
  }
  // lesson – spegla startLessonSession: prioAllowed + aktiva-idag (om ej forcerat)
  const lesson = currentSubject.lessons.find((l) => l.id === cont.lessonId);
  if (!lesson) return 0;
  const dirMode = dirSelect.value;
  const activeToday = (c) =>
    dirMode === "f2b" ? getEntry(c, "f2b").due <= now
    : dirMode === "b2f" ? getEntry(c, "b2f").due <= now
    : (getEntry(c, "f2b").due <= now || getEntry(c, "b2f").due <= now);
  return lesson.cards.filter((c) => !runSeen.has(c.id) && kortAktivt(c) && (cont.forced || activeToday(c))).length;
}

// Sparas så man kan ångra sista svaret även EFTER att passet tagit slut (Klar-skärmen).
let lastSession = null;
let lastSessionWasHF = false;

// Texten på Klar-skärmens fortsätt-knapp. Ryms allt som är kvar i ETT pass är det
// de sista orden – då lovar knappen att det är klart efter detta. Är det mer kvar än
// passlängden följer fler pass, och då får den inte utge sig för att vara sista.
// (Gränsfallet remaining === limit räknades förut som "mer kvar" och gav
// "Fortsätt med 10 till" fast det var precis de sista tio.)
function continueLabel(remaining, limit) {
  if (remaining > limit) return `Fortsätt med ${limit} till`;
  return remaining === 1 ? "Ta det sista direkt" : `Ta de sista ${remaining} direkt`;
}

function finishSession() {
  const wasHF = handsfreeActive;
  if (session) session.klar = true;
  commitSessionStats(); // logga passet innan vi släpper session-objektet
  track("pass-klart");
  track("pass-klart-sprak/" + trackLang());
  stopHandsfree();
  const cont = session ? { limit: session.continueLimit, kind: session.kind, lessonId: session.lessonId, forced: session.forced } : null;

  // Ring-rubrik = slumpad pepp (gröna knappen är alltid "Klar"). Ringen fylls efter
  // andel av rundans kort som klarats: gjorda totalt (runSeen, ackumuleras över
  // "Fortsätt") / (gjorda + kvar). Nollställs när en ny runda startas (efter Klar).
  const passCount = (runSeen && runSeen.size) || (session ? session.total : 0);
  const remaining = cont && cont.limit > 0 ? remainingForContinue(cont) : 0;
  const total = passCount + remaining;
  const pepEl = $("congrats-pep");
  const pep = DONE_LABELS[Math.floor(Math.random() * DONE_LABELS.length)];
  pepEl.textContent = pep;
  // Skala fonten efter längd så peppen alltid ryms innanför ringen (nuddar inte arcen)
  pepEl.style.fontSize = pep.length > 12 ? "1.3rem" : pep.length > 8 ? "1.55rem" : "1.8rem";
  $("congrats-frac").textContent = total ? `${passCount} / ${total} kort` : "";

  // Mål-kort visas BARA när dagens (eller veckans) mål nåtts – då visas båda som sporre.
  const goalsEl = $("congrats-goals");
  if (currentSubject) {
    const gp = getUnitProgress(currentSubject.id);
    const dayDone = gp.dayCount >= dailyGoal(), weekDone = gp.weekCount >= weeklyGoal();
    if (dayDone || weekDone) {
      goalsEl.innerHTML =
        `<div class="cg-goal ${dayDone ? "done" : ""}"><div class="cg-ico">${dayDone ? dayTierIcon(gp.dayCount) : "💪"}</div><div class="cg-num">${dayDone ? `${gp.dayCount} ✓` : `${gp.dayCount} / ${dailyGoal()}`}</div><div class="cg-lbl">olika kort idag</div></div>` +
        `<div class="cg-goal ${weekDone ? "done" : ""}"><div class="cg-ico">🏆</div><div class="cg-num">${weekDone ? `${gp.weekCount} ✓` : `${gp.weekCount} / ${weeklyGoal()}`}</div><div class="cg-lbl">denna vecka</div></div>`;
    } else {
      goalsEl.innerHTML = "";
    }
  } else {
    goalsEl.innerHTML = "";
  }

  // "Fortsätt"-knapp om man kör i pass och det finns mer kvar.
  const contBtn = $("congrats-continue");
  if (remaining > 0) {
    contBtn.textContent = continueLabel(remaining, cont.limit);
    contBtn.classList.remove("hidden");
    contBtn.onclick = () => {
      if (cont.kind === "due") startDueSession(true); else startLessonSession(cont.lessonId, cont.forced, true);
      // Var passet i handsfree → fortsätt i handsfree (mic redan beviljad → ingen await,
      // kvar i klick-gesten). startHandsfree läser upp kortet och börjar lyssna igen.
      if (wasHF && session && session.current) startHandsfree();
    };
  } else {
    contBtn.classList.add("hidden");
  }

  // Behåll passet så det går att ångra sista svaret från Klar-skärmen.
  lastSession = session;
  lastSessionWasHF = wasHF;
  session = null;

  // Ångra-knappen: samma knapp som i träningsbaren, samma plats på skärmen. Finns bara
  // när det FINNS något att ångra – annars ingen nedtonad knapp att undra över.
  const undoHint = $("congrats-undo-hint");
  const canUndo = undoStack.length > 0;
  const cgUndo = $("congrats-undo");
  if (cgUndo) cgUndo.classList.toggle("hidden", !canUndo);
  // Hinten säger numera bara det knappen inte kan säga: röstkommandona i handsfree.
  // (Skaka funkar kvar, men behöver ingen instruktion när knappen står där.)
  if (wasHF && remaining > 0) {
    undoHint.textContent = canUndo
      ? 'Säg "fortsätt" för fler – eller "ångra" om sista blev fel.'
      : 'Säg "fortsätt" för fler.';
    undoHint.classList.remove("hidden");
  } else if (canUndo && wasHF) {
    undoHint.textContent = 'Fel på sista? Säg "ångra" eller tryck på knappen.';
    undoHint.classList.remove("hidden");
  } else {
    undoHint.classList.add("hidden");
  }

  show("congrats");
  activeScreen = "congrats";
  launchConfetti();
  // Fyll progressringen (animeras från tom via CSS-transition på stroke-dashoffset)
  const ringFill = $("cg-ring-fill");
  if (ringFill) {
    const frac = total > 0 ? Math.min(1, passCount / total) : 1;
    const C = 578; // omkrets ≈ 2π·92
    ringFill.style.strokeDashoffset = String(C);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      ringFill.style.strokeDashoffset = String(Math.round(C * (1 - frac)));
    }));
  }
  if (wasHF) startCongratsListen(); // lyssna efter "ångra" i röstläge
}

// Ångra sista svaret från Klar-skärmen: återuppta passet och kör vanliga undo.
function undoFromCongrats() {
  if (activeScreen !== "congrats" || !lastSession || !undoStack.length) return false;
  if (navCleanup) navCleanup();
  stopCongratsListen();
  const resumeHF = lastSessionWasHF;
  session = lastSession;
  lastSession = null;
  $("congrats-undo-hint").classList.add("hidden");
  const cgUndoBtn = $("congrats-undo");
  if (cgUndoBtn) cgUndoBtn.classList.add("hidden");
  setOnlyScreen("training"); // direkt byte – kortets in-glidning är feedbacken
  shownScreen = "training";
  activeScreen = "training";
  // Skärmen byts utan show(), så flikfältet och höjdmätningen måste uppdateras här.
  updateTabbar();
  latchAppHeight();
  updateAutospeakRow();
  if (resumeHF) {
    // Återuppta handsfree: loadCard (i undoLastAnswer) läser då upp kortet och lyssnar.
    handsfreeActive = true;
    setModeUI(true);
    if ("wakeLock" in navigator) navigator.wakeLock.request("screen").then((l) => { hfWakeLock = l; }).catch(() => {});
  }
  // Sista svarets fly-out kan ha lämnat animating=true en kort stund; på Klar-skärmen
  // är den animationen redan klar visuellt, så nollställ så undoLastAnswer inte blockeras.
  animating = false;
  return undoLastAnswer();
}

// Liten röstlyssnare på Klar-skärmen (handsfree): kommandona "ångra" och "fortsätt".
let congratsRec = null, congratsListening = false, congratsListenTimer = null;
function startCongratsListen() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const contBtn = $("congrats-continue");
  const canContinue = !contBtn.classList.contains("hidden");
  // Lyssna om det finns något att göra med rösten: ångra sista ELLER fortsätta passet.
  if (!SR || (!undoStack.length && !canContinue)) return;
  congratsListening = true;
  clearTimeout(congratsListenTimer);
  congratsListenTimer = setTimeout(stopCongratsListen, 25000); // håll inte mikrofonen för evigt
  const startRec = () => {
    if (!congratsListening) return;
    const rec = new SR();
    congratsRec = rec;
    rec.lang = "sv-SE"; rec.continuous = false; rec.interimResults = false; rec.maxAlternatives = 3;
    rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (!e.results[i].isFinal) continue;
        for (let j = 0; j < e.results[i].length; j++) {
          const t = e.results[i][j].transcript.toLowerCase();
          // "fortsätt" → kör vidare med nästa omgång (samma som knappen). Stoppa
          // lyssnaren först så mikrofonen är fri när handsfree återupptas.
          if ((t.includes("fortsätt") || t.includes("fortsatt")) && !contBtn.classList.contains("hidden")) {
            stopCongratsListen();
            contBtn.click();
            return;
          }
          if (t.includes("ångra") || t.includes("ongra")) { undoFromCongrats(); return; }
        }
      }
    };
    rec.onerror = (e) => { if (e.error === "not-allowed") stopCongratsListen(); };
    rec.onend = () => { if (congratsListening) setTimeout(() => { if (congratsListening) { congratsRec = null; startRec(); } }, 250); };
    try { rec.start(); } catch (_) {}
  };
  startRec();
}
function stopCongratsListen() {
  congratsListening = false;
  clearTimeout(congratsListenTimer);
  if (congratsRec) { try { congratsRec.abort(); } catch (_) {} congratsRec = null; }
}

// Fysik-konfetti på canvas: faller med gravitation, studsar mot ringen (solid
// cirkel) och mot skärmens sidokanter, en del landar och blir liggande på Klar-
// knappen, resten faller ut i botten och försvinner.
let cgRaf = null;
function launchConfetti() {
  const screen = $("congrats-screen");
  const canvas = $("cg-physics");
  if (!canvas) return;
  cancelAnimationFrame(cgRaf);
  const ctx = canvas.getContext("2d");
  const W = screen.clientWidth, H = screen.clientHeight;
  if (prefersReducedMotion) { canvas.width = W; canvas.height = H; ctx.clearRect(0, 0, W, H); return; }
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = W * dpr; canvas.height = H * dpr;
  canvas.style.width = W + "px"; canvas.style.height = H + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Geometri relativt skärmen (transform-säkert under nav-glid: båda rects flyttas lika)
  const sr = screen.getBoundingClientRect();
  const ringEl = screen.querySelector(".cg-ring");
  const btnEl = $("congrats-done");
  const rr = ringEl.getBoundingClientRect();
  const cx = rr.left - sr.left + rr.width / 2;
  const cy = rr.top - sr.top + rr.height / 2;
  const R = ringEl.offsetWidth / 2 - 6; // offsetWidth = olayoutad bredd (struntar i pop-skala)
  const bb = btnEl.getBoundingClientRect();
  const btn = { top: bb.top - sr.top, left: bb.left - sr.left, right: bb.right - sr.left };

  const COLS = ["#5b8cff", "#8fbf5a", "#ffd24a", "#ff8a3d", "#e05a4f", "#b06bf0", "#fff"];
  const rp = (a, b) => a + Math.random() * (b - a);
  let parts = [];
  for (let i = 0; i < 80; i++) {
    parts.push({ x: rp(8, W - 8), y: -rp(10, 180), vx: rp(-1.3, 1.3), vy: rp(0.4, 1.8),
      w: rp(6, 11), h: rp(5, 9), rot: rp(0, 6.28), vr: rp(-0.25, 0.25),
      col: COLS[i % COLS.length], rest: false, dead: false });
  }
  const G = 0.17, REST = 0.55, AIR = 0.994, M = 5;
  let frames = 0;
  function step() {
    frames++;
    ctx.clearRect(0, 0, W, H);
    let moving = 0;
    for (const p of parts) {
      if (!p.rest) {
        p.vy += G; p.vx *= AIR; p.x += p.vx; p.y += p.vy; p.rot += p.vr;
        const dx = p.x - cx, dy = p.y - cy, d = Math.hypot(dx, dy);
        // Studs mot ringen – men bara om biten har fart. Nästan stillastående bitar
        // får falla igenom och ut i botten i stället för att klänga kvar på kanten.
        if (d < R && d > 0.01 && (Math.abs(p.vx) + Math.abs(p.vy)) > 0.5) {
          const nx = dx / d, ny = dy / d;
          p.x = cx + nx * R; p.y = cy + ny * R;
          const vn = p.vx * nx + p.vy * ny;
          p.vx = (p.vx - 2 * vn * nx) * REST; p.vy = (p.vy - 2 * vn * ny) * REST;
          p.vr += rp(-0.2, 0.2);
        }
        if (p.x < M) { p.x = M; p.vx = Math.abs(p.vx) * REST; }          // sidokanter
        else if (p.x > W - M) { p.x = W - M; p.vx = -Math.abs(p.vx) * REST; }
        if (p.vy > 0 && p.x > btn.left - 3 && p.x < btn.right + 3 && (p.y + p.h / 2) >= btn.top && p.y < btn.top + 16) {
          p.y = btn.top - p.h / 2; p.vy = -p.vy * 0.28; p.vx *= 0.55;     // landa på Klar-knappen
          if (Math.abs(p.vy) < 0.7) { p.vy = 0; p.vx *= 0.4; if (Math.abs(p.vx) < 0.25) { p.rest = true; p.y = btn.top - p.h / 2; } }
        }
        if (p.y - 12 > H) p.dead = true; // ut i botten
        if (!p.dead) moving++;
      }
      if (!p.dead) {
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot); ctx.fillStyle = p.col;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); ctx.restore();
      }
    }
    parts = parts.filter((p) => !p.dead);
    if (parts.length && moving > 0 && frames < 900) cgRaf = requestAnimationFrame(step);
  }
  step();
}

function answer(grade) {
  if (!session || !session.current) return; // tom kö/avslutat pass → kasta inte
  if (grade === "paus") { pausaAktuelltOrd(); return; }
  const c = session.current;
  const dir = session.shownDir;
  // Statistik: räkna svar + unika kort i passet
  session.reviewCount = (session.reviewCount || 0) + 1;
  (session.cardSet || (session.cardSet = new Set())).add(c.id);
  // Snapshot för shake-to-undo (innan någon mutation): kö, SRS-poster, graded-medlemskap.
  // Tas FÖRST: allt nedan är sidoeffekter som aldrig får hindra att svaret registreras.
  const gradedKey = c.id + ":" + dir;
  const otherDir0 = dir === "f2b" ? "b2f" : "f2b";
  const k1 = srsKey(c, dir), k2 = srsKey(c, otherDir0);
  undoStack.push({
    card: c, dir, grade,
    queue: session.queue.slice(),
    gradedKey, gradedHadKey: session.graded.has(gradedKey),
    srs: [[k1, srs[k1] ? { ...srs[k1] } : null], [k2, srs[k2] ? { ...srs[k2] } : null]],
  });
  if (undoStack.length > 40) undoStack.shift();
  // Flipp-mål: distinkt ord+riktning per dag/vecka → firande vid milstolpe.
  // Statistik och firande är SIDOEFFEKTER och körs isolerat: ett fel här får aldrig
  // stoppa passet. (Buggrapport: passet fastnade på samma ord i all oändlighet –
  // kön hann aldrig shiftas, och flyOut:s try/catch svalde felet tyst.)
  try {
    const flip = recordUnitFlip(c, dir);
    if (flip) {
      if (flip.crossedWeek) showAchievement("week");
      else if (flip.dayCrossed) showAchievement("day", flip.dayCrossed);
    }
  } catch (err) { console.error("statistik/firande kastade – passet fortsätter", err); }
  // Endast första svaret per ord+riktning i sessionen räknas mot SRS.
  // Senare möten (efter felsvar) nöter ordet men ändrar inte lådan – så ett ord
  // man först bommade ligger kvar lågt och kommer oftare än ett man kunde direkt.
  const key = c.id + ":" + dir;
  if (!session.graded.has(key)) {
    try {
      gradeCard(c, dir, grade);
      session.graded.add(key);
      // Ett LYCKAT svar räknas som repetition även för andra riktningen:
      // är den introducerad och förfallen, skjut fram datumet (behåll lådan)
      // så att ett tränat ord försvinner helt från "Dags att öva".
      if (grade === "good" || grade === "easy") {
        const otherDir = dir === "f2b" ? "b2f" : "f2b";
        const oe = getEntry(c, otherDir);
        const now = Date.now();
        if (oe.box >= 1 && oe.due <= now) {
          oe.due = startOfLocalDay(now + BOX_INTERVALS[oe.box] * DAY_MS); // lokal midnatt
          saveSRS();
        }
      }
    } catch (err) { console.error("SRS-uppdatering kastade – passet fortsätter", err); }
  }
  // Köhantering inom passet (oberoende av SRS-räkningen):
  // fel → tillbaka sist; hopplöst → tillbaka snart (drilla hårt); kan/kan bra → klart
  session.queue.shift();
  if (grade === "fail") session.queue.push(c);
  else if (grade === "hard") session.queue.splice(Math.min(3, session.queue.length), 0, c);
  // Svepte man utan att flippa hann man aldrig se svaret – läs upp det, så hör man om
  // man trodde fel. Vilket svar det är beror på riktningen: i b2f är det det utländska
  // ordet (och uttalet man är där för), i f2b den svenska sidan. Nästa kort visar
  // frågesidan, så inget krockar med den vanliga autouppläsningen.
  try {
    const talLang = subjectLang(currentSubject);
    if (autoSpeak && !handsfreeActive && !card.classList.contains("flipped")) {
      // canSpeakText, inte hasVoiceFor: språket kan sakna röst i enheten men ha
      // färdiga ljudfiler – då ska ordet höras ändå.
      if (dir === "b2f" && canSpeakText(c.front, talLang)) speak(c.front, talLang);
      else if (dir === "f2b" && hasVoiceFor("sv-SE")) {
        // Svaret först, sedan nästa korts ord – annars avbryter det ena det andra.
        skipNextAutoSpeak = true;
        speak(c.back, "sv-SE", () => setTimeout(autoSpeakCurrent, 120));
      }
    }
  } catch (err) { console.error("autouppspelning kastade – passet fortsätter", err); }
  loadCard();
}

// ---- Feedback ----
// Symbol, färg och ord per betyg. Ordet är samma formulering som handsfree-kommandona,
// så svep och röst benämner utfallen likadant.
const GRADE_CUE = {
  fail: { sym: "✗", color: "#e05a4f", label: "kan inte" },
  good: { sym: "✓", color: "#5bbf72", label: "kan" },
  easy: { sym: "⇈", color: "#f4c542", label: "kan bra" },
  hard: { sym: "⇊", color: "#b06bf0", label: "hopplöst" },
  paus: { sym: "⏸", color: "#e0915a", label: "pausat" },
};

// fromHint = svepet hade redan tonat fram symbolen → bekräftelsen fortsätter från DEN
// nivån (pop-confirm) i stället för att starta om från noll. Handsfree/röst saknar
// förhandsvisning och får den vanliga pop-kurvan.
function showFeedback(grade, fromHint, withWord) {
  const cue = GRADE_CUE[grade];
  const visaOrd = withWord !== false;
  feedbackEl.classList.remove("hint");
  feedbackEl.textContent = cue.sym;
  feedbackEl.style.color = cue.color;
  feedbackEl.style.opacity = "";      // animationen äger uttrycket härifrån
  feedbackEl.style.transform = "";
  feedbackEl.classList.toggle("from-hint", !!fromHint);
  feedbackEl.classList.remove("show", "undo-show");
  void feedbackEl.offsetWidth;
  feedbackEl.classList.add("show");

  feedbackLabelEl.classList.remove("hint");
  feedbackLabelEl.style.opacity = "";
  feedbackLabelEl.style.transform = "";
  feedbackLabelEl.classList.remove("show");
  if (visaOrd) {
    feedbackLabelEl.textContent = cue.label;
    feedbackLabelEl.style.color = cue.color;
    feedbackLabelEl.classList.toggle("from-hint", !!fromHint);
    void feedbackLabelEl.offsetWidth;
    feedbackLabelEl.classList.add("show");
  } else {
    feedbackLabelEl.textContent = "";
  }
}

// Städa när pop-animationen är klar. Utan detta blir .show kvar för alltid och
// förhandsvisningen (som läser tillståndet) slutar fungera efter första svepet.
feedbackEl.addEventListener("animationend", () => {
  feedbackEl.classList.remove("show", "undo-show", "from-hint", "hint");
  feedbackEl.style.opacity = "";
  feedbackEl.style.transform = "";
});
feedbackLabelEl.addEventListener("animationend", () => {
  feedbackLabelEl.classList.remove("show", "from-hint", "hint");
  feedbackLabelEl.style.opacity = "";
  feedbackLabelEl.style.transform = "";
  feedbackLabelEl.textContent = "";
});

// Förhandsvisning under svepet: samma symbol och ord som bekräftelsen, men nedtonade
// och följsamma med draget. Ligger mitt på kortet, där blicken redan är – till skillnad
// från de gamla tipsen i sidfoten, som satt utanför kortet och aldrig lästes.
// Ordet är till för den som tvekar. Sveper man beslutsamt räcker symbolen, och då är
// ordet bara brus mitt på kortet. Det tonas därför in först när samma riktning hållits
// i WORD_DELAY ms – ett snabbt svep hinner släppa långt innan dess.
// MÅSTE vara en timer: pointermove slutar fyra när fingret står still, och att stanna
// är just vad "tveka" oftast betyder. En koll vid varje rörelse hade aldrig löst ut.
const WORD_DELAY = 400;
let hintGrade = null, hintProg = 0, wordTimer = null, wordOn = false;

function paintSwipeHint() {
  if (!hintGrade) return;
  const cue = GRADE_CUE[hintGrade];
  const ready = hintProg >= 1;
  const op = ready ? 0.85 : 0.6 * hintProg;
  const scale = ready ? 1.05 : 0.62 + 0.38 * hintProg;
  feedbackEl.textContent = cue.sym;
  feedbackEl.style.color = cue.color;
  feedbackEl.classList.add("hint");
  feedbackEl.style.opacity = op;
  feedbackEl.style.transform = `translate(-50%, -50%) scale(${scale})`;
  // Etiketten ritas alltid, men är genomskinlig tills väntetiden gått → mjuk intoning
  feedbackLabelEl.textContent = cue.label;
  feedbackLabelEl.style.color = cue.color;
  feedbackLabelEl.classList.add("hint");
  feedbackLabelEl.style.opacity = wordOn ? op : 0;
  feedbackLabelEl.style.transform = `translate(-50%, -50%) scale(${scale}) translateY(58px)`;
}

function showSwipeHint(grade, prog) {
  if (grade !== hintGrade) {          // ny riktning → börja om räkningen
    hintGrade = grade;
    wordOn = false;
    clearTimeout(wordTimer);
    wordTimer = setTimeout(() => {
      if (!dragging || hintGrade !== grade) return;  // släppt eller bytt håll under tiden
      wordOn = true;
      paintSwipeHint();
    }, WORD_DELAY);
  }
  hintProg = prog;
  paintSwipeHint();
}

function clearSwipeHint() {
  clearTimeout(wordTimer);
  hintGrade = null; hintProg = 0; wordOn = false;
  feedbackEl.classList.remove("hint");
  feedbackEl.style.opacity = "";
  feedbackEl.style.transform = "";
  feedbackLabelEl.classList.remove("hint");
  feedbackLabelEl.style.opacity = "";
  feedbackLabelEl.style.transform = "";
  feedbackLabelEl.textContent = "";
}

// =========================================================================
//  Shake-to-undo – skaka telefonen för att ångra senaste svaret
// =========================================================================
// quick = utlöst från ångra-knappen (medvetet tryck) → ingen paus, snabb inglidning.
// Utan flaggan (skakning, röst, Klar-skärmen) behålls den långsamma varianten.
// Pausa ordet som visas och gå vidare. Samma ångra-snapshot som ett svar, så ett
// felsvep går att ta tillbaka – det är lätt gjort när man går. SRS rörs inte alls.
function pausaAktuelltOrd() {
  const c = session.current;
  undoStack.push({ card: c, dir: session.shownDir, grade: "paus", pausad: true,
                   queue: session.queue.slice(),
                   gradedKey: c.id + ":" + session.shownDir,
                   gradedHadKey: session.graded.has(c.id + ":" + session.shownDir),
                   srs: [] });   // tomt: pausen ändrar ingen inlärning
  if (undoStack.length > 40) undoStack.shift();
  setOrdPausat(c, true);
  track("ordpaus-pa/svep");
  session.queue = session.queue.filter((x) => x.id !== c.id);
  updateUndoBtn();
  loadCard();
}

function undoLastAnswer(quick) {
  if (!session || animating) return false;
  const snap = undoStack.pop();
  if (!snap) return false;
  updateUndoBtn(); // tömdes stacken ska knappen bort direkt, inte om 1,5 s
  // Ett ångrat PAUS-svep ska också släppa ordet fritt igen, annars ligger det kvar
  // tyst trots att kortet kommer tillbaka i kön.
  if (snap.pausad) setOrdPausat(snap.card, false);
  // Återställ SRS-poster (radera de som inte fanns före svaret)
  snap.srs.forEach(([k, v]) => { if (v === null) delete srs[k]; else srs[k] = v; });
  saveSRS();
  // Återställ in-session "graded"-medlemskap
  if (!snap.gradedHadKey) session.graded.delete(snap.gradedKey);
  // Återställ kön (kopian hade det ångrade kortet först) och visa samma kort + riktning
  session.queue = snap.queue.slice();
  showUndoFeedback(quick);
  loadCard(snap.dir);
  // Kortet glider tillbaka in från samma håll det lämnade (omvänd fly-out)
  const inClass = { good: "in-right", easy: "in-up", hard: "in-down", paus: "in-down", fail: "in-left" }[snap.grade] || "in-up";
  card.classList.remove("emerge", "in-right", "in-left", "in-up", "in-down", "undo-quick");
  card.classList.toggle("undo-quick", !!quick);
  void card.offsetWidth;
  animating = true;
  card.classList.add(inClass);
  // Långsam: 0,7s paus + 0,7s inglidning = 1,4s. Snabb: 0,34s utan paus.
  // Lite buffert i båda fallen innan vi släpper interaktionen.
  setTimeout(() => {
    card.classList.remove(inClass, "undo-quick");
    animating = false;
    // Settlat läge efter ångra-inglidningen: visa rätt kort-knappar igen. loadCard:s
    // showSpeakSoon-timer hann köra medan animating var true (→ guarden dolde klustret),
    // så utan detta saknas t.ex. glödlampan på svenska sidan efter en skak-ångra.
    updateCardActions();
  }, quick ? 400 : 1450);
  return true;
}

function showUndoFeedback(quick) {
  clearSwipeHint();
  feedbackLabelEl.classList.remove("show", "from-hint");
  feedbackLabelEl.textContent = "";
  feedbackEl.classList.remove("from-hint");
  feedbackEl.textContent = "↩️";
  feedbackEl.style.color = "#5b8cff";
  feedbackEl.classList.remove("show", "undo-show", "undo-quick");
  feedbackEl.classList.toggle("undo-quick", !!quick);
  void feedbackEl.offsetWidth;
  feedbackEl.classList.add("undo-show");
}

let motionReqDone = false;
let motionListening = false;
function enableShake() {
  if (motionListening) return;
  window.addEventListener("devicemotion", onMotion);
  motionListening = true;
}
function requestMotionPermissionOnce() {
  if (motionReqDone) { enableShake(); return; }
  motionReqDone = true;
  const DME = window.DeviceMotionEvent;
  if (DME && typeof DME.requestPermission === "function") {
    DME.requestPermission().then((res) => { if (res === "granted") enableShake(); }).catch(() => {});
  } else {
    enableShake(); // äldre iOS / Android: inget tillstånd krävs
  }
}

let shakeLast = { x: 0, y: 0, z: 0, t: 0 };
let lastShakeTrigger = 0;
const SHAKE_THRESHOLD = 1800; // empiriskt; högt så vanlig gång/rörelse inte triggar – kräver medvetet kraftig skak
function onMotion(e) {
  // Skaka för att ångra fungerar både under passet och på Klar-skärmen (sista svaret).
  if (activeScreen !== "training" && activeScreen !== "congrats") return;
  const a = e.accelerationIncludingGravity;
  if (!a) return;
  const t = Date.now();
  if (t - shakeLast.t < 100) return;
  const dt = (t - shakeLast.t) || 1;
  const speed = Math.abs((a.x || 0) + (a.y || 0) + (a.z || 0) - shakeLast.x - shakeLast.y - shakeLast.z) / dt * 10000;
  shakeLast = { x: a.x || 0, y: a.y || 0, z: a.z || 0, t };
  if (speed > SHAKE_THRESHOLD && t - lastShakeTrigger > 1200) {
    lastShakeTrigger = t;
    if (activeScreen === "congrats") { track("angra/skak"); undoFromCongrats(); }
    else { track("angra/skak"); undoLastAnswer(); }
  }
}

// =========================================================================
//  Uttal (Web Speech API)
// =========================================================================
const speakBtn = $("speak-btn"); // 🔊 uppe till höger (utländska sidan)
const hintBtn = $("hint-btn");   // 💡 nere till höger (svenska sidan m. minnesregel)
const moreBtn = $("menu-tab");   // MENY-fliken i kortets nederkant → fjädermeny
function hideCardActions(){ moreBtn.classList.add("hidden"); speakBtn.classList.add("hidden"); hintBtn.classList.add("hidden"); }

// Autoläge: läs upp automatiskt varje gång den utländska sidan visas
const AUTO_SPEAK_KEY = "flippa-autospeak";
// Default PÅ på ny enhet (saknad nyckel). Ett uttryckligt val att stänga av ("0") respekteras.
let autoSpeak = localStorage.getItem(AUTO_SPEAK_KEY) !== "0";
function saveAutoSpeak() { lsSet(AUTO_SPEAK_KEY, autoSpeak ? "1" : "0"); }

// ---- Ljudsession -----------------------------------------------------------
// iOS tystar talsyntesen när ringreglaget står på ljudlöst: både autouppläsningen
// och högtalarknappen blir stumma, oavsett volym. LjudFILER (<audio>) slipper undan,
// talsyntesen gör det inte – så rumänska och spanska drabbades men persiskan inte.
// navigator.audioSession (Safari 17+) låter sidan säga att ljudet är medieuppspelning,
// och då spelas det även på ljudlöst. Utvärderat på Toms konto v437, påslaget för
// alla (gäster inräknade) i v438.
//
// OBS: "playback" är ICKE-MIXANDE – musik eller podd i bakgrunden stoppas. Därför
// sätts sessionen LAT, först när appen faktiskt ska låta: den som kör med
// autouppläsning av och aldrig rör högtalaren stör inte sin musik.
//
// Finns API:t inte (allt utom Safari 17+) händer ingenting – appen beter sig som förut.
function sattLjudsession() {
  if (!navigator.audioSession) return;
  try { if (navigator.audioSession.type !== "playback") navigator.audioSession.type = "playback"; }
  catch (_) {}
}

// iOS låser talsyntesen tills speak() körts i en användargest. Ett tyst (volume:0)
// uttalande i gesten låser upp den – annars blockeras första autouppspelningen, som
// vid svep triggas i en fördröjd callback (flyOut → answer) utanför gesten. Kalla vid
// passtart (klick-gesten) så första kortets uppläsning funkar även om man sveper direkt.
function unlockSpeech() {
  sattLjudsession();   // i gesten: iOS tar emot sessionsbytet bäst där
  if (!("speechSynthesis" in window)) return;
  try { const u = new SpeechSynthesisUtterance(" "); u.volume = 0; speechSynthesis.speak(u); } catch (_) {}
}

// Text inom HAKPARENTESER läses aldrig upp. Där lägger man sådant som ska SYNAS på
// kortet men inte höras – typiskt genus: "sil' [f]" visas men uttalas "sil'".
// Parenteser lämnas i fred (de bär ofta riktigt innehåll, t.ex. "(qc)"), MED ett
// undantag: en parentes som bara innehåller en genusmarkör – "(f)", "(m/f)", "(n.)" –
// eftersom appens egen AI-prompt genererar den formen och den lästes upp som "eff".
// Gäller alla vägar genom speak(): kortets fram- och baksida, handsfree och minnesregeln.
function speakable(text) {
  return String(text || "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\((?:[mfn](?:\s*[\/.,]+\s*[mfn])*)\.?\)/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// ---- Förgenererat uttal ------------------------------------------------
// Web Speech saknar röst för flera språk – persiska finns t.ex. inte på iPhone.
// För dem ligger färdiga ljudfiler i repot: audio/<språk>/<hash>.mp3, och
// audio/<språk>/index.json mappar ordet till sitt filnamn. Kartan hämtas en gång
// per språk och ämne; saknas den beter sig appen som förut.
const audioMaps = {};   // "fa" -> {ord: hash} · null = hämtad men finns inte
const audioMapTid = {}; // "fa" -> när listan hämtades
// Nya uttalsfiler läggs upp automatiskt var 15:e minut (se .github/workflows/
// persiskt-uttal.yml), så listan blir gammal medan appen står öppen. Hämtades den
// en enda gång per sidladdning trodde en PWA som legat i bakgrunden i timmar att
// nya ord saknade uttal – högtalaren dök aldrig upp förrän man tvångsstängde appen.
// Tio minuter matchar Pages egen max-age: ett omhämtningsförsök som kommer tidigare
// än så serveras ändå ur webbläsarens cache, alltså gratis.
const AUDIO_KARTA_FRISK_MS = 10 * 60 * 1000;
function audioBase(lang) { return String(lang || "").split("-")[0].toLowerCase(); }
function loadAudioMap(lang) {
  const b = audioBase(lang);
  if (!b) return;
  const fardig = audioMaps[b] !== undefined && audioMaps[b] !== null;
  if (b in audioMaps && (!fardig || Date.now() - (audioMapTid[b] || 0) < AUDIO_KARTA_FRISK_MS)) return;
  if (!fardig) audioMaps[b] = null;
  audioMapTid[b] = Date.now();
  // Versionen i frågan gör att ett nytt bygge alltid får en färsk lista, oavsett
  // vad webbläsaren och CDN:en har sparat.
  fetch(`audio/${b}/index.json?v=${APP_VERSION}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      if (!j || !j.words) return;
      audioMaps[b] = j.words;
      updateCardActions(); updateAutospeakRow(); uppdateraModalHogtalare(); // knappen kan dyka upp nu
    })
    .catch(() => {});
}
function hasAudioFor(lang) { return !!audioMaps[audioBase(lang)]; }
// En öppen redigeringsdialog ritas inte om när listan kommer in – högtalaren där
// får i stället visas på plats.
function uppdateraModalHogtalare() {
  const sb = document.getElementById("m-speak"), fr = document.getElementById("m-front");
  if (!sb || !fr || !currentSubject) return;
  sb.classList.toggle("hidden", !canSpeakText(fr.value.trim(), subjectLang(currentSubject)));
}
function audioUrlFor(text, lang) {
  const b = audioBase(lang), m = audioMaps[b];
  if (!m) return "";
  const h = m[String(text || "").trim()] || m[speakable(text).trim()];
  return h ? `audio/${b}/${h}.mp3` : "";
}
// Appen kan låta ordet höras – via enhetens röst ELLER en färdig fil.
// canSpeak() svarar för SPRÅKET (räcker för att visa autouppläsnings-raden), medan
// canSpeakText() svarar för ETT ord. Skillnaden syns i språk som bara har filer: där
// har vissa ord ljud och andra inte, och en högtalarknapp som inte låter är sämre än
// ingen knapp alls.
function canSpeak(lang) { return hasVoiceFor(lang) || hasAudioFor(lang); }
function canSpeakText(text, lang) { return hasVoiceFor(lang) || !!audioUrlFor(text, lang); }
// Ett enda Audio-element återanvänds: iOS släpper igenom uppspelning på ett element
// som en gång startats i ett användartryck, vilket gör att autouppläsningen funkar
// resten av passet.
let fileAudio = null;
function playAudioFile(url, onEnd) {
  if (!fileAudio) fileAudio = new Audio();
  fileAudio.onended = onEnd || null;
  fileAudio.src = url;
  const p = fileAudio.play();
  if (p && p.catch) p.catch(() => { if (onEnd) onEnd(); });
}

// koa = lägg efter det som redan talas i stället för att avbryta det. Används av
// dubbeltappet: ordet hinner börja på första tappet, och böjningen ska glida på efter
// utan omstart. Allt annat avbryter som förut.
function speak(text, lang, onEnd, koa) {
  sattLjudsession();   // även högtalarknapp/långtryck, som inte går via unlockSpeech
  const talat = speakable(text);
  if (!talat) { if (onEnd) setTimeout(onEnd, 0); return; }
  // Finns ordet som färdig fil vinner den: enheten kanske saknar röst för språket,
  // och filen låter dessutom likadant på alla enheter.
  const url = audioUrlFor(text, lang);
  if (url) {
    // Samma villkor som nedan: avbryt bara om något faktiskt talar.
    if (!koa && "speechSynthesis" in window && (speechSynthesis.speaking || speechSynthesis.pending)) {
      speechSynthesis.cancel();
    }
    playAudioFile(url, onEnd);
    return;
  }
  if (!("speechSynthesis" in window)) { if (onEnd) setTimeout(onEnd, 0); return; }
  const u = new SpeechSynthesisUtterance(talat);
  if (lang) {
    u.lang = lang;
    const voices = speechSynthesis.getVoices();
    const v = voices.find((x) => x.lang === lang) ||
              voices.find((x) => x.lang.replace("_", "-").startsWith(lang.slice(0, 2)));
    if (v) u.voice = v;
  }
  if (onEnd) u.onend = onEnd;
  // Avbryt BARA när något faktiskt låter. cancel() river ned ljudsessionen på iOS, och
  // en uppläsning som startar i samma andetag får början avhuggen ("âine" i stället för
  // "pâine"). Autouppläsningen körde cancel() varje gång, alltså även när det inte fanns
  // något att avbryta – därför klipptes nästan varje ord.
  if (!koa && (speechSynthesis.speaking || speechSynthesis.pending)) {
    speechSynthesis.cancel();
    // Måste ändå avbrytas ibland (man sveper vidare mitt i ett ord). Då får sessionen
    // hämta andan först; 120 ms är knappt märkbart men räcker för att inledningen
    // ska komma med.
    setTimeout(() => speechSynthesis.speak(u), 120);
    return;
  }
  speechSynthesis.speak(u);
}

// Är den utländska sidan (front-fältet) synlig just nu?
function foreignVisible() {
  if (!session || !session.current) return false;
  const flipped = card.classList.contains("flipped");
  return session.shownDir === "f2b" ? !flipped : flipped;
}

// Finns en röst för språket på den här enheten? (okänt = visa hellre)
function hasVoiceFor(lang) {
  if (!lang || !("speechSynthesis" in window)) return false;
  const voices = speechSynthesis.getVoices();
  if (!voices.length) return true; // röstlistan ej laddad än
  const p = lang.slice(0, 2);
  return voices.some((v) => v.lang.replace("_", "-").slice(0, 2) === p);
}

function updateSpeakBtn() { updateCardActions(); } // alias – klustret sköter allt

// Dölj klustret direkt och visa det först när animationen (flipp/emerge) är klar.
// Sätts när svaret precis lästs upp (svep utan flipp). Nästa kort visar i f2b det
// utländska ordet direkt, och dess autouppläsning skulle annars AVBRYTA svaret 300 ms
// in – det var därför den svenska uppläsningen aldrig hördes.
let skipNextAutoSpeak = false;
// Läser upp det utländska ordet på kortet som visas just nu, om autoläget är på och
// ordet går att höra. Bryts ut för att kunna köras både direkt (vanligt kortbyte) och
// fördröjt (efter att svaret lästs upp).
function autoSpeakCurrent() {
  if (!autoSpeak || handsfreeActive || activeScreen !== "training") return;
  if (!session || !session.current || !foreignVisible()) return;
  const lang = subjectLang(currentSubject);
  if (canSpeakText(session.current.front, lang)) speak(session.current.front, lang);
}
let speakSoonTimer = null;
function showSpeakSoon(delay) {
  hideCardActions();
  closeFan();
  // Två snabba flippar (dubbeltapp) schemalade förut två avslöjningar som talade
  // över varandra. Bara den sista gäller.
  if (speakSoonTimer) clearTimeout(speakSoonTimer);
  speakSoonTimer = setTimeout(() => {
    speakSoonTimer = null;
    updateCardActions();
    const hoppaOver = skipNextAutoSpeak;   // svaret läses upp – frågan kommer efter det
    skipNextAutoSpeak = false;
    if (!hoppaOver) autoSpeakCurrent();
  }, delay);
}

// Stacken speglar antal kort kvar UNDER det aktiva: 2+ → två, 1 → ett, sista → inga
const cardStack = document.querySelector(".card-stack");
function updateStack() {
  const under = session ? Math.max(0, session.queue.length - 1) : 0;
  const n = under >= 2 ? 2 : under;
  cardStack.classList.toggle("stack-2", n === 2);
  cardStack.classList.toggle("stack-1", n === 1);
  cardStack.classList.toggle("stack-0", n === 0);
}

// Högtalaren på kortet: ett tryck = läs upp en gång (tryck flera ggr för att höra igen)
function speakCurrent() {
  if (session && session.current) speak(session.current.front, subjectLang(currentSubject));
}
// Böjningen på det kort som visas – tom när ämnet har flaggan av. Används av både
// dubbeltapp-uppläsningen och AI-kontext. Den automatiska uppläsningen och handsfree
// går via speak(c.front, ...) och rör den aldrig.
function currentCardForm() {
  const c = session && session.current;
  return (currentSubject && currentSubject.forms && c && c.form) ? c.form : "";
}


// Direkt Google-sökning i AI-läge (udm=50) på det utländska ordet, öppnas i webview.
// (Anropas från "Slå upp" i kortets …-meny. openExplore finns kvar oförändrad.)
// form (valfri) = kortets böjning. Är den ifylld ber kontextfrågan om HELA paradigmet
// plus förklaringen till formerna – klammern på kortet visar bara de former man inte
// kan gissa sig till, och vid uppslag vill man se resten också. Minnesregel-prompten
// är en annan sak och rör inte böjningen.
function googleAiExploreUrl(term, form) {
  const label = subjectLang(currentSubject) ? langLabel(subjectLang(currentSubject)).toLowerCase() : "";
  const onLang = label ? ` på ${label}` : "";
  const bojning = form
    ? ` Ordet böjs "${form}" – ge mig alla former, berätta varför formerna ser ut så, och går mönstret igen på andra ord?`
    : "";
  const q = `Kan du berätta om "${term}"${onLang} - vad är etymologin och vilka andra närliggande ord finns och vad är skillnaden?${bojning} Kan du illustrera med foton/bilder?`;
  return `https://www.google.com/search?udm=50&q=${encodeURIComponent(q)}`;
}
function googleAiExplore(term) { return window.open(googleAiExploreUrl(term), "_blank"); }

// Google bildsökning (udm=2) på det utländska ordet – ren bildträff, inget prompt-krafs.
function googleImageSearchUrl(term) { return `https://www.google.com/search?udm=2&q=${encodeURIComponent(term)}`; }
function googleImageSearch(term) { return window.open(googleImageSearchUrl(term), "_blank"); }

// =========================================================================
//  Utforska ordet – betydelse (Wikipedia → Wiktionary) + bilder (Commons)
//  Allt nyckellöst och CORS-öppet, direkt från klienten. Stör inte passet.
// =========================================================================
const IMG_PER_PAGE = 9;

function wikiLang() {
  return (subjectLang(currentSubject) || "en").slice(0, 2).toLowerCase();
}

// Nivå 1-lemmatisering: ta bort inledande artikel så man söker på grundordet
// ("La tempesta" → "tempesta"). Hanterar även eliderade former ("l'acqua" → "acqua").
const ARTICLES = {
  it: ["il", "lo", "la", "i", "gli", "le", "un", "uno", "una"],
  fr: ["le", "la", "les", "un", "une", "des"],
  es: ["el", "la", "los", "las", "un", "una", "unos", "unas"],
  de: ["der", "die", "das", "den", "dem", "des", "ein", "eine", "einen", "einem", "eines", "einer"],
  en: ["the", "a", "an"],
  pt: ["o", "a", "os", "as", "um", "uma", "uns", "umas"],
};
const ELISIONS = { it: ["l", "un", "d", "dell", "all", "nell", "sull"], fr: ["l", "d", "j", "qu", "n", "s", "t", "m"], es: [], en: [] };

function stripArticle(term, lang) {
  let t = (term || "").trim();
  // Eliderad artikel först: "l'acqua", "un'amica", "d'arte" → ta bort prefixet före apostrofen
  const elide = ELISIONS[lang] || [];
  t = t.replace(/^([a-zàâäéèêëïîôöùûüçñ]{1,4})['’]\s*/i, (m, p) => elide.includes(p.toLowerCase()) ? "" : m);
  // Hel inledande artikel + mellanslag: "La tempesta" → "tempesta" (men inte om hela ordet ÄR artikeln)
  const arts = ARTICLES[lang] || [];
  const parts = t.split(/\s+/);
  if (parts.length > 1 && arts.includes(parts[0].toLowerCase())) t = parts.slice(1).join(" ");
  return t.trim() || (term || "").trim();
}

// Wikipedia-sammanfattning (ren text); saknas artikel → Wiktionary-definition.
async function fetchMeaning(lang, term) {
  try {
    const r = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(term)}`);
    if (r.ok) {
      const j = await r.json();
      if (j.extract && j.type !== "disambiguation") {
        return { source: "Wikipedia", text: j.extract, url: j.content_urls && j.content_urls.desktop && j.content_urls.desktop.page };
      }
    }
  } catch (_) {}
  try {
    const r = await fetch(`https://${lang}.wiktionary.org/w/api.php?action=query&prop=extracts&explaintext=1&redirects=1&titles=${encodeURIComponent(term)}&format=json&origin=*`);
    const j = await r.json();
    const pages = (j.query && j.query.pages) || {};
    const p = Object.values(pages)[0];
    if (p && p.extract) {
      const text = p.extract.replace(/\n{3,}/g, "\n\n").trim().slice(0, 700);
      return { source: "Wiktionary", text, url: `https://${lang}.wiktionary.org/wiki/${encodeURIComponent(term)}` };
    }
  } catch (_) {}
  return null;
}

// Bildsök på Wikimedia Commons (filnamnrymd), thumbnails + offset för "ladda fler".
async function fetchCommonsImages(term, offset) {
  const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(term)}&gsrnamespace=6&gsrlimit=${IMG_PER_PAGE}&gsroffset=${offset}&prop=imageinfo&iiprop=url&iiurlwidth=240&format=json&origin=*`;
  const j = await (await fetch(url)).json();
  const pages = (j.query && j.query.pages) ? Object.values(j.query.pages) : [];
  return pages
    .sort((a, b) => (a.index || 0) - (b.index || 0))
    .map((p) => p.imageinfo && p.imageinfo[0])
    .filter((ii) => ii && ii.thumburl)
    .map((ii) => ({ thumb: ii.thumburl, full: ii.url }));
}

function openExplore(term, onClose) {
  const lang = wikiLang();
  const initial = stripArticle(term, lang); // sök på grundordet (utan artikel)
  const m = openModal(`
    <div class="sheet-grip" aria-hidden="true"></div>
    <div class="modal-head"><h3>Utforska</h3></div>
    <div class="xpl-search">
      <input type="text" id="xpl-q" value="${esc(initial)}" autocomplete="off" autocapitalize="none" autocorrect="off" />
      <button class="xpl-go" id="xpl-go" title="Sök om" aria-label="Sök om">🔄</button>
    </div>
    <div class="xpl-sec">BETYDELSE</div>
    <div class="xpl-meaning" id="xpl-meaning"></div>
    <div class="xpl-sec">BILDER</div>
    <div class="xpl-imgs" id="xpl-imgs"></div>
    <button class="xpl-more hidden" id="xpl-more">Ladda fler bilder</button>
    <button class="xpl-google" id="xpl-google">🔎 Öppna på Google</button>
    <div class="modal-actions"><button class="btn-primary" id="m-ok">Stäng</button></div>`, onClose);
  m.querySelector("#m-ok").onclick = closeModal;
  enableSheetDismiss(m); // svep ner kraftigt (från toppen) för att stänga

  const meaningEl = m.querySelector("#xpl-meaning");
  const imgsEl = m.querySelector("#xpl-imgs");
  const moreBtn = m.querySelector("#xpl-more");
  const qInput = m.querySelector("#xpl-q");
  let imgOffset = 0;

  const loadMeaning = async (q) => {
    meaningEl.innerHTML = `<span class="xpl-muted">Laddar…</span>`;
    const r = await fetchMeaning(lang, q);
    if (!r) { meaningEl.innerHTML = `<span class="xpl-muted">Ingen betydelse hittades. Prova Google nedan.</span>`; return; }
    meaningEl.innerHTML = `<span class="xpl-src">${esc(r.source)}</span><span class="xpl-body">${esc(r.text)}</span>`;
  };

  const loadImages = async (q, append) => {
    if (!append) { imgsEl.innerHTML = `<span class="xpl-muted">Laddar bilder…</span>`; imgOffset = 0; }
    let imgs = [];
    try { imgs = await fetchCommonsImages(q, imgOffset); } catch (_) {}
    if (!append) imgsEl.innerHTML = "";
    if (!append && !imgs.length) { imgsEl.innerHTML = `<span class="xpl-muted">Inga bilder hittades.</span>`; moreBtn.classList.add("hidden"); return; }
    imgs.forEach((im) => {
      const el = document.createElement("img");
      el.src = im.thumb; el.loading = "lazy";
      el.onclick = () => window.open(im.full, "_blank");
      imgsEl.appendChild(el);
    });
    imgOffset += IMG_PER_PAGE;
    moreBtn.classList.toggle("hidden", imgs.length < IMG_PER_PAGE);
  };

  const run = (q) => { const t = (q || "").trim(); if (!t) return; loadMeaning(t); loadImages(t, false); };

  m.querySelector("#xpl-go").onclick = () => run(qInput.value);
  qInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); run(qInput.value); } });
  moreBtn.onclick = () => loadImages(qInput.value.trim(), true);
  m.querySelector("#xpl-google").onclick = () => window.open(`https://www.google.com/search?q=${encodeURIComponent(qInput.value.trim() + " meaning")}`, "_blank");

  run(initial);
}

// Glödlampan: visas på prompt-sidan när man kör Från svenska (b2f) och kortet har en
// minnesregel. Tryck → visar BARA regeln (ledtråd) utan att avslöja svaret.
function updateHintBtn() { updateCardActions(); } // alias – klustret sköter allt

// Toggle "Automatisk uppläsning" längst ner – styr autoSpeak
const autospeakRow = $("autospeak-row");
const autospeakToggle = $("autospeak-toggle");
autospeakToggle.checked = autoSpeak;
autospeakToggle.addEventListener("change", () => {
  autoSpeak = autospeakToggle.checked;
  saveAutoSpeak();
});
// Visa toggeln bara om ämnet har en röst på enheten
function updateAutospeakRow() {
  // Dölj i handsfree – appen läser ju upp ändå, så toggeln är överflödig där.
  autospeakRow.classList.toggle("hidden", handsfreeActive || !canSpeak(subjectLang(currentSubject)));
}

// Förladda röstlistan (laddas asynkront i vissa webbläsare)
if ("speechSynthesis" in window) {
  speechSynthesis.getVoices();
  speechSynthesis.onvoiceschanged = () => { speechSynthesis.getVoices(); updateSpeakBtn(); };
}

// ---- Handlingskluster i nederkant: kontextuell (🔊/💡) + ⋯-fjädermeny ----
// Fjäderns element skapas en gång och läggs i card-stack (samma koordinatsystem).
const fanScrim = document.createElement("div"); fanScrim.className = "fan-scrim"; cardStack.appendChild(fanScrim);
// Halvcirkeln ritas som SVG-båge (bara kurvan – ingen diameter-linje) med en mjuk
// radiell gradient-glow som fyllning (som i prototypen), inte en platt enfärg.
const SVGNS = "http://www.w3.org/2000/svg";
const fanBg = document.createElementNS(SVGNS, "svg"); fanBg.setAttribute("class", "fan-bg");
// Centrerad ELLIPS (objectBoundingBox → glowen sträcks till kupolens 2:1-form, som
// prototypens closest-side utan "circle") – mjukare/mindre stel än en äkta cirkel.
fanBg.innerHTML =
  '<defs><radialGradient id="fan-grad" cx="50%" cy="50%" r="55%">' +
  '<stop offset="0%" stop-color="#5b8cff" stop-opacity="0.20"/>' +
  '<stop offset="72%" stop-color="#5b8cff" stop-opacity="0.06"/>' +
  '<stop offset="100%" stop-color="#5b8cff" stop-opacity="0"/>' +
  '</radialGradient></defs>' +
  '<path fill="url(#fan-grad)" stroke="rgba(91,140,255,0.34)" stroke-width="1"/>';
const fanArc = fanBg.querySelector("path");
cardStack.appendChild(fanBg);
// Ordning vänster→höger i bågen: Bildsök (vänster) … Slå upp (höger). Inga dubbletter
// av Lyssna/Ledtråd – de bor i den kontextuella knappen bredvid ⋯.
// Stiliserade linjeikoner (samma som gamla ⋯-menyn) för Slå upp/Bildsök – inte färgemoji.
const FAN_SVG_GLOBE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.9 5.7 3.9 9s-1.4 6.4-3.9 9c-2.5-2.6-3.9-5.7-3.9-9s1.4-6.4 3.9-9z"/></svg>';
const FAN_SVG_IMAGE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>';
const FAN_SVG_EDIT = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L18.5 9.5a2 2 0 0 0-3-3L5 17z"/><line x1="14" y1="7" x2="17" y2="10"/></svg>';
// AI-stjärnor (fylld, vit via currentColor) för "AI-kontext" (öppnar Googles AI-läge).
// Claude/ChatGPT-märkena. Låg tidigare inline i openAddDialog; nu en definition som
// delas av Lägg till ord-dialogen och minnesregel-menyn.
// Ikoner ritar olika mycket inuti sin 24-ruta: ChatGPT-flätan fyller den helt (24,0
// enheter) medan kopiera-ikonen bara är 18,0. I samma lista blir det spretigt trots
// att boxarna är lika stora. scaleIcon() skalar innehållet kring mitten så att den
// synliga ytan – inte rutan – blir lika stor. Måttet är uppmätt med getBBox().
const ICON_TARGET = 20;   // önskad bläckyta i viewBox-enheter (genomsnitt av bredd/höjd)
// naturlig = uppmätt genomsnitt av bläckytans bredd och höjd (getBBox).
function scaleIcon(svg, naturlig) {
  const k = (ICON_TARGET / naturlig).toFixed(3);
  return svg.replace(/(<svg[^>]*>)([\s\S]*)(<\/svg>)/,
    (_, start, inner, slut) =>
      `${start}<g transform="translate(12 12) scale(${k}) translate(-12 -12)">${inner}</g>${slut}`);
}

// Claudes solburst: elva avsmalnande strålar. Stiliserad, men bär märkets karaktär –
// den gamla versionen var åtta raka streck och läste som ett asterisk-tecken.
const AI_LOGO_CLAUDE = scaleIcon('<svg class="ai-logo" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12.00 11.40L13.10 2.15A1.10 1.10 0 0 1 10.90 2.15ZM12.32 11.50L18.25 4.31A1.10 1.10 0 0 1 16.40 3.12ZM12.55 11.75L21.42 8.91A1.10 1.10 0 0 1 20.50 6.91ZM12.59 12.09L21.59 14.49A1.10 1.10 0 0 1 21.91 12.31ZM12.45 12.39L18.72 19.28A1.10 1.10 0 0 1 20.16 17.62ZM12.17 12.58L13.72 21.76A1.10 1.10 0 0 1 15.83 21.14ZM11.83 12.58L8.17 21.14A1.10 1.10 0 0 1 10.28 21.76ZM11.55 12.39L3.84 17.62A1.10 1.10 0 0 1 5.28 19.28ZM11.41 12.09L2.09 12.31A1.10 1.10 0 0 1 2.41 14.49ZM11.45 11.75L3.50 6.91A1.10 1.10 0 0 1 2.58 8.91ZM11.68 11.50L7.60 3.12A1.10 1.10 0 0 1 5.75 4.31Z"/></svg>', 19.7);
// OpenAI-market i sin riktiga form. Den gamla ikonen var en kubkontur och hade inget
// med logotypen att gora – flatan ar det som gor den igenkannbar.
const AI_LOGO_GPT = scaleIcon('<svg class="ai-logo" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.08524.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>', 23.9);
const AI_STARS_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><g transform="translate(12 11.5) scale(1.2) translate(-12 -11.5)"><path d="M10 5 L11.7 10.3 L17 12 L11.7 13.7 L10 19 L8.3 13.7 L3 12 L8.3 10.3 Z"/><path d="M18 4 L18.8 6.2 L21 7 L18.8 7.8 L18 10 L17.2 7.8 L15 7 L17.2 6.2 Z"/></g></svg>';
// Samma geometri som lektionspausens IC_PAUSE, i fjäderns storlek: paussymbolen
// ska betyda samma sak överallt i appen. Fylld, till skillnad från de stroke-ritade
// grannarna – ett pausmärke läses sämre som kontur.
const FAN_SVG_PAUSE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><rect x="7" y="5" width="3.6" height="14" rx="1.4"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.4"/></svg>';

const FAN_ITEMS = [
  { key: "image",  ic: FAN_SVG_IMAGE, label: "Bildsök" },
  { key: "edit",   ic: FAN_SVG_EDIT,  label: "Redigera" },
  { key: "star",   ic: "☆",           label: "Stjärna" },
  { key: "lookup", ic: AI_STARS_SVG,  label: "AI-kontext" },
];
const fanOpts = FAN_ITEMS.map((it, i) => {
  const el = document.createElement("div"); el.className = "fan-opt"; el.dataset.key = it.key;
  el.innerHTML = `<span class="ic">${it.ic}</span>${it.label}`;
  el.addEventListener("click", (e) => { e.stopPropagation(); if (fanTapMode) selectFan(i, "tapp"); });
  cardStack.appendChild(el); return el;
});

const FAN_SPAN = 156;
function fanAngles(n){ const s = -FAN_SPAN/2; return Array.from({length:n}, (_,i)=> n===1?0 : s + FAN_SPAN*i/(n-1)); }
function fanRadius(n){ if(n<2) return 112; const g = FAN_SPAN/(n-1); return Math.max(104, Math.min(140, 84/(2*Math.sin(g/2*Math.PI/180)))); }

let fanOpen = false, fanMoved = false, fanHot = -1, fanTapMode = false, fanPressing = false, fanOrigin = null, fanSX = 0, fanSY = 0;

function placeFan(){
  const sr = cardStack.getBoundingClientRect(), br = moreBtn.getBoundingClientRect();
  // Ankra horisontellt i kortets mitt (symmetrisk fjäder som ryms), vertikalt vid ⋯.
  fanOrigin = { x: sr.width/2, y: br.top + br.height/2 - sr.top };
  const angs = fanAngles(FAN_ITEMS.length), R = fanRadius(FAN_ITEMS.length);
  fanOpts.forEach((el,i)=>{ const rad = angs[i]*Math.PI/180; el.style.left = (fanOrigin.x + R*Math.sin(rad))+"px"; el.style.top = (fanOrigin.y - R*Math.cos(rad))+"px"; });
  const D = R + 58;
  fanBg.style.width = (2*D)+"px"; fanBg.style.height = D+"px"; fanBg.style.left = (fanOrigin.x-D)+"px"; fanBg.style.top = (fanOrigin.y-D)+"px";
  fanBg.setAttribute("viewBox", `0 0 ${2*D} ${D}`);
  fanArc.setAttribute("d", `M0 ${D} A ${D} ${D} 0 0 1 ${2*D} ${D}`); // öppen båge → ingen bottenlinje
  // Gradienten är objectBoundingBox (ellips) → behöver inte sättas per D.
}
function openFan(){
  if(!session || !session.current) return;
  const si = FAN_ITEMS.findIndex(x=>x.key==="star"), ico = fanOpts[si].querySelector(".ic");
  if (pausordPa()) {
    // Experimentellt: stjärnan ersätts av paus. I flippläget behövs bara PÅ –
    // ordet försvinner ur passet i samma stund, och återupptas i ordlistan.
    ico.innerHTML = FAN_SVG_PAUSE; ico.classList.remove("on"); fanOpts[si].lastChild.textContent = "Pausa ordet";
  } else {
    const fav = isFav(session.current);
    // textContent, inte innerHTML: rensar också en ev. SVG om profilen bytts i farten.
    ico.textContent = fav ? "★" : "☆"; ico.classList.toggle("on", fav); fanOpts[si].lastChild.textContent = fav ? "Stjärnmärkt" : "Stjärna";
  }
  placeFan(); cardStack.classList.add("fan-open"); moreBtn.classList.add("armed"); fanOpen = true;
}
function closeFan(){ if(!cardStack) return; cardStack.classList.remove("fan-open"); if(moreBtn) moreBtn.classList.remove("armed"); fanOpen = false; fanTapMode = false; fanPressing = false; setFanHot(-1); }
function setFanHot(i){ fanHot = i; fanOpts.forEach((el,k)=>el.classList.toggle("hot", k===i)); }
function nearestFan(px,py){
  const dx = px-fanOrigin.x, dy = py-fanOrigin.y; if(Math.hypot(dx,dy) < 36) return -1;
  let ang = Math.atan2(dx,-dy)*180/Math.PI; if(ang<0) ang+=360; const angs = fanAngles(FAN_ITEMS.length); let best=-1, bd=999;
  angs.forEach((a,i)=>{ a=(a+360)%360; let d=Math.abs(((ang-a+540)%360)-180); if(d<bd){bd=d;best=i;} }); return bd<26?best:-1;
}
// Slå upp & Bildsök (C1): öppna helst i ny flik/sheet via window.open – på iOS bara
// tillåtet från ett TAPP, så vid ett glid där returnerar den null och vi faller
// tillbaka till samma flik (location.href). Ger fin sheet-upplevelse där det går
// (tapp överallt, glid på Android/desktop) och samma-flik bara i iOS-glid-fallet.
// OBS: inget "noopener" – det får window.open att returnera null ÄVEN vid lyckat
// öppnande i vissa browsers, vilket skulle trigga en falsk fallback.
// Öppna extern URL (Google-sök m.m.). Använder en <a target="_blank">-klick i stället
// för window.open/location.href: i en installerad PWA öppnas då in-app-browsern som en
// OVERLAY – appen navigerar ALDRIG bort, så man alltid kan stänga och är kvar i Flippa
// (inga vita/fastlåsta skärmar). Den gamla location.href-fallbacken kunde kasta ut hela
// appen till en tom Google-sida, särskilt vid notis-start (window.open = null i PWA).
// viaTap = utlöst av en ÄKTA tapp (click) → försök öppna in-app-browsern som OVERLAY
// via en <a target="_blank">-klick (appen stannar kvar; det här är "sheet"-läget).
// GLID (släpp-för-att-välja) är INGEN gest → overlay/window.open blockeras, så där
// (viaTap=false) navigerar vi i samma flik med location.href – enda som funkar utan
// gest. Det lämnar appen (kan i sällsynta fall kräva force-quit) men glid-sök funkar.
function openExternal(url, viaTap){
  if (viaTap) {
    try {
      fonsterBorta("ut");   // sidan öppnas ovanpå appen: knuffa inte förrän man är tillbaka
      const a = document.createElement("a");
      a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { try { a.remove(); } catch(_){} }, 0);
      return;
    } catch(_) {}
  }
  markExternalNav();
  location.href = url;
}
function selectFan(i, src){
  if(i<0 || i>=FAN_ITEMS.length) return;
  const key = FAN_ITEMS[i].key, c = session && session.current;
  src = src || "tapp"; // 'glid' | 'tapp' – för analytics
  setFanHot(-1);
  if(!c){ closeFan(); return; }
  if(key==="image"){ track("bildsok/"+src, {nav:true}); closeFan(); openExternal(googleImageSearchUrl(c.front), src === "tapp"); return; }
  if(key==="lookup"){ track("slaupp/"+src, {nav:true}); closeFan(); openExternal(googleAiExploreUrl(c.front, currentCardForm()), src === "tapp"); return; }
  if(key==="edit"){ track("redigera"); editCurrentCard(); }
  else if(key==="star" && pausordPa()){
    setOrdPausat(c, true);
    track("ordpaus-pa");
    // Ut ur passet direkt – samma väg som ett raderat ord, men inlärningen ligger kvar.
    session.queue = session.queue.filter((x) => x.id !== c.id);
    undoStack = [];                     // ångra ska inte dra tillbaka det pausade ordet
    updateUndoBtn();
    flash("⏸ Ordet pausat", 1800);
    closeFan();
    loadCard();                         // visa nästa, eller avsluta om kön är tom
    return;
  }
  else if(key==="star"){ const on = toggleFav(c); track(on ? "stjarnmark-pa" : "stjarnmark-av"); flash(on ? "⭐ Stjärnmärkt" : "Stjärna borttagen", 1800); }
  closeFan();
}

moreBtn.addEventListener("pointerdown",(e)=>{ e.stopPropagation(); e.preventDefault(); moreBtn.setPointerCapture(e.pointerId);
  fanSX = e.clientX; fanSY = e.clientY; fanMoved = false;
  if(fanOpen){ closeFan(); return; } // andra trycket / tryck ⋯ igen → stäng
  openFan(); fanPressing = true; setFanHot(-1);
});
moreBtn.addEventListener("pointermove",(e)=>{ if(!fanOpen || !fanPressing) return;
  if(Math.hypot(e.clientX-fanSX, e.clientY-fanSY) > 8) fanMoved = true;
  const sr = cardStack.getBoundingClientRect(); setFanHot(nearestFan(e.clientX-sr.left, e.clientY-sr.top));
});
// Släpp-hantering: allt sker på pointerup. (Tidigare kördes släppet i touchend med en
// guard mot pointerup eftersom window.open på iOS bara får öppnas från tapp/touchend.
// Men Slå upp/Bildsök navigerar numera via location.href som saknar den gest-
// begränsningen – så den bräckliga dubbelvägen togs bort. Den kunde läcka guard-läget
// mellan gester så att nästa glid avbröts, dvs "menyn blinkar till men gör inget".)
function fanRelease(){
  if(!fanOpen) return;
  if(fanPressing && fanMoved){ if(fanHot>=0) selectFan(fanHot, "glid"); else closeFan(); } // glid: välj, annars (mitten) stäng
  else if(fanPressing){ fanPressing = false; fanTapMode = true; }                        // rent tapp → låt stå för tapp-val
}
moreBtn.addEventListener("pointerup",()=>{ fanRelease(); });
moreBtn.addEventListener("pointercancel",()=>{ if(fanPressing && !fanTapMode) closeFan(); fanPressing = false; });
fanScrim.addEventListener("pointerdown",(e)=>{ e.stopPropagation(); });
fanScrim.addEventListener("click",(e)=>{ e.stopPropagation(); if(fanOpen) closeFan(); });

// 🔊 (uttala) uppe till höger på utländska sidan; 💡 (ledtråd) nere till höger på svenska.
speakBtn.addEventListener("pointerdown",(e)=>e.stopPropagation());
// Dubbeltapp på högtalaren läser ordet TILLSAMMANS med böjningen – man vill höra hur
// pluralen låter. Första tappet talar direkt (ingen fördröjning att vänta ut); kommer
// ett andra tapp inom fönstret avbryts det och ordet läses om med böjningen.
// Logiken är delad mellan kortets högtalare och redigeradialogens, så beteendet inte
// kan glida isär. getOrd/getBojning läses vid varje tapp → alltid aktuella värden.
const DOUBLE_TAP_MS = 350;
const LONG_PRESS_MS = 500;
function wireSpeakButton(btn, getOrd, getBojning, tag) {
  let tapTimer = null, pressTimer = null, langtryckTalade = false;

  // Städa ordet före hopfogningen: speakable() plockar bort t.ex. "(n)" och skulle
  // annars lämna ett mellanslag hängande före punkten ("suc . un suc, …").
  const helaFrasen = (form) => `${speakable(getOrd())}. ${form}`;
  const avbrytPress = () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } };

  // LÅNGTRYCK. Klicket kommer först vid pointerup, så inget har hunnit läsas ännu –
  // därför läses hela frasen på en gång här, och det efterföljande klicket sväljs.
  btn.addEventListener("pointerdown", () => {
    langtryckTalade = false;
    if (!getBojning()) return; // inget att hålla in för
    pressTimer = setTimeout(() => {
      pressTimer = null;
      const form = getBojning();
      if (!form) return;
      langtryckTalade = true;
      if (tapTimer) { clearTimeout(tapTimer); tapTimer = null; }
      track(tag + "/bojning-langtryck");
      speak(helaFrasen(form), subjectLang(currentSubject));
    }, LONG_PRESS_MS);
  });
  ["pointerup", "pointercancel", "pointerleave"].forEach((ev) => btn.addEventListener(ev, avbrytPress));

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    avbrytPress();
    if (langtryckTalade) { langtryckTalade = false; return; } // långtrycket har redan talat
    const lang = subjectLang(currentSubject);
    if (tapTimer) {
      clearTimeout(tapTimer); tapTimer = null;
      const form = getBojning();
      if (form) {
        track(tag + "/bojning-dubbeltapp");
        // Ordet har redan börjat läsas av första tappet. Att avbryta och läsa om allt
        // gav ett hack ("su– suc, un suc…"), så böjningen KÖAS efter ordet i stället:
        // ett sammanhängande uttal, och första tappet behöver ingen fördröjning.
        // Hann ordet ta slut finns inget att köa efter – läs då hela frasen på en gång.
        const talarAn = "speechSynthesis" in window &&
                        (speechSynthesis.speaking || speechSynthesis.pending);
        if (talarAn) speak(form, lang, null, true);
        else speak(helaFrasen(form), lang);
        return;
      }
    }
    tapTimer = setTimeout(() => { tapTimer = null; }, DOUBLE_TAP_MS);
    track(tag);
    speak(getOrd(), lang);
  });
}
wireSpeakButton(speakBtn,
  () => (session && session.current ? session.current.front : ""),
  currentCardForm, "uttala");
hintBtn.addEventListener("pointerdown",(e)=>e.stopPropagation());
hintBtn.addEventListener("click",(e)=>{
  e.stopPropagation();
  const c = session && session.current;
  if(c && c.hint){ track("ledtrad-visad"); cardFrontHint.textContent = c.hint; cardFrontHint.classList.remove("hidden"); updateCardActions(); }
});

// Visar/gömmer ⋯-fliken samt hörnknapparna 🔊 (utländska+röst) och 💡 (svenska+minnesregel).

function updateCardActions(){
  updateUndoBtn(); // FÖRE guarden nedan: knappen sitter i baren, inte på kortet, och
                   // ska inte döljas medan man drar.
  // Medan kortet dras eller flyger ska knapparna hållas dolda. Annars kan en
  // fördröjd timer (t.ex. showSpeakSoon efter en flipp) återvisa fliken mitt i ett
  // svep, så den ligger kvar på kortets gamla plats medan kortet flyttat sig.
  // (Buggrapport: ⋯-menyn "hänger kvar" vid drag.) Settlade lägen (snapBack:s
  // transitionend, flyOut-slutet, loadCard) kör updateCardActions igen och visar rätt.
  if (dragging || animating) { hideCardActions(); return; }
  const hasCard = !!(session && session.current);
  moreBtn.classList.toggle("hidden", !hasCard);
  if(!hasCard){ closeFan(); speakBtn.classList.add("hidden"); hintBtn.classList.add("hidden"); return; }
  const foreign = foreignVisible(), lang = subjectLang(currentSubject), c = session.current;
  speakBtn.classList.toggle("hidden", !(foreign && lang && canSpeakText(c.front, lang)));
  hintBtn.classList.toggle("hidden", !(!foreign && c.hint && cardFrontHint.classList.contains("hidden")));
  // Fliken ska kontrastera mot kortytan bakom: baksidan (surface-2) → mörkare front-färg.
  moreBtn.classList.toggle("on-back", card.classList.contains("flipped"));
}
// Fallback-vägen i openExternal navigerar i samma flik (location.href) → Google-sidan
// hamnar i FRAMÅT-historiken. På iOS kan ett vänstersvep på ett kort (som startar nära
// högerkanten) då råka trigga Safaris framåt-gest och kasta tillbaka dig till AI-vyn.
// markExternalNav() flaggar att vi lämnar frivilligt; vid retur nollar vi framåt-
// stacken med en pushState (trunkerar framåt-historiken enligt spec) så det inte
// finns någon sida att svepa fram till. Scoped till just den resan – vanlig
// navigering rörs inte.
function markExternalNav(){
  fonsterBorta("ut");   // även här öppnas sidan ovanpå hemskärmsappen: ingen knuff på väg ut
  try { sessionStorage.setItem("flippa-ext-nav", "1"); } catch(_){}
}
// Skyddsnät mot vit/död skärm: om appen kommer tillbaka från en extern utflykt (t.ex.
// Webbsök i in-app-browsern) och hamnat i ett läge där INGEN skärm är synlig – stäng
// ev. kvarhängande modal/fjäder och rendera om till ett säkert läge i stället för att
// fastna. Utlöses bara när det faktiskt ser trasigt ut, så normal navigering rörs inte.
function uiLooksBroken(){
  if (!document.querySelector(".screen:not(.hidden)")) return true; // ingen skärm alls
  // Träningsskärmen synlig men ingen aktiv session (t.ex. efter en oväntad omladdning
  // mitt i ett pass) = trasigt läge → återställ till ett säkert.
  const tr = document.getElementById("training-screen");
  if (tr && !tr.classList.contains("hidden") && !session) return true;
  return false;
}
function recoverUI(){
  try { closeModal(); } catch(_){}
  try { closeFan(); } catch(_){}
  if (currentUser && currentSubject) renderLessons(); else renderSubjects();
}
function maybeRecoverUI(){ if (uiLooksBroken()) recoverUI(); }
// Säkerställ att fjädern är stängd när man kommer tillbaka (t.ex. från Google via C1,
// bfcache-återställning). Annars kan menyn ligga kvar öppen.
window.addEventListener("pageshow", () => {
  closeFan();
  try {
    if (sessionStorage.getItem("flippa-ext-nav")) {
      sessionStorage.removeItem("flippa-ext-nav");
      history.pushState(null, "", location.href); // trunkerar framåt-stacken (Google-sidan)
    }
  } catch(_){}
  maybeRecoverUI();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  maybeRecoverUI();
  // Tillbaka i förgrunden är en naturlig hållpunkt – täcker den som SITTER i ordlistan
  // och därför aldrig navigerar. (reg.update() körs på samma event, se sw-blocket.)
  maybeReloadForUpdate();
});
// Bakåtkompatibla alias (kvarvarande anrop)
function updateCardMenuBtn() { updateCardActions(); }
function closeCardMenu() { closeFan(); }

async function editCurrentCard() {
  if (!session || !session.current) return;
  const c = session.current;
  // hitta lektionen ordet ligger i (i ett "Dags att öva"-pass kan korten komma från flera lektioner)
  let lid = session.lessonId;
  if (!lid) {
    const les = currentSubject.lessons.find((l) => l.cards.some((x) => x.id === c.id));
    lid = les && les.id;
  }
  if (!lid) return;
  const subj = freshSubject();
  const res = await askWord(c.front, c.back, c.hint, { allowDelete: true, explore: !!subjectLang(subj), lessons: subj.lessons, lessonId: lid, prio: c.prio, forms: !!subj.forms, form: c.form, tr: c.tr });
  if (!res) return;
  if (res._delete) {
    const ok = await confirmDanger("Ta bort ord?", `"${c.front}" tas bort.`);
    if (!ok) return;
    removeCard(currentSubject.id, lid, c.id);
    session.queue = session.queue.filter((x) => x.id !== c.id); // ut ur passet direkt
    undoStack = []; // det borttagna kortet ska inte gå att ångra tillbaka
    updateUndoBtn();
    loadCard(); // visa nästa (eller avsluta om kön är tom)
    return;
  }
  // bevara inlärningen: flytta SRS-lådorna från gamla ordnyckeln till den nya
  ["f2b", "b2f"].forEach((dir) => {
    const oldK = srsKey(c, dir);
    const newK = `${normPart(res.front)}|${normPart(res.back)}|${dir}`;
    if (oldK !== newK && srs[oldK]) srs[newK] = srs[oldK];
  });
  saveSRS();
  c.front = res.front;
  c.back = res.back;
  c.hint = res.hint || null;
  c.form = res.form || null;
  c.tr = res.tr || null;
  if (res.prio !== c.prio) track("prio-justerad");
  c.prio = (res.prio === 1 || res.prio === 2 || res.prio === 3) ? res.prio : null;
  if (res.lessonId && res.lessonId !== lid) {
    moveCard(currentSubject.id, lid, res.lessonId, c.id,
             { front: res.front, back: res.back, hint: res.hint, form: res.form, tr: res.tr, prio: res.prio });
  } else {
    updateCard(currentSubject.id, lid, c.id,
               { front: res.front, back: res.back, hint: res.hint, form: res.form, tr: res.tr, prio: res.prio });
  }
  // uppdatera visat kort direkt
  const showFrontFirst = session.shownDir === "f2b";
  cardFrontText.textContent = showFrontFirst ? c.front : c.back;
  cardAnswer.textContent = showFrontFirst ? c.back : c.front;
  cardHint.textContent = !showFrontFirst ? (c.hint || "") : "";
  paintCardForm(c, showFrontFirst);
  paintCardTranslit(c, showFrontFirst);
  cardFrontHint.textContent = ""; cardFrontHint.classList.add("hidden");
  updateHintBtn();
}

// =========================================================================
//  Swipe-mekanik (pointer)
// =========================================================================
let startX = 0, startY = 0, dragging = false, didSwipe = false, animating = false;
const THRESH = 80;
const ROT = 0.06;
const HINT_MIN = 14; // rörelse innan förhandsvisningen tänds – ett tapp ska inte blinka

// Vilket betyg ett svep i riktningen (dx,dy) motsvarar. Delas av förhandsvisningen
// under draget och av beslutet vid släppet, så de aldrig kan säga emot varandra.
// Ger samma utfall som den tidigare if-kedjan: dominerande axel avgör riktning,
// och den axelns sträcka jämförs mot THRESH.
// "paus" är inget betyg utan ett utfall: ordet tystas i stället för att graderas.
// Det ersätter nedåtsvepet för profiler i PAUSORD_PROFILER – experimentellt, och
// bara för svep. Rösten säger fortfarande "hopplöst" och betygsätter som förut.
const LODRATA_SVEP = ["easy", "hard", "paus"];
function swipeGrade(dx, dy) {
  if (Math.abs(dy) > Math.abs(dx)) return dy < 0 ? "easy" : (pausordPa() ? "paus" : "hard");
  return dx > 0 ? "good" : "fail";
}
function swipeAxis(grade, dx, dy) {
  return LODRATA_SVEP.includes(grade) ? Math.abs(dy) : Math.abs(dx);
}
function swipePassed(grade, dx, dy) { return swipeAxis(grade, dx, dy) > THRESH; }
function swipeProgress(grade, dx, dy) { return Math.min(1, swipeAxis(grade, dx, dy) / THRESH); }

function setDrag(dx, dy) {
  const deg = dx * ROT;
  card.style.transform = `translateX(${dx}px) translateY(${dy}px) rotate(${deg}deg)`;
}

function snapBack() {
  card.classList.add("snapping");
  card.style.transform = "";
  // transitionend UTEBLIR om transformen redan var tom – t.ex. ett rent tapp utan
  // rörelse. Då låg .snapping kvar och updateCardActions() kördes aldrig, så ⋯/🔊/💡
  // förblev dolda. {once:true}-lyssnarna hopade sig dessutom, en per tapp.
  // Timeouten är skyddsnätet; den som kommer först vinner, och båda avregistrerar.
  let klar = false;
  const settla = () => {
    if (klar) return;
    klar = true;
    card.removeEventListener("transitionend", settla);
    card.classList.remove("snapping");
    updateCardActions();
  };
  card.addEventListener("transitionend", settla);
  setTimeout(settla, 300); // .snapping är 0,25 s
}

function flyOut(grade) {
  animating = true;
  const cls = grade === "good" ? "fly-right" : grade === "easy" ? "fly-up"
            : (grade === "hard" || grade === "paus") ? "fly-down" : "fly-left";
  card.classList.add(cls);
  // animating spärrar BÅDE flipp (click) och svep (pointerdown). Släpps den inte är
  // kortet dött tills man lämnar passet – bakåtpilen fungerar, inget annat.
  // Därför får varje väg ut ur flyOut passera settla().
  let klar = false;
  const settla = () => {
    if (klar) return;
    klar = true;
    card.classList.remove("emerge", "fly-right", "fly-left", "fly-up", "fly-down");
    animating = false;
    updateCardActions(); // settlat läge efter animationen: visa knapparna för nästa kort
  };
  setTimeout(() => {
    card.classList.remove("fly-right", "fly-left", "fly-up", "fly-down");
    card.style.transform = "";
    try {
      answer(grade);
    } catch (err) {
      // Ett fel i svarshanteringen får aldrig låsa kortet. Släpp flaggan, visa ett
      // säkert läge, och låt felet synas i konsolen i stället för att tystas.
      console.error("answer() kastade – släpper animating", err);
      // Synligt, annars ser det bara ut som att kortet vägrar gå vidare.
      try { toast("Något gick fel: " + (err && err.message ? err.message : err), 4000, "error"); } catch {}
      settla();
      return;
    }
    card.classList.add("emerge");
    setTimeout(settla, 260);
  }, 220);
  // Skyddsnät: skulle något oväntat hindra kedjan ovan släpps kortet ändå.
  setTimeout(settla, 2000);
}

// Håll in kortet = hör ordet igen. Högtalaren i hörnet är pillig att träffa när man
// går. Dubbeltapp provades först men vände kortet fram och tillbaka, vilket stör –
// långtrycket rör inte kortet alls.
let kortPressTimer = null, kortLangtryckTalade = false;

// Läser upp det utländska ordet vid långtryck. Bara när den UTLÄNDSKA sidan syns:
// från svenska sidan vore uppläsningen facit, och då kan man inte längre vara ärlig
// mot sig själv när man svarar.
function talaKortetsOrd(tag) {
  const c = session && session.current, lang = subjectLang(currentSubject);
  if (!c || !foreignVisible() || !canSpeakText(c.front, lang)) return false;
  skipNextAutoSpeak = true;          // annars talar avslöjningen över oss
  track(tag);
  speak(c.front, lang);
  return true;
}
const avbrytKortPress = () => { if (kortPressTimer) { clearTimeout(kortPressTimer); kortPressTimer = null; } };

card.addEventListener("click", () => {
  // Långtrycket talade redan – svälj klicket så kortet INTE vänder. Det är hela
  // poängen med gesten: dubbeltapp vänder kortet fram och tillbaka, långtryck rör
  // det inte alls.
  if (kortLangtryckTalade) { kortLangtryckTalade = false; return; }
  if (didSwipe || animating) return;
  if (fanOpen) { closeFan(); return; } // ett tryck utanför fjädern stänger den (utan att vända kortet)
  card.classList.toggle("flipped");
  showSpeakSoon(460); // döljer klustret och visar rätt läge (inkl. ledtråd) efter flippen
});

card.addEventListener("pointerdown", (e) => {
  if (animating) return;
  // Långtryck = hör ordet igen, utan att vända kortet. Avbryts av minsta drag, så
  // ett svep aldrig råkar läsa upp ordet på vägen.
  kortLangtryckTalade = false;
  avbrytKortPress();
  kortPressTimer = setTimeout(() => {
    kortPressTimer = null;
    if (talaKortetsOrd("uttala-langtryck-kort")) kortLangtryckTalade = true;
  }, LONG_PRESS_MS);
  startX = e.clientX;
  startY = e.clientY;
  dragging = true;
  didSwipe = false;
  feedbackEl.classList.remove("show", "undo-show", "from-hint");
  feedbackLabelEl.classList.remove("show", "from-hint");
  clearSwipeHint(); // rent läge inför draget
  hideCardActions(); // dölj kort-knapparna direkt när man tar i kortet
  closeFan();
  card.setPointerCapture(e.pointerId);
});

card.addEventListener("pointermove", (e) => {
  if (!dragging || animating) return;
  const dx = e.clientX - startX, dy = e.clientY - startY;
  if (kortPressTimer && Math.hypot(dx, dy) > 8) avbrytKortPress(); // drag ≠ långtryck
  setDrag(dx, dy);
  if (Math.hypot(dx, dy) < HINT_MIN) {
    clearSwipeHint();
  } else {
    const g = swipeGrade(dx, dy);
    showSwipeHint(g, swipeProgress(g, dx, dy));
  }
});

card.addEventListener("pointerup", (e) => {
  avbrytKortPress();
  if (!dragging) return;
  // dragging måste släppas även om animating hunnit bli true mitt i draget – annars
  // fastnar den true, och updateCardActions() döljer då ⋯/🔊/💡 för all framtid.
  dragging = false;
  if (animating) { clearSwipeHint(); return; }
  const dx = e.clientX - startX;
  const dy = e.clientY - startY;
  const g = swipeGrade(dx, dy);

  if (swipePassed(g, dx, dy)) {
    didSwipe = true;
    showFeedback(g, true, wordOn); // ordet följer med bara om det hann tonas fram
    flyOut(g);
  } else {
    clearSwipeHint();
    snapBack();
  }
});

card.addEventListener("pointercancel", () => {
  avbrytKortPress();   // systemet tog över gesten – inget långtryck
  if (!dragging) return;
  dragging = false;
  clearSwipeHint();
  snapBack();
});

// =========================================================================
//  Modaler
// =========================================================================
const modalRoot = $("modal-root");

let modalOnClose = null; // körs en gång när nuvarande modal stängs (oavsett väg: knapp/backdrop/svep)

function closeModal() {
  modalRoot.classList.add("hidden");
  modalRoot.innerHTML = "";
  const cb = modalOnClose;
  modalOnClose = null;
  if (cb) cb();
}

function openModal(innerHTML, onClose) {
  modalOnClose = onClose || null;
  modalRoot.innerHTML = `<div class="modal-backdrop"></div><div class="modal">${innerHTML}</div>`;
  modalRoot.classList.remove("hidden");
  modalRoot.querySelector(".modal-backdrop").addEventListener("click", closeModal);
  return modalRoot.querySelector(".modal");
}

// Svep-ner-för-att-stänga på en sheet-modal. Aktiveras bara när man är högst upp
// i scrollen och drar nedåt → krockar inte med vanlig scrollning av innehållet.
function enableSheetDismiss(modal) {
  const backdrop = modalRoot.querySelector(".modal-backdrop");
  let startY = 0, startScroll = 0, dy = 0, mode = null; // null | "maybe" | "drag"
  let lastY = 0, lastT = 0, vy = 0; // flick-hastighet (px/ms, positiv = nedåt)
  modal.addEventListener("pointerdown", (e) => {
    if (e.button != null && e.button > 0) return;
    startY = e.clientY; startScroll = modal.scrollTop; dy = 0; mode = "maybe";
    lastY = e.clientY; lastT = performance.now(); vy = 0;
  });
  modal.addEventListener("pointermove", (e) => {
    if (mode === null) return;
    const d = e.clientY - startY;
    if (mode === "maybe") {
      if (Math.abs(d) < 5) return;
      // Bara om vi är i toppen och drar nedåt → annars låt scroll ske
      if (d > 0 && startScroll <= 1) { mode = "drag"; modal.style.transition = "none"; try { modal.setPointerCapture(e.pointerId); } catch (_) {} }
      else { mode = null; return; }
    }
    e.preventDefault();
    const now = performance.now();
    if (now > lastT) vy = (e.clientY - lastY) / (now - lastT);
    lastY = e.clientY; lastT = now;
    dy = Math.max(0, d);
    modal.style.transform = `translateY(${dy}px)`;
    if (backdrop) backdrop.style.opacity = String(Math.max(0, 1 - dy / 450));
  }, { passive: false });
  const end = () => {
    if (mode !== "drag") { mode = null; return; }
    mode = null;
    // Stäng vid kort drag (>55px) ELLER snabb knyck nedåt (flick), annars snäpp tillbaka
    if (dy > 55 || vy > 0.45) {
      modal.style.transition = "transform 0.2s ease-in";
      modal.style.transform = "translateY(110%)";
      if (backdrop) { backdrop.style.transition = "opacity 0.2s"; backdrop.style.opacity = "0"; }
      setTimeout(closeModal, 190);
    } else {
      modal.style.transition = "transform 0.22s ease";
      modal.style.transform = "translateY(0)";
      if (backdrop) { backdrop.style.transition = "opacity 0.2s"; backdrop.style.opacity = ""; }
    }
  };
  modal.addEventListener("pointerup", end);
  modal.addEventListener("pointercancel", end);
}

// Egen dropdown som matchar appens tema (ersätter native <select>).
// items: [{value, label}], selected: value, onChange(value) (valfri).
// Returnerar { el, value (get/set) } där `el` monteras i DOM.
function buildSelect(items, selected, onChange, opts = {}) {
  const onToggle = opts.onToggle; // (isOpen) – för ev. backdrop
  const el = document.createElement("div");
  el.className = "cs";
  let cur = items.some((i) => i.value === selected) ? selected : (items[0] && items[0].value);
  const labelFor = (v) => (items.find((i) => i.value === v) || {}).label || "";
  el.innerHTML = `
    <button type="button" class="cs-btn"><span class="cs-cur">${esc(labelFor(cur))}</span><span class="cs-car">▾</span></button>
    <div class="cs-list">${items
      .map((i) => `<button type="button" class="cs-opt ${i.value === cur ? "on" : ""}" data-v="${esc(i.value)}">${esc(i.label)}</button>`)
      .join("")}</div>`;
  const btn = el.querySelector(".cs-btn");
  const list = el.querySelector(".cs-list");
  const close = () => { list.classList.remove("open"); if (onToggle) onToggle(false); };
  const apply = (v, fire) => {
    cur = v;
    el.querySelector(".cs-cur").textContent = labelFor(cur);
    list.querySelectorAll(".cs-opt").forEach((o) => o.classList.toggle("on", o.dataset.v === cur));
    if (fire && onChange) onChange(cur);
  };
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    // stäng ev. andra öppna väljare i samma modal
    el.closest(".modal")?.querySelectorAll(".cs-list").forEach((o) => { if (o !== list) o.classList.remove("open"); });
    list.classList.toggle("open");
    if (onToggle) onToggle(list.classList.contains("open"));
  });
  list.querySelectorAll(".cs-opt").forEach((opt) => {
    opt.addEventListener("click", (e) => { e.stopPropagation(); apply(opt.dataset.v, true); close(); });
  });
  // klick utanför stänger
  setTimeout(() => {
    const m = el.closest(".modal");
    m && m.addEventListener("click", (e) => { if (!el.contains(e.target)) close(); });
  }, 0);
  return { el, get value() { return cur; }, set value(v) { apply(v, false); } };
}

function askPassword(title) {
  return new Promise((resolve) => {
    const m = openModal(`
      <h3>${esc(title)}</h3>
      <input type="password" id="m-input" autocomplete="off" autocapitalize="none" autocorrect="off" />
      <div class="modal-actions">
        <button class="btn-secondary" id="m-cancel">Avbryt</button>
        <button class="btn-primary" id="m-ok">Lås upp</button>
      </div>`);
    const input = m.querySelector("#m-input");
    input.focus();
    const ok = () => { const v = input.value; closeModal(); resolve(v); };
    m.querySelector("#m-cancel").onclick = () => { closeModal(); resolve(null); };
    m.querySelector("#m-ok").onclick = ok;
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") ok(); });
  });
}

function askName(title, value = "", okLabel = "Spara") {
  return new Promise((resolve) => {
    const m = openModal(`
      <h3>${esc(title)}</h3>
      <label>Namn</label>
      <input type="text" id="m-input" value="${esc(value)}" autocomplete="off" />
      <div class="modal-actions">
        <button class="btn-secondary" id="m-cancel">Avbryt</button>
        <button class="btn-primary" id="m-ok">${esc(okLabel)}</button>
      </div>`);
    const input = m.querySelector("#m-input");
    input.focus();
    input.select();
    const ok = () => { closeModal(); resolve(input.value.trim() || null); };
    m.querySelector("#m-cancel").onclick = () => { closeModal(); resolve(null); };
    m.querySelector("#m-ok").onclick = ok;
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") ok(); });
  });
}

function askSubject(title, name = "", lang = "", allowDelete = false, forms = false) {
  // Ägaren väljs INTE här – den ges av aktiv profil (nytt) resp. behålls (redigering),
  // så man inte kan skapa eller flytta ett område åt en annan användare.
  return new Promise((resolve) => {
    const delBtn = allowDelete ? `<button class="full-btn danger" id="m-del">${TRASH_ICON_SVG} Ta bort ämne</button>` : "";
    const m = openModal(`
      <h3>${esc(title)}</h3>
      <label>Språk (för uttal)</label>
      <div id="m-lang-mount"></div>
      <label>Namn</label>
      <input type="text" id="m-name" value="${esc(name)}" autocomplete="off" />
      <div class="opt-toggle-row">
        <span>Böjningsfält på korten</span>
        <label class="switch">
          <input type="checkbox" id="m-forms"${forms ? " checked" : ""} />
          <span class="slider"></span>
        </label>
      </div>
      <p class="modal-hint">Ger ett extra fält för böjningar – substantivens plural, verbens stamformer. Visas diskret under ordet och läses aldrig upp. Slår du av det döljs fältet – inget raderas.</p>
      <div class="modal-actions">
        <button class="btn-secondary" id="m-cancel">Avbryt</button>
        <button class="btn-primary" id="m-ok">Spara</button>
      </div>${delBtn}`);
    const nameI = m.querySelector("#m-name");
    // När man väljer språk föreslås namnet – men bara om namnet är tomt eller är
    // kvar på förra förslaget (så ett eget namn inte skrivs över).
    let suggested = "";
    const langSel = buildSelect(langOptionsForPicker(lang), lang, (code) => {
      if (!code) return;
      const cur = nameI.value.trim();
      if (cur === "" || cur === suggested) { suggested = langLabel(code); nameI.value = suggested; }
    });
    m.querySelector("#m-lang-mount").appendChild(langSel.el);
    if (name) { nameI.focus(); nameI.select(); } // fokusera bara vid redigering (befintligt namn)
    m.querySelector("#m-cancel").onclick = () => { closeModal(); resolve(null); };
    m.querySelector("#m-ok").onclick = () => {
      const n = nameI.value.trim();
      const l = langSel.value;
      const fo = m.querySelector("#m-forms").checked;
      closeModal();
      resolve(n ? { name: n, lang: l, forms: fo } : null);
    };
    if (allowDelete) m.querySelector("#m-del").onclick = () => { closeModal(); resolve({ delete: true }); };
    nameI.addEventListener("keydown", (e) => { if (e.key === "Enter") m.querySelector("#m-ok").click(); });
  });
}

// Redigera lektion: namn + (valfritt) ta bort. Spegling av askSubject, utan språk.
function askLesson(title, name = "", allowDelete = false) {
  return new Promise((resolve) => {
    const delBtn = allowDelete ? `<button class="full-btn danger" id="ml-del">${TRASH_ICON_SVG} Ta bort lektion</button>` : "";
    const m = openModal(`
      <h3>${esc(title)}</h3>
      <label>Namn</label>
      <input type="text" id="ml-name" value="${esc(name)}" autocomplete="off" />
      <div class="modal-actions">
        <button class="btn-secondary" id="ml-cancel">Avbryt</button>
        <button class="btn-primary" id="ml-ok">Spara</button>
      </div>${delBtn}`);
    const nameI = m.querySelector("#ml-name");
    if (name) { nameI.focus(); nameI.select(); }
    m.querySelector("#ml-cancel").onclick = () => { closeModal(); resolve(null); };
    m.querySelector("#ml-ok").onclick = () => { const n = nameI.value.trim(); closeModal(); resolve(n ? { name: n } : null); };
    if (allowDelete) m.querySelector("#ml-del").onclick = () => { closeModal(); resolve({ delete: true }); };
    nameI.addEventListener("keydown", (e) => { if (e.key === "Enter") m.querySelector("#ml-ok").click(); });
  });
}

// Dubblettkontroll: kollar om de utländska orden (front) redan finns i området
// (case-insensitive). Returnerar korten som ska läggas till, eller null vid avbryt.
// Ser inklistrade rader sönderklippta ut? Kopierar man blandad höger-vänster- och
// latinsk text ur en renderad vy följer den VISUELLA ordningen med: rader slås ihop
// och ord delas mitt itu ("snälla" → "s" + "1nälla"). parseLines lagar det den kan,
// resten syns som spår i de färdiga korten – de spåren letar vi efter här.
const LATIN_RE = /[A-Za-zÅÄÖåäö]/;
function looksSliced(cards, lang) {
  const medPrio = cards.filter((c) => c.prio).length;
  const rtl = isRtlLang(lang);
  const skriftRe = rtl ? /[\u0600-\u06FF\u0750-\u077F\u0590-\u05FF]/ : null;
  // Returnerar RADERNA, inte bara antalet: varningen visar dem, så man ser vad appen
  // reagerade på i stället för att gissa. Varje rad får med sitt skäl.
  const ut = [];
  cards.forEach((c) => {
    let skal = "";
    if (c.back.includes(";")) skal = "två glosor på samma rad";
    else if (c.back.includes("{") || c.front.includes("}")) skal = "kluven böjning";
    else if (medPrio && !c.prio) skal = "prio saknas";
    else if (skriftRe && LATIN_RE.test(c.front)) skal = "latinska bokstäver i ordet";
    else if (skriftRe && skriftRe.test(c.back)) skal = "målspråket på svenska sidan";
    if (skal) ut.push({ c, skal });
  });
  return ut;
}
// Varnar innan något skrivs. Resolve(true) = lägg till ändå, resolve(false) = avbryt.
function confirmSliced(traffar, total) {
  return new Promise((resolve) => {
    track("inklistring/varning-trasiga-rader");
    const lista = traffar.slice(0, 3).map(({ c, skal }) =>
      `<li>${esc(c.front.trim().slice(0, 40))} <span class="dup-lesson">→ ${esc(c.back.trim().slice(0, 40))} (${skal})</span></li>`).join("");
    const fler = traffar.length > 3 ? `<li class="dup-lesson">…och ${traffar.length - 3} till</li>` : "";
    const m = openModal(`<h3>Ser texten rätt ut?</h3>
      <p class="modal-warn">⚠️ <b>${traffar.length} av ${total}</b> rader ser sönderklippta ut.</p>
      <ul class="dup-list">${lista}${fler}</ul>
      <p class="modal-hint">Det brukar betyda att kopian kastat om texten. Kopiera hellre med
        <b>kopieringsknappen</b> i AI-svarets kodblock än genom att markera texten – eller be om en
        CSV-fil och använd Importera CSV.</p>
      <div class="modal-actions">
        <button class="btn-primary" id="sl-cancel">Avbryt</button>
        <button class="btn-secondary" id="sl-add">Lägg till ändå</button>
      </div>`);
    modalRoot.querySelector(".modal-backdrop").addEventListener("click", () => resolve(false));
    m.querySelector("#sl-cancel").onclick = () => { closeModal(); resolve(false); };
    m.querySelector("#sl-add").onclick = () => { closeModal(); track("inklistring/trasiga-anda"); resolve(true); };
  });
}

function confirmDuplicates(subject, cards) {
  return new Promise((resolve) => {
    const where = new Map(); // normaliserad front -> lektionsnamn (första träffen)
    subject.lessons.forEach((l) => l.cards.forEach((c) => {
      const k = normPart(c.front);
      if (k && !where.has(k)) where.set(k, l.name);
    }));
    const isDup = (c) => where.has(normPart(c.front));
    const dups = cards.filter(isDup);
    if (!dups.length) { resolve(cards); return; }
    const nonDups = cards.filter((c) => !isDup(c));
    let title, body;
    if (dups.length === 1) {
      title = "Dubblett";
      const f = dups[0].front.trim();
      const word = f.charAt(0).toUpperCase() + f.slice(1);
      body = `<p class="modal-hint">${esc(word)} finns redan (i ${esc(where.get(normPart(dups[0].front)))}).</p>`;
    } else {
      title = "Dubbletter";
      const items = dups.map((c) => `<li>${esc(c.front.trim())} <span class="dup-lesson">(${esc(where.get(normPart(c.front)))})</span></li>`).join("");
      body = `<p class="modal-hint">Följande ord finns redan:</p><ul class="dup-list">${items}</ul>`;
    }
    const m = openModal(`<h3>${title}</h3>${body}
      <div class="modal-actions">
        <button class="btn-primary" id="dup-skip">Hoppa över</button>
        <button class="btn-secondary" id="dup-add">Lägg till igen</button>
      </div>`);
    modalRoot.querySelector(".modal-backdrop").addEventListener("click", () => resolve(null));
    m.querySelector("#dup-skip").onclick = () => { closeModal(); resolve(nonDups); };
    m.querySelector("#dup-add").onclick = () => { closeModal(); resolve(cards); };
  });
}

function askWords() {
  return new Promise((resolve) => {
    const m = openModal(`
      <h3>Lägg till ord</h3>
      <p class="modal-hint">Ett ord per rad: <b>utländskt;svenskt</b> — t.ex. <code>grazie;tack</code>.<br>Valfritt: lägg prio (1–3) sist, t.ex. <code>grazie;tack;1</code>${
        currentSubject && currentSubject.forms
          ? `<br>Böjning i klamrar före prion, t.ex. <code>casă (f);hus;{o casă, două case};1</code>` : ""}</p>
      <textarea id="m-text" autocapitalize="none" autocorrect="off" placeholder="ciao;hej&#10;grazie;tack;1"></textarea>
      <div class="modal-actions">
        <button class="btn-secondary" id="m-cancel">Avbryt</button>
        <button class="btn-primary" id="m-ok">Lägg till</button>
      </div>`);
    const ta = m.querySelector("#m-text");
    ta.focus();
    m.querySelector("#m-cancel").onclick = () => { closeModal(); resolve(null); };
    m.querySelector("#m-ok").onclick = () => { const v = ta.value; closeModal(); resolve(v); };
  });
}

// opts: { allowDelete, explore, lessons, lessonId }
// Returnerar { front, back, hint, lessonId } | { _delete:true } | null
// opts.forms = ämnet har böjning påslaget → visa böjningsfältet. Av för alla andra
// ämnen, så deras redigeringsdialog ser ut precis som förut.
function askWord(front, back, hint, opts = {}) {
  const { allowDelete, explore, lessons, lessonId, prio, forms, form, tr } = opts;
  const PRIO_NAMES = { 1: "Kärna", 2: "Vanlig", 3: "Nisch" };
  const showLesson = lessons && lessons.length > 1; // bara meningsfullt att flytta om det finns fler lektioner
  // Uttalslistan kan ha vuxit sedan appen startade (nya filer publiceras var 15:e
  // minut). Gratis när den är färsk; annars ritas högtalaren om när svaret kommer.
  loadAudioMap(subjectLang(currentSubject));
  return new Promise((resolve) => {
    // (åter)öppna redigeringen – samma promise lever vidare tills man Sparar/Avbryter/raderar.
    const open = (f, b, h, fo, tl) => {
      // Högtalaren till VÄNSTER om AI-stjärnorna. Visas bara när språket har en röst,
      // samma villkor som kortets egen högtalare.
      const talLang = subjectLang(currentSubject);
      // Knappen ska spegla ordet som står i fältet just nu – skriver man om ordet kan
      // ljudet försvinna eller dyka upp. Startläget avgörs av det sparade ordet.
      // Knappen ritas alltid men göms när ordet saknar ljud: uttalslistan kan komma in
      // strax efter att dialogen öppnats (den hämtas om när den är gammal), och då
      // räcker det att ta bort .hidden. Fanns knappen inte i DOM:en gick den inte att
      // få fram utan att stänga och öppna dialogen igen.
      const kanTala = !!(talLang && canSpeakText(f, talLang));
      const speakBtnHtml = `<button class="modal-speak${kanTala ? "" : " hidden"}" id="m-speak" title="Läs upp (dubbeltappa eller håll in för böjningen)" aria-label="Läs upp">${IC_SPEAK}</button>`;
      const globeBtn = explore ? `<button class="modal-globe" id="m-globe" title="AI-kontext" aria-label="AI-kontext">${AI_STARS_SVG}</button>` : "";
      const delBtn = allowDelete ? `<button class="modal-del" id="m-del" title="Ta bort ord" aria-label="Ta bort ord">${TRASH_ICON_SVG}</button>` : "";
      // Böjningen hör till det utländska ordet → fältet ligger direkt under det.
      const formBlock = forms ? `
      <label>Böjning (valfritt)</label>
      <input type="text" id="m-form" value="${esc(fo || "")}" dir="auto" placeholder="t.ex. o casă, două case" autocomplete="off" autocapitalize="none" spellcheck="false" />` : "";
      // Uttalsfältet följer samma logik som kortet: bara språk som använder
      // translitterering (i dag persiska) har det, och det står direkt under ordet
      // eftersom det hör till det utländska ordet – precis som böjningen.
      const trBlock = subjectUsesTranslit() ? `
      <label>Uttal med latinska bokstäver (valfritt)</label>
      <input type="text" id="m-tr" value="${esc(tl || "")}" placeholder="t.ex. salâm" autocomplete="off" autocapitalize="none" spellcheck="false" />` : "";
      const lessonBlock = showLesson ? `
      <label>Lektion</label>
      <div id="m-lesson-mount"></div>` : "";
      const m = openModal(`
      <div class="modal-head"><h3>Redigera ord</h3><div class="modal-head-btns">${speakBtnHtml}${globeBtn}${delBtn}</div></div>
      <label>Utländskt (framsida)</label>
      <input type="text" id="m-front" value="${esc(f)}" dir="auto" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" />${trBlock}${formBlock}
      <label>Svenska (baksida)</label>
      <input type="text" id="m-back" value="${esc(b)}" autocomplete="off" autocapitalize="none" lang="sv" spellcheck="true" />
      <div class="hint-lbl">
        <label>Minnesregel (valfritt)</label>
        <div class="ai-pop-wrap">
          <button type="button" class="ai-help-btn" id="m-ai-help">${
            aiPref() ? AI_TARGETS[aiPref()].logo() + (aiPref() === "copy" ? "Kopiera AI-frågan" : "Fråga " + AI_TARGETS[aiPref()].namn)
                     : AI_STARS_SVG + "Ta hjälp av AI"}</button>
          <div class="ai-pop hidden" id="m-ai-pop">
            <button type="button" class="ai-pop-item" id="m-ai-claude">${AI_LOGO_CLAUDE}Öppna i Claude</button>
            <button type="button" class="ai-pop-item" id="m-ai-gpt">${AI_LOGO_GPT}Öppna i ChatGPT</button>
            <button type="button" class="ai-pop-item" id="m-ai-copy">${scaleIcon(COPY_ICON_SVG, 18.0)}Kopiera frågan</button>
            <label class="ai-pop-remember"><input type="checkbox" id="m-ai-remember" /><span>Kom ihåg mitt val</span></label>
            <div class="ai-pop-note">Öppnar AI:n med en färdig fråga. Kopiera ett förslag och klistra in det här.</div>
          </div>
        </div>
      </div>
      <textarea id="m-hint" rows="2" placeholder="t.ex. liknar engelskans …" autocapitalize="sentences" lang="sv" spellcheck="true">${esc(h || "")}</textarea>
      <label>Prio</label>
      <div class="prio-segs" id="m-prio">
        <button type="button" data-lvl="1"><span class="prio-dot p1"></span>1</button>
        <button type="button" data-lvl="2"><span class="prio-dot p2"></span>2</button>
        <button type="button" data-lvl="3"><span class="prio-dot p3"></span>3</button>
      </div>
      <p class="prio-seg-note" id="m-prio-note"></p>
      ${lessonBlock}
      <div class="modal-actions">
        <button class="btn-secondary" id="m-cancel">Avbryt</button>
        <button class="btn-primary" id="m-ok">Spara</button>
      </div>`);
      let lessonSel = null;
      if (showLesson) {
        lessonSel = buildSelect(lessons.slice().sort((a, b) => sortCollator.compare(a.name, b.name)).map((l) => ({ value: l.id, label: l.name })), lessonId, null);
        m.querySelector("#m-lesson-mount").appendChild(lessonSel.el);
      }
      const vals = () => ({
        f: m.querySelector("#m-front").value.trim(),
        b: m.querySelector("#m-back").value.trim(),
        h: m.querySelector("#m-hint").value.trim(),
        // Fält som INTE ritats får behålla sitt sparade värde. Returnerades tom sträng
        // tolkade updateCard det som "ta bort", så en böjning raderades tyst så fort
        // man redigerade ordet i ett område med böjningsfältet avslaget – tvärtemot
        // vad dialogen lovar ("Slår du av det döljs fältet – inget raderas").
        fo: forms ? m.querySelector("#m-form").value.trim() : (fo || ""),
        tl: subjectUsesTranslit() ? m.querySelector("#m-tr").value.trim() : (tl || ""),
      });
      // Prio-segment: ingen vald = ovärderat (fältet lagras aldrig som default).
      // Tryck på vald igen → avmarkera. Explicit val 1/2/3 sparas.
      let curPrio = (prio === 1 || prio === 2 || prio === 3) ? prio : null;
      const prioNote = m.querySelector("#m-prio-note");
      const renderPrio = () => {
        m.querySelectorAll("#m-prio button").forEach((b) => b.classList.toggle("on", Number(b.dataset.lvl) === curPrio));
        prioNote.textContent = curPrio ? `Prio ${curPrio} · ${PRIO_NAMES[curPrio]}` : "Ingen prio satt – körs som Vanlig";
      };
      m.querySelectorAll("#m-prio button").forEach((b) => { b.onclick = () => {
        const lvl = Number(b.dataset.lvl);
        curPrio = curPrio === lvl ? null : lvl;
        renderPrio();
      }; });
      renderPrio();
      // Vid REDIGERING (allowDelete) fokuseras inget fält → tangentbordet ligger nere
      // och man får överblick över dialogen (vi vet ändå inte vad som ska ändras).
      // Vid tillägg av nytt ord fokuseras första fältet så man kan börja skriva direkt.
      if (!allowDelete) m.querySelector("#m-front").focus();
      m.querySelector("#m-cancel").onclick = () => { closeModal(); resolve(null); };
      if (allowDelete) m.querySelector("#m-del").onclick = () => { closeModal(); resolve({ _delete: true }); };
      // ---- Ta hjälp av AI: liten meny vid Minnesregel-etiketten ----
      // Öppnas med openExternal(..., true) = <a target="_blank">-tapp → in-app-overlay.
      // Viktigt här (till skillnad från openAiDialog som kör location.href): modalen
      // MÅSTE leva vidare, annars finns inget fält att klistra in svaret i vid retur.
      const aiPop = m.querySelector("#m-ai-pop");
      const closeAiPop = () => aiPop.classList.add("hidden");
      const hintPrompt = () => { const v = vals(); return buildHintPrompt(v.f || f, v.b || b); };
      // Är en AI vald i profilen hoppar vi över menyn – knappen säger redan vart den
      // leder. Annars fälls de tre valen ut som förut.
      m.querySelector("#m-ai-help").onclick = (e) => {
        e.stopPropagation();
        const pref = aiPref();
        if (pref) { runAiChoice(pref, hintPrompt(), "minnesregel-ai"); return; }
        aiPop.classList.toggle("hidden");
      };
      const valjAi = (val) => {
        closeAiPop();
        if (m.querySelector("#m-ai-remember").checked) { setAiPref(val); track("ai-val-sparat/" + val); }
        runAiChoice(val, hintPrompt(), "minnesregel-ai");
      };
      m.querySelector("#m-ai-claude").onclick = () => valjAi("claude");
      m.querySelector("#m-ai-gpt").onclick = () => valjAi("gpt");
      m.querySelector("#m-ai-copy").onclick = (e) => { e.stopPropagation(); valjAi("copy"); };
      // Stäng vid tryck utanför – samma mönster som prio-dropdownen i statistiken.
      m.addEventListener("pointerdown", (e) => {
        if (aiPop.classList.contains("hidden")) return;
        if (e.target.closest("#m-ai-pop") || e.target.closest("#m-ai-help")) return;
        closeAiPop();
      });

      {
        const sb = m.querySelector("#m-speak");
        wireSpeakButton(sb, () => vals().f || f, () => (forms ? vals().fo : ""), "uttala-redigera");
        // Visas/döljs när man skriver om ordet – ljudet kan försvinna eller dyka upp.
        m.querySelector("#m-front").addEventListener("input", () => {
          sb.classList.toggle("hidden", !canSpeakText(vals().f || f, talLang));
        });
      }
      if (explore) m.querySelector("#m-globe").onclick = () => {
        const v = vals();
        // Samma SÄKRA väg som fan-menyns Webbsök (window.open, med location.href-fallback +
        // markExternalNav) i stället för rå window.open – annars kunde retur ge vit skärm.
        // Böjningen tas från det LEVANDE fältet: har man just skrivit in den gäller
        // frågan den, och har man rensat den följer den inte med.
        openExternal(googleAiExploreUrl(v.f || f, forms ? v.fo : ""), true); // knapptryck = äkta tapp → overlay
      };
      m.querySelector("#m-ok").onclick = () => {
        const v = vals();
        const chosenLid = lessonSel ? lessonSel.value : lessonId;
        closeModal();
        resolve(v.f && v.b ? { front: v.f, back: v.b, hint: v.h, form: v.fo, tr: v.tl, lessonId: chosenLid, prio: curPrio } : null);
      };
    };
    open(front, back, hint, form, tr);
  });
}

function confirmPrimary(title, message, okLabel) {
  return new Promise((resolve) => {
    const m = openModal(`
      <h3>${esc(title)}</h3>
      <p class="modal-hint">${esc(message)}</p>
      <div class="modal-actions">
        <button class="btn-secondary" id="m-cancel">Avbryt</button>
        <button class="btn-primary" id="m-ok">${esc(okLabel)}</button>
      </div>`);
    m.querySelector("#m-cancel").onclick = () => { closeModal(); resolve(false); };
    m.querySelector("#m-ok").onclick = () => { closeModal(); resolve(true); };
  });
}

// Som confirmDanger men kräver att man skriver en bekräftelsefras. Används när det som
// försvinner är stort nog att man ska behöva stanna upp: ett område med innehåll.
// Knappen är låst tills frasen stämmer (gemener/versaler och extra mellanslag spelar
// ingen roll), och Enter i fältet raderar inte – man måste trycka på knappen.
// =========================================================================
//  Färdigt innehåll (bibliotek)
// =========================================================================
// Paketen ligger som statiska filer i repot (data/bibliotek/), inte som dolda områden
// i databasen: appen prenumererar bara på egen profil, innehållet hör hemma i git och
// service workern cachar det offline. Den som hämtar får en KOPIA – inget synkas
// tillbaka, och inget kan skriva över det användaren själv ändrat.
let libIndex = null;        // null = ej hämtat än · [] = inga paket
const libCache = {};        // id -> paketet, hämtas en gång per session
function loadLibrary() {
  if (libIndex) return Promise.resolve(libIndex);
  return fetch(`data/bibliotek/index.json?v=${APP_VERSION}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => { libIndex = (j && j.paket) || []; return libIndex; })
    .catch(() => { libIndex = []; return libIndex; });
}
function libForSubject() {
  const bas = String(subjectLang(currentSubject) || "").split("-")[0].toLowerCase();
  return bas ? (libIndex || []).filter((p) => p.lang === bas) : [];
}
// Menyvalet och reklamkortet syns bara när det FINNS något att hämta för språket.
function uppdateraBibliotekUI() {
  const btn = $("library-btn");
  if (btn) btn.classList.toggle("hidden", !libForSubject().length);
  const kort = $("lib-promo");
  if (kort) kort.classList.toggle("hidden", !libForSubject().length);
}
function openLibrary() {
  const paket = libForSubject();
  if (!paket.length) return;
  track("bibliotek/oppnat");
  // Ikonen kommer från paketet (emoji i index.json) – den gör raden till ett kort man
  // ser att man kan trycka på, i stället för ännu ett stycke text i dialogen.
  const items = paket.map((p) => `
    <button type="button" class="lib-pkg" data-id="${esc(p.id)}">
      <span class="lib-ico" aria-hidden="true">${esc(p.ikon || "📚")}</span>
      <span class="lib-txt">
        <span class="lib-t">${esc(p.namn)}</span>
        <span class="lib-m">${p.lektioner} lektioner · ${p.ord} ord</span>
        <span class="lib-d">${esc(p.beskrivning || "")}</span>
      </span>
    </button>`).join("");
  const m = openModal(`
    <h3>Färdigt innehåll</h3>
    <p class="modal-hint">Kurerade ordlistor att lägga till här. Du får en egen kopia som du kan ändra i.</p>
    ${items}
    <div class="modal-actions"><button class="btn-secondary" id="m-cancel">Stäng</button></div>`);
  m.querySelector("#m-cancel").onclick = closeModal;
  m.querySelectorAll(".lib-pkg").forEach((b) =>
    b.onclick = () => openLibraryPackage(paket.find((p) => p.id === b.dataset.id)));
}
function openLibraryPackage(meta) {
  if (!meta) return;
  const visa = (pkg) => {
    const lektioner = pkg.lektioner.map((l) =>
      `<div class="lib-lesson"><span>${esc(l.namn)}</span><span>${l.kort.length}</span></div>`).join("");
    const ord = pkg.lektioner.reduce((n, l) => n + l.kort.length, 0);
    const m = openModal(`
      <h3>${esc(pkg.namn)}</h3>
      <p class="modal-hint">${esc(pkg.beskrivning || "")}</p>
      <div class="lib-lessons">${lektioner}</div>
      <p class="modal-hint">Lektionerna läggs till <b>pausade</b>. Vill du börja smalt – filtrera på prio i stället för att välja bort ord.</p>
      <div class="modal-actions">
        <button class="btn-secondary" id="m-cancel">Avbryt</button>
        <button class="btn-primary" id="lib-add">Lägg till ${ord} ord</button>
      </div>`);
    m.querySelector("#m-cancel").onclick = closeModal;
    m.querySelector("#lib-add").onclick = () => hamtaPaket(pkg);
  };
  if (libCache[meta.id]) return visa(libCache[meta.id]);
  fetch(`data/bibliotek/${meta.id}.json?v=${APP_VERSION}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((pkg) => { if (!pkg) return toast("Kunde inte hämta paketet", 3000, "error");
                     libCache[meta.id] = pkg; visa(pkg); })
    .catch(() => toast("Kunde inte hämta paketet", 3000, "error"));
}
// Går via SAMMA maskineri som CSV-importen: dubbletter mot hela området hoppas över,
// lektioner med samma namn slås ihop, nya lektioner kommer in pausade.
function hamtaPaket(pkg) {
  const subject = freshSubject();
  if (!subject) return;
  const records = [];
  pkg.lektioner.forEach((l) => l.kort.forEach((k) => records.push({
    sektion: l.namn, front: k.f, back: k.b, fav: false, hint: k.h || "",
    prio: k.p === 1 || k.p === 2 || k.p === 3 ? k.p : null, form: k.form || "", tr: k.tr || "",
  })));
  const plan = buildImportPlan(subject, records);
  closeModal();
  if (!plan.wordCount) { toast("Inget nytt – allt fanns redan", 3000); return; }
  track("bibliotek/hamtat/" + pkg.id);
  commitImport(subject, plan)
    .then(() => flash(`Lade till ${plan.wordCount} ord i ${plan.list.length} lektioner ✓`, 3000))
    .catch((e) => { writeError(e); toast("Kunde inte lägga till: " + (e.code || e.message), 5000, "error"); });
}

function confirmDangerTyped(title, message, phrase) {
  return new Promise((resolve) => {
    const m = openModal(`
      <h3>${esc(title)}</h3>
      <p class="modal-hint">${esc(message)}</p>
      <label>Skriv <b>${esc(phrase)}</b> för att bekräfta</label>
      <input type="text" id="m-phrase" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="${esc(phrase)}" />
      <div class="modal-actions">
        <button class="btn-secondary" id="m-cancel">Avbryt</button>
        <button class="btn-danger" id="m-ok" disabled>Ta bort</button>
      </div>`);
    const inp = m.querySelector("#m-phrase"), ok = m.querySelector("#m-ok");
    const matchar = () => inp.value.trim().toLowerCase().replace(/\s+/g, " ") === phrase.toLowerCase();
    inp.addEventListener("input", () => { ok.disabled = !matchar(); });
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });
    m.querySelector("#m-cancel").onclick = () => { closeModal(); resolve(false); };
    ok.onclick = () => { if (!matchar()) return; closeModal(); resolve(true); };
    setTimeout(() => inp.focus(), 50);
  });
}

function confirmDanger(title, message, okLabel = "Ta bort") {
  return new Promise((resolve) => {
    const m = openModal(`
      <h3>${esc(title)}</h3>
      <p class="modal-hint">${esc(message)}</p>
      <div class="modal-actions">
        <button class="btn-secondary" id="m-cancel">Avbryt</button>
        <button class="btn-danger" id="m-ok">${esc(okLabel)}</button>
      </div>`);
    m.querySelector("#m-cancel").onclick = () => { closeModal(); resolve(false); };
    m.querySelector("#m-ok").onclick = () => { closeModal(); resolve(true); };
  });
}

function actionSheet(title, actions, message) {
  return new Promise((resolve) => {
    const btns = actions
      .map((a, i) => `<button class="sheet-btn ${a.danger ? "danger" : ""}" data-i="${i}">${esc(a.label)}</button>`)
      .join("");
    const msg = message ? `<p class="modal-hint">${esc(message)}</p>` : "";
    const m = openModal(`<h3>${esc(title)}</h3>${msg}${btns}
      <div class="modal-actions"><button class="btn-secondary" id="m-cancel">Avbryt</button></div>`);
    m.querySelector("#m-cancel").onclick = () => { closeModal(); resolve(null); };
    m.querySelectorAll(".sheet-btn").forEach((b) => {
      b.onclick = () => { closeModal(); resolve(actions[+b.dataset.i].value); };
    });
  });
}

// Språk som skrivs från höger till vänster. Blandas de med latinsk text på samma rad
// kan en kopia ta den VISUELLA ordningen i stället för den logiska – då slås rader
// ihop och latinska svansar bryts loss. Därför ber AI-prompten om ett kodblock för
// de här språken, och parseLines lagar det som ändå går att laga.
const RTL_LANGS = new Set(["ar", "fa", "he", "ur", "ps", "sd", "ckb", "yi", "dv", "ug"]);
function isRtlLang(code) { return RTL_LANGS.has(String(code || "").split("-")[0].toLowerCase()); }

// Tappad radbrytning: varje glosrad slutar på ;1/;2/;3, så en prio-siffra följd av mer
// text är två glosor på samma rad – oavsett om kopian satte ett mellanslag emellan
// eller inte. Resten måste själv innehålla ett semikolon för att räknas som en ny
// glosa, vilket skyddar en äkta baksida: "avgår 12;13 varje dag" delas inte (siffra
// följer siffra), och inte heller "klart;1" sist på raden (inget efter).
function splitGlued(line) {
  const re = /;([123])(?=\s*[^\s\d])/;
  const ut = [];
  let rest = line;
  for (let varv = 0; varv < 200; varv++) {
    const m = re.exec(rest);
    if (!m) break;
    const brytpunkt = m.index + m[0].length;
    const svans = rest.slice(brytpunkt).trim();
    if (!svans.includes(";")) break;   // resten är ingen egen glosa – lämna raden hel
    ut.push(rest.slice(0, brytpunkt));
    rest = svans;
  }
  ut.push(rest);
  return ut.flatMap(delaUtanPrio);
}

// Andra passet: gränser där prion SAKNAS. Glömmer AI:n prio på en rad finns ingen
// ";1" att dela vid, och raden klibbar ihop med nästa:
//   "bun (bună, buni);bra rău;dålig;1"  →  "bun (bună, buni);bra" + "rău;dålig;1"
// En glosa har högst tre fält (front;back;prio), så fler fält betyder hopklistring.
// Gränsen ligger vid sista mellanslaget i mittfältet: där slutar en baksida och
// nästa framsida börjar.
function delaUtanPrio(bit) {
  if (bit.includes("{")) return [bit];        // böjningsklammer gör fälträkningen otillförlitlig
  const f = bit.split(";");
  if (f.length <= 3) return [bit];
  const ut = [];
  let i = 0;
  while (f.length - i > 3) {
    const mitt = f[i + 1], sp = mitt.lastIndexOf(" ");
    if (sp < 0) break;                        // inget mellanslag = ingen gräns att hitta
    ut.push(f[i] + ";" + mitt.slice(0, sp));
    f[i + 1] = mitt.slice(sp + 1);
    i++;
  }
  ut.push(f.slice(i).join(";"));
  return ut;
}

// Höger-vänster-språk: ordet på EGEN rad, resten på nästa.
//
//   سلام
//   hej;1
//
// iPhones urklipp kastar om tecken när RTL och latinsk text delar rad – "vit" tappade
// sitt t och ett persiskt ord vävdes in mitt i baksidan. Ligger de på var sin rad har
// varje rad en enda riktning och det finns ingenting att kasta om. Ihopparningen görs
// BARA för RTL-ämnen: i övriga språk är en rad utan semikolon skräp (en rubrik man
// råkat få med), och den ska fortsätta ignoreras.
// Höger-vänster-tecken (arabiska/hebreiska block + presentationsformer). ZWNJ och
// riktningsmarkörer räknas som luft: de sitter inuti persiska ord (همیشه‌سبز).
const RTL_CHAR = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const RTL_LUFT = "[\\s\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069]*";
// Tecken som får hänga kvar på ordets sida när raden delas: avslutande klammer,
// parentes och skiljetecken hör till ordet, inte till den svenska översättningen.
// Utan dem stannade delningen vid "…درخت‌ها}träd" – klammern stod i vägen.
const RTL_SVANS = "[\\s\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069}\\)\\]»\u201d'،؛.,:!?]*";
const RTL_KLISTER = [
  // "…;1گیاه" – nästa glosas ord har klistrats på föregående svans.
  new RegExp(`(;[123])${RTL_LUFT}(?=${RTL_CHAR.source})`, "g"),
  // "درختträd {…};derakht;1" – ordet har klistrats ihop med sin egen svans.
  new RegExp(`(${RTL_CHAR.source}${RTL_SVANS})(?=[A-Za-zÅÄÖåäö])`, "g"),
];
// Urklippet tappar ibland radbrytningen mellan ordet och svansen, trots att raderna
// var rena var för sig. Skriften byter då mitt i raden – och just det gör det säkert
// att dela där: ett persiskt ord och en svensk översättning hör aldrig ihop på samma
// rad i det här formatet. Räddar raderna som annars bara hade blivit en varning.
function delaRtlRader(rader) {
  return rader.flatMap((rad) =>
    RTL_KLISTER.reduce((r, re) => r.replace(re, "$1\n"), rad).split("\n").map((r) => r.trim()).filter(Boolean));
}
function parRTLrader(rader) {
  if (!isRtlLang(subjectLang(currentSubject))) return rader;
  rader = delaRtlRader(rader);
  // Saknar HELA klippet semikolon har AI:n hoppat över prion på varannan rad. Då är
  // paren entydiga (rad 1 ord, rad 2 svenska) och alternativet vore att tappa allt.
  const utanPrio = !rader.some((r) => r.includes(";"));
  const ut = [];
  for (let i = 0; i < rader.length; i++) {
    const rad = rader[i], nasta = rader[i + 1];
    if (rad && !rad.includes(";") && nasta && (utanPrio || nasta.includes(";"))) { ut.push(slaIhopRTL(rad, nasta)); i++; }
    else ut.push(rad);
  }
  return ut;
}
// Böjningen står på ORDETS rad ({نان‌ها} efter نان) – den hör till det utländska ordet
// och får inte ligga på den svenska raden, för då blandas skrifterna igen. Här flyttas
// den in i svansen före prion, så att resten av parsningen ser samma format som alltid.
function slaIhopRTL(ord, svans) {
  const m = ord.match(/\s*\{([^}]*)\}\s*$/);
  if (!m) return ord + ";" + svans;
  const boj = ";{" + m[1].trim() + "}";
  const p = svans.match(/;[123]\s*$/);
  return ord.slice(0, m.index).trim() + ";"
    + (p ? svans.slice(0, p.index) + boj + p[0] : svans + boj);
}

// Urklippet på iOS kastar om höger-vänster-skrift: tecken byter plats mellan
// intilliggande rader ("گگیاه", "hل"). Ingen parsning i världen kan gissa sig till
// originalet. Enda immuniteten är att texten aldrig innehåller höger-vänster-skrift –
// då finns ingenting för bidi-algoritmen att kasta om. Därför ber prompten om ordet
// som Unicode-escapes, och här packas de upp igen. Accepterar både \u062f, \u{62f}
// och U+062F, och lämnar allt annat orört – ett ämne kan mycket väl ha både
// escape-rader och vanliga rader i samma klipp.
function avkodaEscapes(text) {
  return text.replace(/\\u\{([0-9a-fA-F]{2,6})\}|\\u([0-9a-fA-F]{4})|U\+([0-9a-fA-F]{4,6})/g,
    (hel, a, b, c) => {
      const kod = parseInt(a || b || c, 16);
      return kod > 0 && kod <= 0x10ffff ? String.fromCodePoint(kod) : hel;
    });
}

function parseLines(text) {
  if (isRtlLang(subjectLang(currentSubject))) text = avkodaEscapes(text);
  const rader = text
    // Alla radseparatorer, inte bara \n: CRLF, ensam CR (äldre klipp), NEL och
    // Unicodes LS/PS – en enda oväntad separator gjorde annars hela klippet till EN rad.
    .replace(/\r\n|[\r\u0085\u2028\u2029]/g, "\n")
    .split("\n")
    .flatMap(splitGlued)
    .join("\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return parRTLrader(rader)
    .map((line) => {
      const i = line.indexOf(";");
      if (i < 0) return null;
      const front = line.slice(0, i).trim();
      let back = line.slice(i + 1).trim();
      // Valfri tredje kolumn: slutar raden på ;1 ;2 eller ;3 tolkas det som prio.
      // Allt annat efter första ; räknas som baksida (som får innehålla ;).
      let prio = null;
      const j = back.lastIndexOf(";");
      if (j >= 0) {
        const tail = back.slice(j + 1).trim();
        if (tail === "1" || tail === "2" || tail === "3") {
          prio = parseInt(tail, 10);
          back = back.slice(0, j).trim();
        }
      }
      // Valfri böjning i klammer efter baksidan:
      //   casă (f);hus;{o casă, două case};1
      // Klammern tas alltid emot, även när ämnet har böjning avslaget – annars
      // tappas innehåll om man klistrar in innan flaggan slagits på.
      let form = null;
      const fm = back.match(/;?\s*\{([^}]*)\}\s*/);
      if (fm) {
        form = fm[1].trim() || null;
        back = (back.slice(0, fm.index) + back.slice(fm.index + fm[0].length)).replace(/;\s*$/, "").trim();
      }
      // Translittereringsspråk (persiska): det som står EFTER svenskan är uttalet.
      //   سلام
      //   hej;salâm;1
      let tr = null;
      if (subjectUsesTranslit()) {
        const d = back.indexOf(";");
        if (d >= 0) { tr = back.slice(d + 1).trim() || null; back = back.slice(0, d).trim(); }
      }
      if (!front || !back) return null;
      const out = { front, back };
      if (form) out.form = form;
      if (tr) out.tr = tr;
      if (prio) out.prio = prio;
      return out;
    })
    .filter(Boolean);
}

// flash = flyktig bekräftelse. Går numera till den enhetliga snackbaren nere (info),
// i stället för den tunna topp-raden (#status-banner, som nu bara visar systemstatus).
function flash(msg, ms = 2000) { toast(msg, ms); }

// Achievement-banner som glider in ovanifrån vid milstolpe. kind: "day" | "week".
let achTimer = null;
function dismissAchievement() {
  const el = $("achievement");
  if (!el) return;
  el.classList.remove("show"); // glider tillbaka upp (transform-transition 0.55s)
  setTimeout(() => el.remove(), 600);
}
// Dagsmilstolpar per NIVÅ-index (inte fast antal, eftersom nivåerna är inställbara).
// Översta nivån firas med konfetti (extra stort).
const DAY_TIER_STYLE = [
  { emoji: "💪", sub: "Bra jobbat!", confetti: false },
  { emoji: "⚡️", sub: "Du är på rull!", confetti: false },
  { emoji: "🥇", sub: "Helt magiskt!", confetti: true },
];
function showAchievement(kind, n) {
  dismissAchievement();
  const old = $("achievement"); if (old) old.remove();
  clearTimeout(achTimer);
  const isWeek = kind === "week";
  const idx = isWeek ? -1 : dayTiers().indexOf(n); // vilken nivå (0/1/2) som passerades
  const ms = isWeek ? null : (DAY_TIER_STYLE[idx] || DAY_TIER_STYLE[0]);
  const confetti = isWeek || (ms && ms.confetti);
  const el = document.createElement("div");
  el.id = "achievement";
  el.className = "ach-banner " + (isWeek ? "ach-week" : "ach-day");
  if (isWeek) {
    el.innerHTML = `<div class="ach-confetti"></div>
      <div class="ach-badge">🏆</div>
      <div class="ach-txt"><b>${weeklyGoal()} olika kort denna vecka</b><span>Smått overkligt!</span></div>`;
  } else {
    el.innerHTML = `${confetti ? `<div class="ach-confetti"></div>` : ""}
      <div class="ach-badge">${ms.emoji}</div>
      <div class="ach-txt"><b>${n} olika kort idag!</b><span>${ms.sub}</span></div>`;
  }
  document.body.appendChild(el);
  if (confetti) {
    const cf = el.querySelector(".ach-confetti");
    const cols = ["#fff", "#5b8cff", "#8fbf5a", "#ffd24a", "#ff8a3d"];
    for (let i = 0; i < 12; i++) {
      const s = document.createElement("i");
      s.style.left = (8 + i * 7.5) + "%";
      s.style.background = cols[i % cols.length];
      s.style.animationDelay = (0.1 + (i % 4) * 0.05) + "s";
      cf.appendChild(s);
    }
  }
  requestAnimationFrame(() => el.classList.add("show"));
  el.addEventListener("click", dismissAchievement);
  achTimer = setTimeout(dismissAchievement, kind === "week" ? 3000 : 4200);
}

// Stiliserade ikoner (två omlott-rutor = kopiera; bock = klar)
const COPY_ICON_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>`;
// Stiliserad papperskorg (currentColor → vit mot rött, muted/röd i modaler) – används överallt
const TRASH_ICON_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5v2"/><path d="M6.5 7l.8 12a2 2 0 0 0 2 1.9h5.4a2 2 0 0 0 2-1.9l.8-12"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>`;
const CHECK_ICON_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>`;
// Jordglob – samma motiv som globknappen på kortets baksida (Utforska)
const GLOBE_ICON_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.9 5.7 3.9 9s-1.4 6.4-3.9 9c-2.5-2.6-3.9-5.7-3.9-9s1.4-6.4 3.9-9z"/></svg>`;

/* Stiliserade SVG-ikoner (utbyte av utvalda emoji). Storlek styrs via CSS (.ic-svg). */
const _ICL = 'class="ic-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const IC_SEARCH = `<svg ${_ICL}><circle cx="11" cy="11" r="6"/><line x1="15.4" y1="15.4" x2="19.2" y2="19.2"/></svg>`;
const IC_EDIT   = `<svg ${_ICL}><g transform="translate(2.05 0.1) scale(0.88)"><path d="M4 20h4L18.5 9.5a2 2 0 0 0-3-3L5 17z"/><line x1="14" y1="7" x2="17" y2="10"/></g></svg>`;
const IC_MIC    = `<svg ${_ICL}><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M6 11a6 6 0 0 0 12 0"/><line x1="12" y1="17" x2="12" y2="21"/><line x1="9" y1="21" x2="15" y2="21"/></svg>`;
const IC_LOCK   = `<svg ${_ICL}><rect x="5" y="10.5" width="14" height="10" rx="2.2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/></svg>`;
const IC_IMPORT = `<svg ${_ICL}><polyline points="8,8 12,4 16,8"/><line x1="12" y1="4" x2="12" y2="15"/><path d="M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"/></svg>`;
// Menyvalen ska ha samma ikonbox allihop. En glyf i textnoden (＋, 📄) får ingen
// del av flex-gapet, så de raderna satt tätare än de med SVG – därför egna ikoner.
const IC_PLUS   = `<svg ${_ICL}><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`;
const IC_DOC    = `<svg ${_ICL}><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><polyline points="14,3 14,8 19,8"/><line x1="8.5" y1="13" x2="15.5" y2="13"/><line x1="8.5" y1="16.5" x2="13" y2="16.5"/></svg>`;
const IC_DOWNLOAD = `<svg ${_ICL}><polyline points="8,12 12,16 16,12"/><line x1="12" y1="4" x2="12" y2="16"/><path d="M5 16v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2"/></svg>`;
const IC_LOOKUP = `<svg ${_ICL}><circle cx="11" cy="11" r="6"/><line x1="15.4" y1="15.4" x2="19.2" y2="19.2"/><line x1="11" y1="8.4" x2="11" y2="13.6"/><line x1="8.4" y1="11" x2="13.6" y2="11"/></svg>`;
const IC_SPEAK  = `<svg class="ic-svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 9.5h3.5L12 5.5v13L7.5 14.5H4z"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M15.5 9.2a4 4 0 0 1 0 5.6"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M18 6.8a7.2 7.2 0 0 1 0 10.4"/></svg>`;
const IC_PLAY   = `<svg class="ic-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5z"/></svg>`;
const IC_PAUSE  = `<svg class="ic-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="7" y="5" width="3.6" height="14" rx="1.4"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.4"/></svg>`;
(function setStaticIcons() {
  const set = (id, html) => { const el = $(id); if (el) el.innerHTML = html; };
  set("lessons-search-btn", IC_SEARCH);
  set("editor-search-btn", IC_SEARCH);
  set("edit-subject", IC_EDIT);
  set("rename-lesson", IC_EDIT);
  set("speak-btn", IC_SPEAK);
  set("add-lesson", IC_PLUS + " Ny lektion");
  set("import-csv", IC_IMPORT + " Importera CSV");
  set("dl-template", IC_DOC + " Ladda ner CSV-mall");
  set("library-btn", IC_DOWNLOAD + " Hämta färdigt innehåll");
  set("translate-subject", IC_LOOKUP + " Slå upp &amp; lägg till ord");
  const asr = document.querySelector("#autospeak-row > span");
  if (asr) asr.innerHTML = IC_SPEAK + " Automatisk uppläsning";
  const hf = document.querySelector('.mode-opt[data-mode="hf"]');
  if (hf) hf.innerHTML = IC_MIC + ' Handsfree <span class="beta">beta</span>';
})();

// Scroll-skugga i toppen av en scrollcontainer. En egen 0-höjds-remsa (.scroll-shadow)
// läggs PRECIS före containern – utanför dess bottenmask, som annars klipper bort en
// skugga ritad inuti. Baslinjen kan förskjutas (_shadowBase) för listor med dolt sökfält
// vid vila, så skuggan inte ligger på i viloläget.
function attachScrollShadow(scrollEl) {
  if (!scrollEl || scrollEl._shadowSync) return;
  const strip = document.createElement("div");
  strip.className = "scroll-shadow";
  scrollEl.parentNode.insertBefore(strip, scrollEl);
  scrollEl._shadowStrip = strip;
  // Baslinje + buffert (6px) så skuggan aldrig blinkar till över ett just framscrollat
  // sökfält (t.ex. vid en liten iOS-scrollknuff när fältet visas/får fokus).
  const sync = () => strip.classList.toggle("on", scrollEl.scrollTop > (scrollEl._shadowBase ? scrollEl._shadowBase() : 0) + 6);
  scrollEl.addEventListener("scroll", sync, { passive: true });
  scrollEl._shadowSync = sync;
}
function clearListShadow(el) { if (el && el._shadowSync) el._shadowSync(); } // re-synka skuggan efter omritning

// Sökfält som lever överst i den scrollande listan (iOS-stil, à la Things/Mail): dolt
// vid vila (listan startar scrollad förbi fältet), scrolla fram det / tryck knappen för
// att visa, hårt drag i toppen ger fokus (med den lilla förstoringsglas-hinten). Stäng =
// scrolla bort fältet igen. Fältet ligger utanför listans innerHTML → överlever omritning.
function setupScrollSearch(scrollEl, rowEl, inputEl, btnEl, trackEv) {
  if (!scrollEl || !rowEl) return null;
  attachScrollShadow(scrollEl);
  const fieldH = () => rowEl.offsetHeight || 52;
  scrollEl._shadowBase = fieldH;                          // skuggans baslinje = dolt-fält-offset
  const revealed = () => scrollEl.scrollTop < fieldH() - 4;
  const smooth = () => (prefersReducedMotion ? "auto" : "smooth");
  const reveal = (focus) => {
    // Fokusera SYNKRONT i gesten (annars visar iOS inget tangentbord) + preventScroll så
    // fokus inte knuffar scrollen. Sen mjuk in-scroll. Skuggan tvingas av (fältet är framme).
    if (focus) { try { inputEl.focus({ preventScroll: true }); } catch (_) { inputEl.focus(); } }
    scrollEl.scrollTo({ top: 0, behavior: smooth() });
    if (scrollEl._shadowStrip) scrollEl._shadowStrip.classList.remove("on");
    syncBtn();
  };
  // Stäng = gå UT ur sökläge: rensa fältet (→ tillbaka till vanlig lista), blur:a och
  // scrolla bort det. Rensningen triggar input-eventet så listan ritas om normalt.
  const hide = () => {
    if (inputEl.value) { inputEl.value = ""; inputEl.dispatchEvent(new Event("input", { bubbles: true })); }
    inputEl.blur();
    ensureScrollable();
    scrollEl.scrollTo({ top: fieldH(), behavior: smooth() });
    syncBtn();
  };
  const hideAtRest = () => { ensureScrollable(); scrollEl.scrollTop = fieldH(); if (scrollEl._shadowSync) scrollEl._shadowSync(); syncBtn(); };
  // Garantera att fältet alltid GÅR att scrolla bort: listan får minst container-höjd,
  // så det finns minst fieldH att scrolla även på korta listor (annars fastnar fältet synligt).
  const listEl = scrollEl.querySelector(".list");
  const ensureScrollable = () => { if (listEl) listEl.style.minHeight = scrollEl.clientHeight + "px"; };
  const syncBtn = () => btnEl.classList.toggle("active", revealed() || !!inputEl.value);
  // Tryck på 🔍 = växla: dolt → visa fältet + fokus (tangentbord upp); synligt → stäng
  // (rensa + scrolla bort = tillbaka till vanligt läge).
  btnEl.onclick = () => { if (revealed()) hide(); else reveal(true); };
  scrollEl.addEventListener("scroll", syncBtn, { passive: true });
  // Medan fältet har fokus ska rubrikskuggan aldrig ligga över det.
  inputEl.addEventListener("focus", () => { if (scrollEl._shadowStrip) scrollEl._shadowStrip.classList.remove("on"); });
  // OBS: "hårt drag för att söka" är borttaget – det gav envisa iOS-glitchar (fältet
  // hamnade mitt i vyn / markören strandade vid överdrag+fokus). Fältet nås i stället
  // genom att scrolla upp till det (det ligger överst i listan) + trycka, eller via 🔍.
  return { reveal, hide, hideAtRest, revealed };
}
attachScrollShadow($("subjects-list")); // vanlig lista (ingen sök)
const lessonsSearchCtl = setupScrollSearch($("lessons-scroll"), $("lessons-search-row"), $("lessons-search"), $("lessons-search-btn"), "pulltosearch/lektioner");
const editorSearchCtl = setupScrollSearch($("editor-scroll"), $("editor-search-row"), $("editor-search"), $("editor-search-btn"), "pulltosearch/lektion");

// Tydlig, flytande bekräftelse längst ner
// Enhetlig snackbar nere. type: undefined/"info" = accent; "error" = röd + ⚠️.
function toast(msg, ms = 1700, type) {
  const t = document.createElement("div");
  t.className = "toast" + (type === "error" ? " toast-error" : "");
  t.innerHTML = (type === "error" ? '<span class="toast-ico" aria-hidden="true">⚠️</span>' : "") + `<span class="toast-msg">${esc(msg)}</span>`;
  document.body.appendChild(t);
  requestAnimationFrame(() => t.classList.add("show"));
  setTimeout(() => { t.classList.remove("show"); setTimeout(() => t.remove(), 250); }, ms);
}

// Kopiera text till urklipp (med fallback för äldre webbläsare). Visar kvittens.
function copyText(text, iconEl) {
  const done = () => {
    toast("Kopierat till urklipp ✓");
    if (iconEl) { iconEl.innerHTML = CHECK_ICON_SVG; setTimeout(() => { iconEl.innerHTML = COPY_ICON_SVG; }, 1300); }
  };
  const fail = () => toast("Kunde inte kopiera – markera och kopiera manuellt", 3000, "error");
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(fail);
    return;
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.focus(); ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    ok ? done() : fail();
  } catch (_) { fail(); }
}

// Öppna en AI-app. I en hemskärmsinstallerad PWA öppnar iOS vanliga https-länkar
// i en intern webbvy (där man inte är inloggad). Vi försöker därför öppna native-
// appen via dess URL-schema och faller tillbaka på webben i Safari om appen inte
// finns. Om appen öppnas göms sidan (visibilitychange) → då hoppar vi över fallbacken.
function openAiApp(scheme, web) {
  let switched = false;
  const onHide = () => { if (document.visibilityState === "hidden") switched = true; };
  document.addEventListener("visibilitychange", onHide);
  try { window.location.href = scheme; } catch (_) {}
  setTimeout(() => {
    document.removeEventListener("visibilitychange", onHide);
    if (!switched && document.visibilityState === "visible") window.open(web, "_blank");
  }, 1400);
}

// =========================================================================
//  Firebase-skrivningar (CRUD)
// =========================================================================
const TS = firebase.database.ServerValue.TIMESTAMP;

function writeError(err) {
  console.error(err);
  toast("Fel: " + (err.code || err.message), 4000, "error");
}

// Alla innehållsskrivningar går via enqueue() (choke-point). Paths är relativa
// "content/subjects". push().key genereras klientside → riktiga id:n även offline.
function addSubject(name, lang, owner, forms) {
  const k = db.ref("content/subjects").push().key;
  const value = { name, order: Date.now(), createdAt: TS, lang: lang || null, owner: owner || null };
  if (forms) value.forms = true;
  enqueue([{ op: "set", path: k, value }]);
}
function updateSubject(sid, name, lang, owner, forms) {
  enqueue([{ op: "update", path: sid,
             value: { name, lang: lang || null, owner: owner || null, forms: forms ? true : null } }]);
}
function removeSubject(sid) {
  enqueue([{ op: "remove", path: sid }]);
}
function addLesson(sid, name) {
  const k = db.ref(`content/subjects/${sid}/lessons`).push().key;
  enqueue([{ op: "set", path: `${sid}/lessons/${k}`, value: { name, order: Date.now(), createdAt: TS } }]);
}
// Skapar lektion och returnerar dess nyckel direkt (för att kunna lägga kort i den på en gång)
function createLessonReturning(sid, name) {
  const k = db.ref(`content/subjects/${sid}/lessons`).push().key;
  enqueue([{ op: "set", path: `${sid}/lessons/${k}`, value: { name, order: Date.now(), createdAt: TS } }]);
  return k;
}
function renameLesson(sid, lid, name) {
  enqueue([{ op: "update", path: `${sid}/lessons/${lid}`, value: { name } }]);
}
function removeLesson(sid, lid) {
  enqueue([{ op: "remove", path: `${sid}/lessons/${lid}` }]);
}
function addCards(sid, lid, cards) {
  const base = db.ref(`content/subjects/${sid}/lessons/${lid}/cards`);
  const value = {};
  const order = Date.now();
  cards.forEach((c, i) => {
    const card = { front: c.front, back: c.back, order: order + i, createdAt: TS };
    if (c.form) card.form = c.form;
    if (c.tr) card.tr = c.tr;
    if (c.prio === 1 || c.prio === 2 || c.prio === 3) card.prio = c.prio; // default (2) skrivs aldrig
    value[base.push().key] = card;
  });
  return enqueue([{ op: "update", path: `${sid}/lessons/${lid}/cards`, value }]);
}
// Kortets fält skickas som objekt, inte som positionsargument. Listan var uppe i
// sju respektive åtta parametrar, och där blir ett förväxlat argument en tyst bugg
// (böjningen hamnar i prio). Objektet gör också nya fält billiga att lägga till.
// fields: { front, back, hint, form, prio }
function updateCard(sid, lid, cid, fields) {
  // prio: 1/2/3 sparas; null/övrigt tar bort fältet (default 2 lagras aldrig).
  const value = {
    front: fields.front,
    back: fields.back,
    hint: fields.hint || null,
    form: fields.form || null,
    tr: fields.tr || null,   // translitterering, tomt fält tar bort den
    prio: (fields.prio === 1 || fields.prio === 2 || fields.prio === 3) ? fields.prio : null,
  };
  enqueue([{ op: "update", path: `${sid}/lessons/${lid}/cards/${cid}`, value }]);
}
function removeCard(sid, lid, cid) {
  enqueue([{ op: "remove", path: `${sid}/lessons/${lid}/cards/${cid}` }]);
}
// Flytta ett kort till en annan lektion (atomiskt: lägg till nytt + ta bort gammalt).
// SRS följer med automatiskt eftersom inlärningen nycklas på ordet, inte kort-id:t.
// prio måste däremot skickas med explicit – annars tappas den vid flytt.
// fields: { front, back, hint, form, tr, prio } – se kommentaren vid updateCard.
function moveCard(sid, fromLid, toLid, cid, fields) {
  const newKey = db.ref(`content/subjects/${sid}/lessons/${toLid}/cards`).push().key;
  const card = { front: fields.front, back: fields.back, hint: fields.hint || null,
                 order: Date.now(), createdAt: TS };
  if (fields.form) card.form = fields.form;
  if (fields.tr) card.tr = fields.tr;
  if (fields.prio === 1 || fields.prio === 2 || fields.prio === 3) card.prio = fields.prio;
  enqueue([{ op: "batch", updates: {
    [`${sid}/lessons/${toLid}/cards/${newKey}`]: card,
    [`${sid}/lessons/${fromLid}/cards/${cid}`]: null,
  } }]);
}

// =========================================================================
//  CRUD-flöden (UI)
// =========================================================================
async function editSubject(sid) {
  const s = content.find((x) => x.id === sid);
  if (!s) return;
  const res = await askSubject("Redigera ämne", s.name, subjectLang(s), true, !!s.forms);
  if (!res) return;
  if (res.delete) {
    // Säg hur mycket det gäller. "Alla dess lektioner" läses förbi; "3 lektioner och
    // 149 ord" gör det uppenbart att man står i fel dialog. (Tom raderade ett helt
    // område när han skulle ta bort EN lektion.)
    const antalL = s.lessons.length;
    const antalO = s.lessons.reduce((n, l) => n + l.cards.length, 0);
    const omfang = antalL
      ? `${antalL} ${antalL === 1 ? "lektion" : "lektioner"} och ${antalO} ${antalO === 1 ? "ord" : "ord"}`
      : "området";
    const text = `"${s.name}" med ${omfang} tas bort permanent. Vill du bara ta bort en lektion – stäng det här och tryck på lektionen i stället.`;
    // Har området innehåll krävs att man skriver frasen: ett felklick ska inte kunna
    // radera hundratals ord. Tomma område tas bort med ett vanligt ja.
    const ok = antalO > 0
      ? await confirmDangerTyped("Ta bort hela området?", text, "radera ämne")
      : await confirmDanger("Ta bort hela området?", text);
    if (ok) { removeSubject(sid); renderSubjects(); }
    return;
  }
  updateSubject(sid, res.name, res.lang, s.owner || currentUser, res.forms); // behåll befintlig ägare
}

const editorSearch = $("editor-search");

function setupSearchClear(inputEl, onChange) {
  const btn = inputEl.closest(".search-wrap").querySelector(".search-clear");
  const sync = () => btn.classList.toggle("hidden", !inputEl.value);
  inputEl.addEventListener("input", () => { sync(); onChange(); });
  btn.addEventListener("click", () => { inputEl.value = ""; sync(); onChange(); inputEl.focus(); });
  return sync;
}
const syncEditorClear = setupSearchClear(editorSearch, () => { if (activeScreen === "editor") renderEditor(); });

// ---- Sök i hjälpen -------------------------------------------------------
// Hjälptexten är statisk markup, så indexet byggs en gång ur DOM:en: varje <h3> i
// ett .hs-body äger sig själv och allt som följer fram till nästa <h3>. Söket
// matchar BÅDE rubrik och brödtext – den som minns ett ord ur texten men inte
// vilken rubrik det stod under ska ändå hitta rätt.
let helpIndex = null;
function buildHelpIndex() {
  if (helpIndex) return helpIndex;
  helpIndex = [];
  document.querySelectorAll("#help-screen .help-sec").forEach((sec) => {
    const body = sec.querySelector(".hs-body");
    if (!body) return;
    sec._forspel = [];   // ev. innehåll före första rubriken
    let cur = null;
    Array.from(body.children).forEach((el) => {
      if (el.tagName === "H3") {
        cur = { sec, noder: [el], text: el.textContent };
        helpIndex.push(cur);
      } else if (cur) {
        cur.noder.push(el);
        cur.text += " " + el.textContent;
      } else {
        sec._forspel.push(el);
      }
    });
  });
  helpIndex.forEach((a) => { a.text = a.text.toLowerCase(); });
  return helpIndex;
}
function filterHelp(q) {
  const idx = buildHelpIndex();
  const term = (q || "").trim().toLowerCase();
  const intro = document.querySelector("#help-screen .help-intro");
  const wn = $("help-whatsnew");
  const hits = $("help-hits");
  const sektioner = document.querySelectorAll("#help-screen .help-sec");
  if (!term) {
    idx.forEach((a) => a.noder.forEach((n) => { n.hidden = false; }));
    sektioner.forEach((sec) => {
      sec.hidden = false;
      sec.open = false;                       // tillbaka till viloläget
      (sec._forspel || []).forEach((n) => { n.hidden = false; });
      const cnt = sec.querySelector(".hs-cnt");
      if (cnt && cnt.dataset.full) cnt.textContent = cnt.dataset.full;
    });
    if (intro) intro.hidden = false;
    if (wn) wn.hidden = false;
    hits.classList.add("hidden");
    return;
  }
  // Under sökning är inledningen och "Vad är nytt" inte träffar – de tas bort så
  // resultatet börjar högst upp.
  if (intro) intro.hidden = true;
  if (wn) wn.hidden = true;
  let antal = 0;
  const perSektion = new Map();
  idx.forEach((a) => {
    const träff = a.text.includes(term);
    a.noder.forEach((n) => { n.hidden = !träff; });
    if (träff) { antal++; perSektion.set(a.sec, (perSektion.get(a.sec) || 0) + 1); }
  });
  sektioner.forEach((sec) => {
    const n = perSektion.get(sec) || 0;
    sec.hidden = n === 0;
    sec.open = n > 0;                          // fäll ut det som matchar
    (sec._forspel || []).forEach((el) => { el.hidden = n === 0; });
    const cnt = sec.querySelector(".hs-cnt");
    if (cnt) {
      if (!cnt.dataset.full) cnt.dataset.full = cnt.textContent;
      cnt.textContent = n;
    }
  });
  hits.classList.remove("hidden");
  hits.textContent = antal
    ? `${antal} av ${idx.length} avsnitt`
    : `Inget matchade ”${q.trim()}”`;
}
const helpSearch = $("help-search");
const syncHelpClear = setupSearchClear(helpSearch, () => filterHelp(helpSearch.value));

// 🔍-knappen i editorn hanteras nu av setupScrollSearch (editorSearchCtl) – sökfältet
// lever överst i den scrollande ordlistan i stället för i en egen utfällbar toolbar.
const syncLessonsClear = setupSearchClear($("lessons-search"), () => { if (activeScreen === "lessons") renderLessons(); });

let editorSort = "added"; // added | front-az | back-az | weak-front | weak-back

function openEditor(lessonId) {
  currentLessonId = lessonId;
  editorSearch.value = ($("lessons-search").value || "").trim();
  syncEditorClear();
  editorSort = "added";
  renderEditor();
  // Sökfältet ligger framme om ett filter följde med hit (från globala söket), annars dolt.
  const hasFilter = !!editorSearch.value;
  requestAnimationFrame(() => {
    if (!editorSearchCtl) return;
    if (hasFilter) editorSearchCtl.reveal(false); else editorSearchCtl.hideAtRest();
  });
  // Säker hållpunkt, EFTER att activeScreen/currentLessonId är satta – annars sparas
  // platsen som ämnesvyn och man återvänder inte till lektionen man just öppnade.
  maybeReloadForUpdate();
}

// Språknamn för etiketter (gemener), t.ex. "italienska"
function currentForeignLabel() {
  const lang = subjectLang(currentSubject);
  return lang ? langLabel(lang).toLowerCase() : "utländska";
}

const sortCollator = new Intl.Collator("sv", { sensitivity: "base" });
function weakKey(c, dir) {
  const e = getEntry(c, dir);
  return (e.box || 0) * 1e15 + (e.due || 0); // lägst låda (svagast) först
}
// Vilken låda (styrka) som visas på ett kort i editorn. Vid "svagast"-sortering
// speglar den den riktningen; annars den svagaste av de två riktningarna.
function strengthBox(c) {
  const fb = getEntry(c, "f2b").box || 0;
  const bb = getEntry(c, "b2f").box || 0;
  if (editorSort === "weak-front") return fb;
  if (editorSort === "weak-back") return bb;
  return Math.min(fb, bb);
}
function sortedCards(lesson) {
  const cs = [...lesson.cards];
  switch (editorSort) {
    case "front-az": return cs.sort((a, b) => sortCollator.compare(a.front, b.front));
    case "back-az": return cs.sort((a, b) => sortCollator.compare(a.back, b.back));
    case "weak-front": return cs.sort((a, b) => weakKey(a, "f2b") - weakKey(b, "f2b"));
    case "weak-back": return cs.sort((a, b) => weakKey(a, "b2f") - weakKey(b, "b2f"));
    case "prio-desc": return cs.sort((a, b) => cardPrio(a) - cardPrio(b) || sortCollator.compare(a.front, b.front));
    default: return cs.sort(byOrder);
  }
}

$("sort-btn").onclick = async () => {
  const fl = currentForeignLabel();
  const opts = [
    { label: "Först tillagda", value: "added" },
    { label: "Prio – fallande", value: "prio-desc" },
    { label: `Alfabetiskt ${fl}`, value: "front-az" },
    { label: "Alfabetiskt svenska", value: "back-az" },
    { label: `Svagast från ${fl}`, value: "weak-front" },
    { label: "Svagast från svenska", value: "weak-back" },
  ].map((o) => ({ ...o, label: (o.value === editorSort ? "✓ " : "") + o.label }));
  const choice = await actionSheet("Sortera", opts);
  if (choice) { editorSort = choice; renderEditor(); }
};

// Färskt ämnesobjekt ur synkade `content` (currentSubject kan peka på en gammal
// kopia efter att Firebase ekat in t.ex. ett ändrat lektionsnamn).
function freshSubject() {
  return (currentSubject && content.find((s) => s.id === currentSubject.id)) || currentSubject;
}

function getCurrentLesson() {
  if (!currentSubject) return null;
  const s = content.find((x) => x.id === currentSubject.id) || currentSubject;
  return s.lessons.find((l) => l.id === currentLessonId) || null;
}

// Minnesregel-prompten. Ber om ett per rad utan inledning, så svaret går att läsa och
// plocka ur direkt – man kopierar ett förslag och klistrar in i fältet.
// Föredragen AI, per profil. Är den satt går "Ta hjälp av AI" direkt dit i stället
// för att först fälla ut tre val. Knappen byter då etikett till målet, så man alltid
// ser vart trycket leder – inget överraskande hopp ur appen.
const AI_PREF_KEY = "flippa-ai-pref-v1"; // profil → "claude" | "gpt" | "copy"
// Inbyggd = appen frågar modellen själv via proxyn. Extern = gamla vägen med prompt
// och inklistring, kvar som jämförelse och som reservväg när kvoten tar slut.
const AI_LAGE_KEY = "flippa-ai-lage";
function aiLage() {
  try { return localStorage.getItem(AI_LAGE_KEY) === "extern" ? "extern" : "inbyggd"; } catch (_) { return "inbyggd"; }
}
function setAiLage(v) { lsSet(AI_LAGE_KEY, v === "extern" ? "extern" : "inbyggd"); }

// Felkoder från proxyn → vad användaren faktiskt behöver veta. Rå leverantörsnamn
// och HTTP-koder ("openrouter 402") säger ingenting för den som bara vill bygga en
// lektion, och avslöjar dessutom vilken tjänst appen råkar använda i dag.
const AI_FEL = {
  budget:      { rubrik: "Dagens AI-budget är slut", text: "Den nollställs i natt. Du kan fråga din egen AI så länge." },
  "for-manga": { rubrik: "För många frågor just nu", text: "Vänta en minut och försök igen." },
  "tjanst-nere": { rubrik: "AI-tjänsten svarar inte", text: "Det är tillfälligt. Försök igen om en stund." },
  nyckel:      { rubrik: "AI-tjänsten släppte inte in oss", text: "Något är fel med uppsättningen – säg till Tom." },
  profil:      { rubrik: "Inbyggd AI är av för den här profilen", text: "Du kan fråga din egen AI i stället." },
  natverk:     { rubrik: "Kunde inte nå AI-tjänsten", text: "Kontrollera nätet och försök igen." },
  "inga-nya":  { rubrik: "Inga nya ord", text: "Modellen hittade inget utöver det du redan har. Prova ett smalare tema." },
  okant:       { rubrik: "Kunde inte fråga modellen", text: "Försök igen, eller fråga din egen AI så länge." },
};

// Lektionsförslag från proxyn. Samma svarsform som uppslaget, så granskningslistan
// behöver bara ett format.
async function foreslaLektion({ tema, antal, undvik }) {
  const user = auth.currentUser;
  if (!user) throw new Error("inte inloggad");
  const lang = subjectLang(currentSubject);
  const r = await fetch(AI_PROXY + "/lektion", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (await user.getIdToken()) },
    body: JSON.stringify({
      tema, antal, undvik, lang,
      profil: currentUser,   // workern håller gästkontot utanför den betalda modellen
      sprakNamn: lang ? langLabel(lang) : "",
      regler: genderPromptNote(lang).trim(),
      bojning: formsOn(),
      uttal: subjectUsesTranslit(),
    }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.fel) {
    const e = new Error(d.fel ? d.fel + (d.status ? " " + d.status : "") : "HTTP " + r.status);
    e.kod = d.kod || "okant";   // översätts till svenska i gränssnittet
    throw e;
  }
  return (d.traffar || [])
    .map((t) => ({
      foreign: (t.ord || "").trim(),
      swedish: (t.oversattning || "").trim(),
      form: (t.bojning || "").trim(),
      tr: (t.uttal || "").trim(),
      prio: [1, 2, 3].includes(t.prio) ? t.prio : null,
    }))
    .filter((c) => c.foreign && c.swedish);
}
const AI_TARGETS = {
  claude: { namn: "Claude",  logo: () => AI_LOGO_CLAUDE, url: (q) => "https://claude.ai/new?q=" + encodeURIComponent(q) },
  gpt:    { namn: "ChatGPT", logo: () => AI_LOGO_GPT,    url: (q) => "https://chatgpt.com/?q=" + encodeURIComponent(q) },
  copy:   { namn: "kopiera frågan", logo: () => '<span class="ai-pop-ico">⧉</span>', url: null },
};
function aiPref() {
  const v = loadLS(AI_PREF_KEY)[unitUser()];
  return AI_TARGETS[v] ? v : null;
}
function setAiPref(v) {
  const all = loadLS(AI_PREF_KEY);
  if (v && AI_TARGETS[v]) all[unitUser()] = v; else delete all[unitUser()];
  lsSet(AI_PREF_KEY, JSON.stringify(all));
}
// Utför ett AI-val. evtBas = eventprefix ("minnesregel-ai"), så statistiken blir
// jämförbar oavsett om valet kom från popupen eller från en sparad inställning.
function runAiChoice(val, prompt, evtBas) {
  const t = AI_TARGETS[val];
  if (!t) return;
  if (t.url) {
    track(evtBas + "/" + (val === "gpt" ? "gpt" : val));
    // Frågan läggs i urklippet ÄVEN när vi öppnar appen med den i länken. ChatGPT-appen
    // slutade hedra ?q= (vår länk är oförändrad sedan v314) och öppnar en tom ruta –
    // då räcker det att hålla in och klistra in i stället för att gå tillbaka och
    // kopiera om. Kostar inget när länken fungerar. Måste ske i tapphändelsen, före
    // navigeringen, annars nekar iOS skrivningen.
    try { if (navigator.clipboard) navigator.clipboard.writeText(prompt).catch(() => {}); } catch (_) {}
    openExternal(t.url(prompt), true);
    return;
  }
  track(evtBas + "-kopierad");
  try { if (navigator.clipboard) navigator.clipboard.writeText(prompt).catch(() => {}); } catch (_) {}
  toast("Frågan kopierad – klistra in i din AI", 2600);
}

function buildHintPrompt(front, back) {
  const lang = currentForeignLabel();
  return `Ge mig ett par förslag på minnesregel som hjälper mig komma ihåg att "${front}" `
    + `betyder "${back}" på ${lang}.\n\n`
    + `Det kan bygga på ljudlikhet, en bild, släktskap med ord jag redan kan – vad som helst `
    + `som ger hjärnan en krok att hänga upp det på.\n\n`
    + `Svara med 2–4 förslag, ett per rad, utan inledning. Varje förslag ska vara kort nog `
    + `att rymmas på två rader i en app.`;
}

// ---- Fyll lektion med AI (dialog → förifyll prompt i Claude/ChatGPT) ----
const AI_COUNT_KEY = "flippa-ai-count"; // minns valt antal mellan gånger
function aiCount() { const v = parseInt(localStorage.getItem(AI_COUNT_KEY), 10); return Number.isFinite(v) ? v : 30; }
function setAiCount(v) { v = Math.max(5, Math.min(100, v)); lsSet(AI_COUNT_KEY, String(v)); return v; }
// Exempelrader i AI-prompten, per språk: ett ENSAMT ord + en FLERORDSFRAS. Paret är
// medvetet valt så – två rader där den andra innehåller ett mellanslag visar skillnaden
// mellan mellanslag (inuti en glosa) och radbrytning (mellan glosor). Med bara ett
// enradsexempel packade mål-LLM:er ibland flera glosor på samma rad.
// Raderna MÅSTE vara konsistenta med GENDER_STRATEGY/GENDER_RULE ovan: bestämd artikel
// för "article"-språk, (m/f/n) för "marker"-språk utan regel, bar form när GENDER_RULE
// redan täcker ordet. Språklistan är dynamisk (allt enheten kan uttala), så språk som
// saknas här får en schematisk fallback i stället – aldrig ett annat språks ord.
const AI_EXAMPLES = {
  // Artikelspråk – exemplet bär bestämd artikel, svenska sidan obestämd form
  it: ["il pane;bröd;1", "buon viaggio;god resa;2"],
  fr: ["le pain;bröd;1", "bonne journée;ha en bra dag;2"],
  es: ["el pan;bröd;1", "buenos días;god morgon;2"],
  pt: ["o pão;bröd;1", "bom dia;god morgon;2"],
  ca: ["el pa;bröd;1", "bon dia;god dag;2"],
  gl: ["o pan;bröd;1", "bo día;god dag;2"],
  de: ["das Brot;bröd;1", "guten Morgen;god morgon;2"],
  nl: ["het brood;bröd;1", "goedemorgen;god morgon;2"],
  el: ["το ψωμί;bröd;1", "καλημέρα;god morgon;2"],
  // Marker-språk med GENDER_RULE – ordet följer regeln, alltså ingen genusmarkering
  ru: ["хлеб;bröd;1", "доброе утро;god morgon;2"],
  uk: ["хліб;bröd;1", "доброго ранку;god morgon;2"],
  pl: ["chleb;bröd;1", "dzień dobry;god dag;2"],
  // Marker-språk utan regel – genus anges i parentes
  cs: ["chléb (m);bröd;1", "dobrý den;god dag;2"],
  sk: ["chlieb (m);bröd;1", "dobrý deň;god dag;2"],
  sl: ["kruh (m);bröd;1", "dober dan;god dag;2"],
  hr: ["kruh (m);bröd;1", "dobar dan;god dag;2"],
  bs: ["hljeb (m);bröd;1", "dobar dan;god dag;2"],
  sr: ["хлеб (m);bröd;1", "добар дан;god dag;2"],
  bg: ["хляб (m);bröd;1", "добър ден;god dag;2"],
  mk: ["леб (m);bröd;1", "добар ден;god dag;2"],
  lt: ["duona (f);bröd;1", "laba diena;god dag;2"],
  lv: ["maize (f);bröd;1", "laba diena;god dag;2"],
  ro: ["pâine (f);bröd;1", "bună ziua;god dag;2"],
  is: ["brauð (n);bröd;1", "góðan dag;god dag;2"],
  hi: ["रोटी (f);bröd;1", "शुभ प्रभात;god morgon;2"],
  ar: ["خبز (m);bröd;1", "صباح الخير;god morgon;2"],
  he: ["לחם (m);bröd;1", "בוקר טוב;god morgon;2"],
  // Språk utan grammatiskt genus – bar form
  en: ["bread;bröd;1", "good morning;god morgon;2"],
  da: ["brød;bröd;1", "god morgen;god morgon;2"],
  nb: ["brød;bröd;1", "god morgen;god morgon;2"],
  no: ["brød;bröd;1", "god morgen;god morgon;2"],
  fi: ["leipä;bröd;1", "hyvää päivää;god dag;2"],
  et: ["leib;bröd;1", "tere hommikust;god morgon;2"],
  hu: ["kenyér;bröd;1", "jó napot;god dag;2"],
  tr: ["ekmek;bröd;1", "günaydın;god morgon;2"],
  id: ["roti;bröd;1", "selamat pagi;god morgon;2"],
  ms: ["roti;bröd;1", "selamat pagi;god morgon;2"],
  sw: ["mkate;bröd;1", "habari za asubuhi;god morgon;2"],
  fa: ["نان;bröd;1", "صبح بخیر;god morgon;2"],
  vi: ["nước;vatten;1", "xin chào;hej;2"],
  th: ["ขนมปัง;bröd;1", "สวัสดี;hej;2"],
  ja: ["パン;bröd;1", "おはようございます;god morgon;2"],
  zh: ["面包;bröd;1", "早上好;god morgon;2"],
  ko: ["빵;bröd;1", "안녕하세요;hej;2"],
};

// Böjningsexempel per språk, används bara när ämnet har böjning påslaget.
// Formen är obestämd singular + obestämd plural, precis som på korten.
// Verbens principaldelar skiljer sig helt mellan språk, så instruktionen skickas BARA
// för språk som har ett exempel här. För rumänska: 1:a och 3:e person presens (visar
// stam och ev. infix), perfektparticip (oförutsägbart i konjugation 3) och 3:e person
// konjunktiv (oregelbunden, och rumänska använder den där andra språk tar infinitiv).
// Adjektivserier per språk: mask. sg, fem. sg, plural(er). Rumänskan visar båda
// varianterna – "noi" är gemensam plural, "buni, bune" är två skilda.
const AI_ADJ_EXAMPLES = {
  ro: "nou, nouă, noi · bun, bună, buni, bune",
  it: "nuovo, nuova, nuovi, nuove",
  es: "nuevo, nueva, nuevos, nuevas",
  pt: "novo, nova, novos, novas",
  fr: "nouveau, nouvelle, nouveaux, nouvelles",
  ca: "nou, nova, nous, noves",
  pl: "nowy, nowa, nowe",
  cs: "nový, nová, nové",
  ru: "новый, новая, новое, новые",
  uk: "новий, нова, нове, нові",
  de: "neu, neue, neues",
  el: "νέος, νέα, νέο",
  ar: "جديد, جديدة",
  he: "חדש, חדשה, חדשים, חדשות",
  is: "nýr, ný, nýtt",
  lt: "naujas, nauja, nauji, naujos",
  lv: "jauns, jauna, jauni, jaunas",
  hr: "nov, nova, novo, novi",
  sr: "нов, нова, ново, нови",
  bg: "нов, нова, ново, нови",
  sl: "nov, nova, novo, novi",
  sk: "nový, nová, nové",
  mk: "нов, нова, ново, нови",
  bs: "nov, nova, novo, novi",
  gl: "novo, nova, novos, novas",
};

const AI_VERB_EXAMPLES = {
  ro: "înțeleg, înțelege · am înțeles · să înțeleagă",
};
// Persiskan saknar obestämd artikel – "obestämd singular" är meningslöst där.
const AI_FORM_LABELS = { fa: "singular + plural" };
const AI_FORM_EXAMPLES = {
  fa: "نان, نان‌ها",
  ro: "o pâine, două pâini",
  fr: "un pain, des pains",
  it: "un pane, due pani",
  es: "un pan, dos panes",
  de: "das Brot, die Brote",
};
// Två exempelrader på MÅLSPRÅKET (tidigare alltid italienska "la nave", vilket krockade
// med prompten när man bad om ett annat språk). Saknas språket i tabellen visas i
// stället radformatet schematiskt, så att formen syns utan felaktiga ord.
// Har ämnet böjning påslaget visas klammersegmentet i exempelraderna – ett exempel
// styr mål-LLM:en mer tillförlitligt än en regel i löptext.
function formsOn() { return !!(currentSubject && currentSubject.forms); }
// harGenus = genusnoten kom före, då skulle "För substantiv:" upprepas i samma andetag.
function formPromptNote(harGenus) {
  if (!formsOn()) return "";
  const bas = String(subjectLang(currentSubject) || "").split("-")[0].toLowerCase();
  // Exemplet MÅSTE vara på målspråket. Saknas ett skickas en schematisk form i
  // stället – ett rumänskt exempel i en finsk prompt styr mål-LLM:en helt fel.
  const substExempel = AI_FORM_EXAMPLES[bas];
  // Böjningen är det UTLÄNDSKA ordets. Utan den skrivningen svarade ChatGPT med svensk
  // böjning ({ett träd, träd}) för språk som saknar exempel i tabellen – oanvändbart.
  const malspraket = currentForeignLabel();
  const plats = isRtlLang(subjectLang(currentSubject))
    ? `i klamrar direkt efter ordet på DESS egen rad (aldrig på den svenska raden)`
    : `i klamrar efter den svenska sidan`;
  const subst = (harGenus ? " Ta dessutom med böjningen" : " För substantiv: ta med böjningen")
    + ` av ordet på ${malspraket} ${plats} – ${AI_FORM_LABELS[bas] || "obestämd singular + obestämd plural"} `
    + `på ${malspraket}, ALDRIG den svenska böjningen, `
    + (substExempel ? `t.ex. {${substExempel}}.` : `i formen {obestämd singular, obestämd plural}.`);
  // Adjektiv: formerna som en serie. Utan den här raden kom de tillbaka utan böjning,
  // och då ser de regelbundna ut fast pluralen kan vara antingen en eller två former.
  const adjExempel = AI_ADJ_EXAMPLES[bas];
  const adj = adjExempel
    ? ` För adjektiv: ge formerna som en serie – maskulinum singular, femininum singular,`
      + ` sedan pluralformerna (en gemensam om språket har det, annars båda): {${adjExempel}}.`
    : "";
  const verbExempel = AI_VERB_EXAMPLES[bas];
  const verb = verbExempel
    ? ` För verb: lägg i klammern de former man inte kan gissa sig till – 1:a och 3:e `
      + `person presens, perfekt med hjälpverb, och 3:e person konjunktiv, `
      + `åtskilda med mittpunkt: {${verbExempel}}.`
    : "";
  return subst + adj + verb
    + (verbExempel ? ` Klammern utelämnas för ord som varken är substantiv eller verb.`
                   : ` Klammern utelämnas för ord som inte är substantiv.`);
}
// Uttalsexempel för de språk som visar translitterering, i samma ordning som
// AI_EXAMPLES-raderna. Bara persiska i dag.
const AI_TR_EXAMPLES = { fa: ["nân", "sobh bekheyr"] };
// Höger-vänster-språk: bryt raden efter ordet, så att ordet står ensamt och resten
// av glosan hamnar på en ren latinsk rad. Se parRTLrader för varför.
// Bara höger-vänster-skriften escapas – svenskans å/ä/ö kastas inte om av urklippet
// och ska synas som bokstäver i exemplet.
const ESCAPA_RE = new RegExp(`[${RTL_CHAR.source.slice(1, -1)}\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069]`, "g");
function tillEscapes(text) {
  return text.replace(ESCAPA_RE, (t) => "\\u" + t.codePointAt(0).toString(16).padStart(4, "0"));
}
// Exempelraden för ett höger-vänster-språk skrivs i escapes den också: annars bär
// SJÄLVA PROMPTEN runt på höger-vänster-skrift, och den kopieras via urklippet den
// med. Uttalet hakas in efter svenskan för språk som visar translitterering.
function rtlRadPar(rad, base, i) {
  if (!RTL_LANGS.has(base)) return rad;
  const d = rad.indexOf(";");
  if (d < 0) return rad;
  let svans = rad.slice(d + 1);
  const tr = (AI_TR_EXAMPLES[base] || [])[i];
  if (tr) {
    const k = svans.indexOf(";");
    svans = k < 0 ? `${svans};${tr}` : `${svans.slice(0, k)};${tr}${svans.slice(k)}`;
  }
  return `${tillEscapes(rad.slice(0, d))};${tillEscapes(svans)}`;
}
function aiExampleLines(label) {
  const base = String(subjectLang(currentSubject) || "").split("-")[0].toLowerCase();
  const ex = AI_EXAMPLES[base];
  const l = base ? label : "målspråket";
  // Klammern hakas in före prion på substantivraden (den första).
  const boj = formsOn() ? AI_FORM_EXAMPLES[base] : null;
  const rader = (ex || [`[ord på ${l}];bröd;1`, `[kort fras på ${l}];god morgon;2`]).map((rad, i) => {
    if (i !== 0 || !boj) return rad;
    const d = rad.lastIndexOf(";");
    return d < 0 ? rad : rad.slice(0, d) + ";{" + boj + "}" + rad.slice(d);
  });
  return rader.map((rad, i) => rtlRadPar(rad, base, i)).join("\n");
}
// Sammansatt "avancerad" prompt: befintlig genus/artikel-mekanik + prio (3-kolumnsformat).
function buildAiPrompt(count, theme) {
  const lang = currentForeignLabel();
  const genus = genderPromptNote(subjectLang(currentSubject)); // börjar med mellanslag, eller ""
  const note = genus + formPromptNote(!!genus);
  // Höger-vänster-språk får ett eget radformat: ordet på egen rad, resten på nästa.
  // Blandas höger-vänster-skrift och latinsk text på SAMMA rad kastar telefonens
  // urklipp om tecknen – ord tappar bokstäver och vävs in i varandra, även från ett
  // kodblock. Var rad med en enda skrivriktning har ingenting att kasta om.
  const rtl = isRtlLang(subjectLang(currentSubject));
  const uttal = subjectUsesTranslit();
  const svansFormat = `svensk översättning${uttal ? ";uttal" : ""};prio`;
  return `Ge mig ${count} bra ord och fraser på temat "${theme}" på ${lang}.\n\n`
    + (rtl
        ? `VIKTIGT – svaret får inte innehålla ett enda tecken skrivet i ${lang}s alfabet. `
          + `Mobilens urklipp kastar nämligen om den skriften och förstör orden.\n`
          + `Skriv därför ordet med en Unicode-escape per tecken (\\u062f\\u0631\\u062e\\u062a och så `
          + `vidare). Mellanslag i fraser skrivs som vanligt mellanslag.\n`
          + `Den svenska översättningen skriver du som vanlig svensk text – å, ä och ö ska vara `
          + `kvar${uttal ? `, och uttalet skrivs med vanliga latinska bokstäver (gärna â för långt a)` : ""}. `
          + `Det är BARA ${lang}s eget alfabet som ska bytas mot escapes.\n`
          + `Format: en glosa per rad – "escape-sekvenserna;${svansFormat}" med semikolon emellan.\n`
          + (uttal ? `Uttal = ordet skrivet med latinska bokstäver som det uttalas, t.ex. salâm.\n` : "")
          + `Lägg hela svaret i ett kodblock.\n`
        : `Format: en glosa per rad – "ord/fras;${svansFormat}" med semikolon emellan.\n`
          + `Sätt radbrytning efter varje glosa: exakt en glosa per rad, aldrig två glosor på samma rad, `
          + `och aldrig radbrytning inuti en glosa (fraser med flera ord står kvar på samma rad).\n`)
    + `Svara med enbart glosraderna – ingen numrering, inga punktlistor, ingen tabell, `
    + `ingen inledande eller avslutande text.${note}\n\n`
    + `Prio (1–3) = hur central glosan är för just DET HÄR temat, inte hur vanlig den är i språket i stort:\n`
    + `1 = kärnord man måste kunna för temat\n2 = vanliga, nyttiga ord\n3 = mer perifera eller nischade ord\n\n`
    + `Välj orden efter vad som är bra att kunna för temat – låt ALDRIG prio styra urvalet. `
    + `Som riktmärke (inte kvot) vid 30+ glosor: ungefär hälften 1:or, en tredjedel 2:or, resten 3:or. `
    + `Korta vardagsteman kan sakna 3:or helt. Sätt prio först när du valt orden.\n`
    // Prion är inte bara information – den är radgränsen när urklippet tappar
    // radbrytningarna. En rad utan prio klibbar ihop med nästa.
    + `VARJE rad måste sluta med en prio-siffra. Hoppa aldrig över den.\n\n`
    + `Exempel på radformat (${rtl ? "två glosor, fyra rader" : "två rader"} – ett ensamt ord och `
    + `en flerordsfras):\n${aiExampleLines(lang)}`;
}
// A2-mönstret för "fyll med AI": EN knapp som antingen går direkt (sparat val i
// profilen) eller fäller ut de tre valen med "Kom ihåg mitt val". Identiskt med
// minnesregelns "Ta hjälp av AI", så mönstret bara behöver läras en gång.
function aiActionHTML(p) {
  const pref = aiPref();
  const etikett = pref
    ? (pref === "copy" ? `${AI_TARGETS.copy.logo()}Kopiera prompten`
                       : `${AI_TARGETS[pref].logo()}Fråga ${AI_TARGETS[pref].namn}`)
    : `${AI_STARS_SVG}Fråga en AI`;
  return `<div class="ai-wrap">
    <div class="ai-send"><button type="button" class="ai-btn primary" id="${p}-go">${etikett}</button></div>
    ${pref ? `<div class="tertiary-c"><button type="button" class="link-action" id="${p}-other">Använd en annan AI</button></div>` : ""}
    <div class="ai-pop hidden" id="${p}-pop">
      <button type="button" class="ai-pop-item" data-ai="claude">${AI_LOGO_CLAUDE}Öppna i Claude</button>
      <button type="button" class="ai-pop-item" data-ai="gpt">${AI_LOGO_GPT}Öppna i ChatGPT</button>
      <button type="button" class="ai-pop-item" data-ai="copy">${scaleIcon(COPY_ICON_SVG, 18.0)}Kopiera frågan</button>
      <label class="ai-pop-remember"><input type="checkbox" id="${p}-remember" /><span>Kom ihåg mitt val</span></label>
      <div class="ai-pop-note">Nästa gång går knappen direkt dit.</div>
    </div>
  </div>`;
}
// kor(val, prompt) utför valet. Anroparen äger navigeringen: de här dialogerna går via
// location.href (inte openExternal) för att en installerad PWA ska följa universal
// links och slippa spökfliken – och den ena stänger modalen, den andra behåller den.
function wireAiAction(m, p, getPrompt, kor) {
  const pop = m.querySelector(`#${p}-pop`);
  const go = m.querySelector(`#${p}-go`);
  const other = m.querySelector(`#${p}-other`);
  go.onclick = (e) => {
    e.stopPropagation();
    const pref = aiPref();
    if (pref) { kor(pref, getPrompt()); return; }
    pop.classList.toggle("hidden");
  };
  if (other) other.onclick = (e) => { e.stopPropagation(); pop.classList.toggle("hidden"); };
  pop.querySelectorAll("[data-ai]").forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      pop.classList.add("hidden");
      const val = b.dataset.ai;
      if (m.querySelector(`#${p}-remember`).checked) { setAiPref(val); track("ai-val-sparat/" + val); }
      kor(val, getPrompt());
    };
  });
  m.addEventListener("pointerdown", (e) => {
    if (pop.classList.contains("hidden")) return;
    if (e.target.closest(`#${p}-pop`) || e.target.closest(`#${p}-go`) ||
        (other && e.target.closest(`#${p}-other`))) return;
    pop.classList.add("hidden");
  });
}

function openAiDialog() {
  const lesson = getCurrentLesson();
  if (!lesson) return;
  const m = openModal(`
    <h3>Fyll lektionen med AI</h3>
    <p class="modal-hint">Låt en AI föreslå ord och fraser. Öppnas med prompten ifylld – kopiera svaret och klistra in via ＋ Lägg till.</p>
    <label class="ai-field"><span>Antal ord/fraser</span>
      <span class="ai-stepper"><button type="button" id="ai-dec">−</button><span id="ai-cnt">${aiCount()}</span><button type="button" id="ai-inc">+</button></span></label>
    <label class="ai-field col"><span>Tema</span>
      <input type="text" id="ai-theme" value="${esc(lesson.name)}" autocomplete="off" autocapitalize="sentences" /></label>
    ${aiActionHTML("ai")}`);
  const themeVal = () => (m.querySelector("#ai-theme").value || lesson.name).trim() || lesson.name;
  const promptNow = () => buildAiPrompt(aiCount(), themeVal());
  m.querySelector("#ai-dec").onclick = () => { m.querySelector("#ai-cnt").textContent = setAiCount(aiCount() - 5); };
  m.querySelector("#ai-inc").onclick = () => { m.querySelector("#ai-cnt").textContent = setAiCount(aiCount() + 5); };
  // Överlämna via location.href (INTE window.open): i en installerad PWA öppnar en
  // URL utanför scope en ren in-app Safari-vy som respekterar universal links (ChatGPT/
  // Claude-appen öppnas om den finns) och "Klar" tar dig tillbaka – slipper den blanka
  // spökfliken som window.open lämnar när sidan hoppar vidare till sin app.
  wireAiAction(m, "ai", promptNow, (val, q) => {
    if (val === "copy") {
      try { if (navigator.clipboard) navigator.clipboard.writeText(q).catch(() => {}); } catch (_) {}
      track("ai-prompt-kopierad");
      toast("Prompten kopierad – klistra in i din AI", 2600);
      return;
    }
    const base = val === "gpt" ? "https://chatgpt.com/?q=" : "https://claude.ai/new?q=";
    const url = base + encodeURIComponent(q); // läs fälten INNAN modalen stängs
    track("ai-oppna/" + val); closeModal(); markExternalNav(); location.href = url;
  });
}

function renderEditor() {
  const lesson = getCurrentLesson();
  if (!lesson) return renderLessons();
  activeScreen = "editor";
  show("editor");
  $("editor-title").textContent = lesson.name;
  updatePauseToggle(lesson.id);
  const list = $("editor-list");
  clearListShadow($("editor-scroll"));
  if (!lesson.cards.length) {
    list.innerHTML = `<p class="empty">Inga ord än. Lägg till eller slå upp här ovanför, eller <button type="button" class="link-action" id="ai-help">ta hjälp av en AI</button>.</p>`;
    $("ai-help").onclick = () => openAddDialog({ segment: "ai" }); // enhetlig dialog, AI-segmentet
    return;
  }
  const sorted = sortedCards(lesson);
  const filter = (editorSearch.value || "").trim().toLowerCase();
  const cards = filter ? sorted.filter((c) => cardMatchesQuery(c, filter)) : sorted;
  if (!cards.length) {
    const raw = (editorSearch.value || "").trim();
    const canLookUp = !!subjectLang(currentSubject);
    list.innerHTML = `<p class="empty">Inga träffar på "${esc(raw)}".</p>`
      + (canLookUp ? `<p class="empty"><button type="button" class="link-action" id="lookup-add-editor">${IC_LOOKUP} Slå upp &amp; lägg till</button></p>` : "");
    if (canLookUp) $("lookup-add-editor").onclick = () => openAddDialog({ segment: "lookup", prefill: raw });
    return;
  }
  // Lådbadgen visas bara vid de riktningsbaserade "svagast"-sorteringarna.
  const showBox = editorSort === "weak-front" || editorSort === "weak-back";
  list.innerHTML = cards
    .map((c) => {
      // Ett indikatorspår till vänster om stjärnan. Sorterar man på svagast tar
      // Leitner-lådan platsen – då är det den man är där för att läsa. Annars visas
      // prio. Brickan står kvar i sin kolumn även när ordet bryter till flera rader,
      // till skillnad från den gamla punkten som följde med ut på sista raden.
      const PRIO_NAMES = { 1: "Kärna", 2: "Vanlig", 3: "Nisch" };
      let badge = "";
      if (showBox) {
        const box = strengthBox(c);
        badge = `<span class="box-badge b${box}" title="${box === 0 ? "Aldrig tränat (ny)" : `Låda ${box} av 7 – ju högre desto starkare`}">${box === 0 ? "Ny" : box}</span>`;
      } else if (c.prio === 1 || c.prio === 2 || c.prio === 3) {
        badge = `<span class="prio-badge p${c.prio}" title="Prio ${c.prio} · ${PRIO_NAMES[c.prio]}">${c.prio}</span>`;
      }
      const fav = isFav(c);
      // Experimentellt: stjärnan ersätts av paus/återuppta för vissa profiler.
      // Ett pausat ord tonas ned så listan visar i ett ögonkast vad som är tyst.
      const pausad = ordPausat(c);
      const hogerKnapp = pausordPa()
        ? `<button class="word-row-paus${pausad ? " on" : ""}" data-paus="${c.id}" aria-label="${pausad ? "Återuppta ordet" : "Pausa ordet"}" title="${pausad ? "Återuppta – ordet kommer tillbaka i passen" : "Pausa – ordet hoppas över i passen, inlärningen ligger kvar"}">${pausad ? IC_PLAY : IC_PAUSE}</button>`
        : `<button class="word-row-star${fav ? " on" : ""}" data-star="${c.id}" aria-label="Stjärnmärk" title="Stjärnmärk som favorit">${fav ? "★" : "☆"}</button>`;
      return `<div class="word-row${pausad ? " ord-pausad" : ""}" data-id="${c.id}">
        <button class="word-row-del" data-del="${c.id}" aria-label="Ta bort ord" title="Ta bort ord">${TRASH_ICON_SVG}</button>
        <div class="word-row-main">
          <div class="word-texts">
            <div class="word-front" dir="auto">${esc(c.front)}${c.hint ? ' <span class="word-hint-flag" title="Har minnesregel">💡</span>' : ""}</div>
            ${subjectUsesTranslit() && c.tr ? `<div class="word-tr">${esc(c.tr)}</div>` : ""}
            <div class="word-back" dir="auto">${esc(c.back)}</div>
          </div>
          ${badge}
          ${hogerKnapp}
        </div>
      </div>`;
    })
    .join("");
  list.querySelectorAll(".word-row").forEach((row) => attachSwipeDelete(row, row.dataset.id));
  list.querySelectorAll(".word-row-star").forEach((btn) => {
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const c = lesson.cards.find((x) => x.id === btn.dataset.star);
      if (!c) return;
      const on = toggleFav(c);
      btn.textContent = on ? "★" : "☆";
      btn.classList.toggle("on", on);
    });
  });
  list.querySelectorAll(".word-row-paus").forEach((btn) => {
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const c = lesson.cards.find((x) => x.id === btn.dataset.paus);
      if (!c) return;
      const pa = toggleOrdPaus(c);
      track(pa ? "ordpaus-pa/lista" : "ordpaus-av/lista");
      btn.innerHTML = pa ? IC_PLAY : IC_PAUSE;
      btn.classList.toggle("on", pa);
      btn.title = pa ? "Återuppta – ordet kommer tillbaka i passen" : "Pausa – ordet hoppas över i passen, inlärningen ligger kvar";
      btn.setAttribute("aria-label", pa ? "Återuppta ordet" : "Pausa ordet");
      btn.closest(".word-row").classList.toggle("ord-pausad", pa);
    });
  });
}

// Swipe-to-delete på ord i editorn: svep vänster på raden → röd papperskorg
// glider fram (genväg till samma borttagning som i redigera-modalen). En liten
// horisontell rörelse räknas som svep; ett tryck utan rörelse öppnar redigering.
function attachSwipeDelete(row, cid) {
  const main = row.querySelector(".word-row-main");
  const OPEN = -72, OPEN_THRESH = 28, MOVE_SLOP = 8;
  let startX = 0, startY = 0, dx = 0, dragging = false, decided = false, horizontal = false;
  const isOpen = () => row.classList.contains("open");
  const setX = (x) => { main.style.transform = `translateX(${x}px)`; };
  // Papperskorgen är dold tills man faktiskt sveper/öppnar – annars flimrar den
  // röda ytan i radernas hörn när man scrollar listan vertikalt.
  const hideDelLater = (r) => setTimeout(() => { if (!r.classList.contains("open")) r.classList.remove("revealing"); }, 230);
  const closeOthers = () => row.parentElement.querySelectorAll(".word-row.open").forEach((r) => {
    if (r !== row) { r.classList.remove("open"); const m = r.querySelector(".word-row-main"); m.style.transition = "transform 0.2s"; m.style.transform = "translateX(0)"; hideDelLater(r); }
  });
  const snap = (open) => {
    main.style.transition = "transform 0.2s";
    row.classList.toggle("open", open);
    setX(open ? OPEN : 0);
    if (open) { row.classList.add("revealing"); closeOthers(); }
    else hideDelLater(row);
  };
  main.addEventListener("pointerdown", (e) => {
    if (e.button != null && e.button > 0) return;
    startX = e.clientX; startY = e.clientY; dx = isOpen() ? OPEN : 0;
    dragging = true; decided = false; horizontal = false;
    main.style.transition = "none";
  });
  main.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const mx = e.clientX - startX, my = e.clientY - startY;
    if (!decided) {
      if (Math.abs(mx) < MOVE_SLOP && Math.abs(my) < MOVE_SLOP) return;
      decided = true;
      // Engagera bara på vänster-svep (öppna papperskorgen) eller när redan öppen.
      // Höger-svep från stängt läge lämnas → bakåt-svep-gesten får hantera det.
      horizontal = Math.abs(mx) > Math.abs(my) && (isOpen() || mx < 0);
      if (horizontal) { row.classList.add("revealing"); try { main.setPointerCapture(e.pointerId); } catch (_) {} }
    }
    if (!horizontal) { dragging = false; return; } // vertikal/höger → låt scroll/bakåt-svep ske
    e.preventDefault();
    const base = isOpen() ? OPEN : 0;
    dx = Math.max(-90, Math.min(0, base + mx));
    setX(dx);
  }, { passive: false });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    if (!decided || !horizontal) { // tryck utan svep → redigera (eller stäng om öppen)
      main.style.transition = "";
      if (isOpen()) snap(false); else editWord(cid);
      return;
    }
    snap(dx < OPEN_THRESH * -1); // tillräckligt långt vänster → öppna
  };
  main.addEventListener("pointerup", end);
  main.addEventListener("pointercancel", () => { dragging = false; snap(isOpen()); });
  row.querySelector(".word-row-del").addEventListener("click", () => deleteWord(cid));
}

async function editWord(cid) {
  const lesson = getCurrentLesson();
  if (!lesson) return;
  const c = lesson.cards.find((x) => x.id === cid);
  if (!c) return;
  const subj = freshSubject();
  const res = await askWord(c.front, c.back, c.hint, { allowDelete: true, explore: !!subjectLang(subj), lessons: subj.lessons, lessonId: lesson.id, prio: c.prio, forms: !!subj.forms, form: c.form, tr: c.tr });
  if (!res) return;
  if (res._delete) { deleteWord(cid); return; }
  c.hint = res.hint || null;
  c.form = res.form || null;
  c.tr = res.tr || null;
  if (res.prio !== c.prio) track("prio-justerad");
  c.prio = (res.prio === 1 || res.prio === 2 || res.prio === 3) ? res.prio : null;
  if (res.lessonId && res.lessonId !== lesson.id) {
    moveCard(currentSubject.id, lesson.id, res.lessonId, cid,
             { front: res.front, back: res.back, hint: res.hint, form: res.form, tr: res.tr, prio: res.prio });
  } else {
    updateCard(currentSubject.id, lesson.id, cid,
               { front: res.front, back: res.back, hint: res.hint, form: res.form, tr: res.tr, prio: res.prio });
  }
}

async function deleteWord(cid) {
  const lesson = getCurrentLesson();
  if (!lesson) return;
  const c = lesson.cards.find((x) => x.id === cid);
  if (!c) return;
  const ok = await confirmDanger("Ta bort ord?", `"${c.front}" tas bort.`);
  if (ok) removeCard(currentSubject.id, lesson.id, cid);
}

// Header-knappar
$("profile-btn").onclick = openSettings;
$("add-subject").onclick = async () => {
  if (!currentUser) { pickUser(); return; } // välj profil först
  const res = await askSubject("Nytt ämne", "", "", false);
  if (res) addSubject(res.name, res.lang, currentUser, res.forms); // ägare = aktiv profil
};
$("add-lesson").onclick = async () => {
  if (!currentSubject) return;
  const name = await askName("Ny lektion", "");
  if (!name) return;
  const id = createLessonReturning(currentSubject.id, name);
  if (!id) return;
  // Lägg till lokalt direkt så vi kan hoppa in i den nya lektionen utan att vänta
  // på att Firebase ekar tillbaka (samma nyckel → ingen dubblett när echo kommer).
  if (!currentSubject.lessons.some((l) => l.id === id)) {
    currentSubject.lessons.push({ id, name, order: Date.now(), cards: [] });
  }
  openEditor(id); // hamna direkt inne i lektionen för att fylla på
};
$("edit-subject").onclick = () => { if (currentSubject) editSubject(currentSubject.id); };
// Tryck på en flik: byt flik. Trycker man på REDAN aktiva Flippa-fliken → backa ett
// steg i stacken (som iOS-appar): lektion → ämne, ämne/inställningar → huvudskärm.
function flippaBackOne() {
  closeChoosers();
  if (activeScreen === "editor" || activeScreen === "gnugga") renderLessons();
  else if (activeScreen === "lessons" || activeScreen === "settings") renderSubjects();
  // subjects (huvudskärmen) → redan i botten, gör inget
}
document.querySelectorAll("#tabbar .tab-btn").forEach((b) => b.addEventListener("click", () => {
  if (b.dataset.tab === "flippa" && activeTab === "flippa") flippaBackOne();
  else setTab(b.dataset.tab);
}));

// Versionshistorik: ingångar (Hjälp + Om via set-changelog) + stäng (knapp/högersvep)
$("help-whatsnew").onclick = openChangelog;
{ const wnd = $("whatsnew-date"); if (wnd) wnd.textContent = latestChangelogDate(); }
$("clog-back").onclick = closeChangelog;
(function () {
  const el = $("changelog-screen"); let sx = 0, sy = 0, tracking = false, decided = false, horiz = false;
  el.addEventListener("pointerdown", (e) => { if (e.button != null && e.button > 0) return; sx = e.clientX; sy = e.clientY; tracking = true; decided = false; horiz = false; });
  el.addEventListener("pointermove", (e) => { if (!tracking || decided) return; const dx = e.clientX - sx, dy = e.clientY - sy; if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return; decided = true; horiz = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.3; if (!horiz) tracking = false; }); // högersvep → tillbaka (som resten av appen)
  el.addEventListener("pointerup", (e) => { const ok = tracking && horiz && (e.clientX - sx) > 70; tracking = false; if (ok) closeChangelog(); });
  el.addEventListener("pointercancel", () => { tracking = false; });
})();
$("rename-lesson").onclick = async () => {
  const lesson = getCurrentLesson();
  if (!lesson) return;
  const res = await askLesson("Redigera lektion", lesson.name, true);
  if (!res) return;
  if (res.delete) {
    const ok = await confirmDanger("Ta bort lektion?", `"${lesson.name}" och alla dess ord tas bort.`);
    if (ok) { removeLesson(currentSubject.id, lesson.id); renderLessons(); }
    return;
  }
  renameLesson(currentSubject.id, lesson.id, res.name);
};
// Pausa/återuppta lektionen. Satt tidigare som en 38 px ikonknapp i huvudet – tredje av
// tre likadana, utan text. ⏸ var dessutom tvetydig (läge eller åtgärd?). Nu en remsa
// överst i ordlistan där rubriken säger läget och knappen säger vad som händer. Remsan
// ligger i scrollytan, så den kostar ingen höjd när man väl bläddrar i orden.
const togglePauseBtn = $("pause-strip");
function updatePauseToggle(lid) {
  const paused = isLessonPaused(lid);
  togglePauseBtn.classList.toggle("paused", paused);
  $("pause-strip-title").innerHTML = paused ? `${IC_PAUSE} Pausad` : "Aktiv i Dags att öva";
  $("pause-strip-desc").textContent = paused
    ? "Inga ord härifrån dyker upp där. Du kan fortfarande öva lektionen manuellt."
    : "Orden härifrån kommer när de förfaller.";
  $("pause-strip-act").textContent = paused ? "Återuppta" : "Pausa";
  togglePauseBtn.title = paused ? "Återuppta lektionen" : "Pausa lektionen (tyst i Dags att öva)";
}
togglePauseBtn.onclick = () => {
  const lesson = getCurrentLesson();
  if (!lesson) return;
  const on = toggleLessonPause(lesson.id);
  updatePauseToggle(lesson.id);
  flash(on ? "Lektionen pausad – tyst i Dags att öva" : "Lektionen aktiverad igen", 2000);
};
// Inget segment = dialogens eget förval (Slå upp när ämnet har ett språk). Stod
// "manual" här, från tiden då det var enda sättet att få in flera ord – och då nåddes
// aldrig förvalet som flikordningen bygger på.
$("add-words").onclick = () => openAddDialog({});

// =========================================================================
//  Översättning (MyMemory) + lägg till
// =========================================================================
// AI-uppslag via egen proxy (worker/). Nyckeln bor där, aldrig här. Går anropet fel
// faller doLookup tillbaka på MyMemory – den vägen är alltså inte död kod utan
// reservväg, och körs varje gång API:t strular. Stäng av helt med
// localStorage["flippa-ai-uppslag"] = "av" (ingen deploy behövs).
const AI_PROXY = "https://flippa-ai.tomairaksinen.workers.dev";
function aiUppslagPa() {
  try { return localStorage.getItem("flippa-ai-uppslag") !== "av"; } catch (_) { return true; }
}
// Returnerar [{foreign, swedish, prio, form, tr}] eller kastar.
async function slaUppViaAI(ord, dir, lang, sprakNamn) {
  const user = auth.currentUser;
  if (!user) throw new Error("inte inloggad");
  const idToken = await user.getIdToken();
  const r = await fetch(AI_PROXY + "/slaupp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
    // Genus-/artikelregeln kommer från app.js (genderPromptNote), samma not som
    // AI-promptens. Annars hade uppslaget gett "cetriolo" där AI-fliken ger
    // "il cetriolo", och korten sett olika ut beroende på hur de kom in.
    body: JSON.stringify({ ord, lang, sprakNamn, riktning: dir, regler: genderPromptNote(lang).trim() }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.fel) throw new Error(d.fel ? d.fel + (d.status ? " " + d.status : "") : "HTTP " + r.status);
  const traffar = d.traffar || [];
  // Svaren paras mot inskickad ordning; modellen ombeds behålla den, men vi matchar
  // på ordet när den ändå kastar om något.
  // Inga rader alls = API:t svarade konstigt → kasta, så MyMemory tar över. Tomma
  // ÖVERSÄTTNINGAR är däremot ett riktigt svar: prompten ber modellen lämna tomt
  // hellre än att hitta på. Förr tolkades det som fel, och då ersattes ett ärligt
  // "vet inte" med MyMemorys gissning ("snorkråka" → "cârlig pentru muci").
  if (!traffar.length) throw new Error("inga träffar");
  return ord.map((o, i) => {
    const t = traffar.find((x) => (x.ord || "").trim().toLowerCase() === o.toLowerCase()) || traffar[i] || {};
    const ut = (t.oversattning || "").trim();
    const prio = [1, 2, 3].includes(t.prio) ? t.prio : null;
    const bas = { prio, form: (t.bojning || "").trim(), tr: (t.uttal || "").trim(), tom: !ut };
    return dir === "sv2for"
      ? { ...bas, foreign: ut, swedish: o }
      : { ...bas, foreign: o, swedish: ut };
  });
}

async function doTranslate(text, fromCode, toCode) {
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${fromCode}|${toCode}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error("HTTP " + r.status);
  const d = await r.json();
  const status = d.responseStatus;
  if (status && String(status) !== "200") throw new Error(d.responseDetails || ("status " + status));
  return (d.responseData && d.responseData.translatedText) || "";
}

// Tvätta översättningens skiftläge så det matchar källtexten man skrev in:
// "blomkål" → gement, "Goddag" → stor första bokstav, "BLOMKÅL" → VERSALT.
function matchCase(src, target) {
  const s = (src || "").trim();
  const t = (target || "").trim();
  if (!s || !t) return t;
  const hasUpper = s !== s.toLowerCase();
  const hasLower = s !== s.toUpperCase();
  if (!hasUpper) return t.toLowerCase();      // allt gement
  if (!hasLower) return t.toUpperCase();      // ALLT VERSALT
  // inledande versal (mening/egennamn) → gement med stor första bokstav
  if (s[0] === s[0].toUpperCase() && s[0] !== s[0].toLowerCase()) {
    const low = t.toLowerCase();
    return low.charAt(0).toUpperCase() + low.slice(1);
  }
  return t; // blandat skiftläge – lämna som tjänsten gav
}

// =========================================================================
//  Enhetlig "Lägg till ord"-dialog (Manuellt / Slå upp / AI) – lektionsskärmen.
//  Mål = aktuell lektion. opts: { segment:'manual'|'lookup'|'ai', prefill }
// =========================================================================
function openAddDialog(opts = {}) {
  if (!currentSubject) return;
  currentSubject = freshSubject();
  // Fast lektion (från en lektion) ELLER väljare (t.ex. no-hit i alla-lektioner-söket).
  const pickLesson = !!opts.pickLesson;
  const fixedLesson = pickLesson ? null : getCurrentLesson();
  if (!pickLesson && !fixedLesson) return;
  const fullLang = subjectLang(currentSubject);
  const foreignCode = (fullLang || "").slice(0, 2);
  const foreignLabel = fullLang ? langLabel(fullLang) : "Utländska";
  const canLookUp = !!foreignCode;
  // Slå upp är förstahandsvalet sedan uppslaget blev AI-drivet; Manuellt ligger sist
  // och är kvar för den som vill skriva in rader själv.
  let seg = opts.segment || (canLookUp ? "lookup" : "manual");
  if (seg === "lookup" && !canLookUp) seg = "manual";
  let luDir = "sv2for", luCards = [], luSrcVal = opts.prefill || "", luAutoDone = false;
  let luKalla = "", luFelText = "";   // vilken källa som svarade senast, och ev. felet

  const m = openModal(`
    <h3>Lägg till ord</h3>
    <div class="seg add-seg" id="add-seg">
      ${canLookUp ? `<button data-s="lookup">Slå upp</button>` : ""}
      <button data-s="ai">AI</button>
      <button data-s="manual">Manuellt</button>
    </div>
    <div id="add-lesson-pick"></div>
    <div id="add-body"></div>`);
  const bodyEl = m.querySelector("#add-body");

  // Lektionsväljare (bara i väljar-läge) – alla ord hamnar i EN vald lektion.
  let lessonSel = null, newLessonI = null;
  if (pickLesson) {
    const sorted = currentSubject.lessons.slice().sort((a, b) => sortCollator.compare(a.name, b.name)); // alfabetiskt i väljaren
    // Med flera lektioner förväljs INGEN. Förut stod den alfabetiskt första där, och
    // orden kunde hamna i en lektion man aldrig valt – tyst, och först synligt efteråt.
    // Finns bara en lektion är valet inte tvetydigt, då står den kvar förvald.
    const kravVal = sorted.length > 1;
    const items = (kravVal ? [{ value: "", label: "Välj lektion …" }] : [])
      .concat(sorted.map((l) => ({ value: l.id, label: l.name })))
      .concat([{ value: "__new__", label: "➕ Ny lektion…" }]);
    m.querySelector("#add-lesson-pick").innerHTML = `<label>Lägg till i</label><div id="add-lesson-mount"></div><input type="text" id="add-newlesson" class="hidden" placeholder="Namn på ny lektion" autocomplete="off" />`;
    newLessonI = m.querySelector("#add-newlesson");
    lessonSel = buildSelect(items, kravVal ? "" : (sorted[0] && sorted[0].id), (v) => { newLessonI.classList.toggle("hidden", v !== "__new__"); });
    m.querySelector("#add-lesson-mount").appendChild(lessonSel.el);
    if (!currentSubject.lessons.length) { lessonSel.value = "__new__"; newLessonI.classList.remove("hidden"); }
  }
  const lessonName = () => fixedLesson ? fixedLesson.name : ((currentSubject.lessons.find((l) => l.id === (lessonSel && lessonSel.value)) || {}).name || "");

  async function commitCards(cards, singularMsg) {
    cards = (cards || []).filter((c) => c && c.front && c.back);
    if (!cards.length) { toast("Inget att lägga till", 2500); return; }
    // Läs lektionsvalet INNAN dup-dialogen (som ersätter modalen).
    let lid = fixedLesson ? fixedLesson.id : null, newName = null;
    if (!lid) {
      if (lessonSel.value === "__new__") { newName = (newLessonI.value || "").trim(); if (!newName) { toast("Ange namn på den nya lektionen", 3000, "error"); return; } }
      else lid = lessonSel.value;
      if (!lid && !newName) { toast("Välj en lektion", 3000, "error"); return; }
    }
    // Trasig inklistring fångas FÖRE dubblettdialogen: annars frågar appen om dubbletter
    // bland rader som ändå inte borde läggas till. Två rader räcker som tröskel – en
    // enstaka udda rad är oftast ett äkta ord med ovanlig interpunktion.
    const trasiga = cards.length > 2 ? looksSliced(cards, subjectLang(currentSubject)) : [];
    if (trasiga.length >= 2 && !(await confirmSliced(trasiga, cards.length))) return;
    const finalCards = await confirmDuplicates(currentSubject, cards); // ersätter modalen
    if (!finalCards) return;
    if (!finalCards.length) { toast("Inget nytt – alla fanns redan", 3000); return; }
    if (!lid) lid = createLessonReturning(currentSubject.id, newName);
    addCards(currentSubject.id, lid, finalCards);
    flash(finalCards.length === 1 ? (singularMsg || `La till "${finalCards[0].front}" ✓`) : `La till ${finalCards.length} ord ✓`, 2000);
    closeModal();
  }

  // ---- Manuellt ----
  function manualBody() {
    // Höger-vänster-språk skriver ordet på egen rad – se parRTLrader. Rutan visar det
    // formatet direkt, annars klistrar man in enradigt och får sönderklippta ord.
    if (isRtlLang(fullLang)) {
      const tr = subjectUsesTranslit();
      return `<p class="modal-hint">En rad per glosa: <b>ord;svenskt${tr ? ";uttal" : ""};prio</b>. `
        + `Skriver du själv går det bra – men <b>klistra inte in</b> ${esc(foreignLabel)} härifrån en chatt: `
        + `mobilens urklipp kastar om tecknen. Använd AI-fliken, den ber om ett format som tål det.</p>
      <textarea id="add-manual" rows="5" autocapitalize="none" autocorrect="off" placeholder="سلام;hej${tr ? ";salâm" : ""};1"></textarea>
      <div class="modal-actions"><button class="btn-secondary" id="add-cancel">Stäng</button><button class="btn-primary" id="add-manual-ok">Lägg till</button></div>`;
    }
    return `<p class="modal-hint">En rad per glosa: <b>utländskt;svenskt</b> — t.ex. <code>grazie;tack</code>. Valfri prio (1–3) sist: <code>grazie;tack;1</code></p>
      <textarea id="add-manual" rows="4" autocapitalize="none" autocorrect="off" placeholder="ciao;hej&#10;grazie;tack;1"></textarea>
      <div class="modal-actions"><button class="btn-secondary" id="add-cancel">Stäng</button><button class="btn-primary" id="add-manual-ok">Lägg till</button></div>`;
  }

  // ---- Slå upp (redigerbara kort) ----
  function lookupBody() {
    const svFlag = flagForLang("sv"), forFlag = flagForLang(fullLang);
    const pre = (f) => (f ? f + " " : "");
    return `<div class="seg" id="lu-dir">
        <button data-d="sv2for">${pre(svFlag)}Svenska → ${esc(foreignLabel)}</button>
        <button data-d="for2sv">${pre(forFlag)}${esc(foreignLabel)} → Svenska</button>
      </div>
      <div class="t-row"><input type="text" id="lu-src" value="${esc(luSrcVal)}" placeholder="skriv ord (flera med ;)" autocomplete="off" autocapitalize="none" autocorrect="off"><button class="btn-secondary t-lookup" id="lu-go" title="Slå upp" aria-label="Slå upp">${IC_SEARCH}</button></div>
      <p class="lu-note" id="lu-note"></p>
      <div id="lu-cards"></div>
      <div class="modal-actions"><button class="btn-secondary" id="add-cancel">Stäng</button><button class="btn-primary" id="lu-add">Lägg till</button></div>`;
  }
  function renderLuCards() {
    const host = m.querySelector("#lu-cards");
    const fF = (c, i) => `<div class="add-card-f"><label>${esc(foreignLabel)}</label><textarea rows="1" data-f="foreign" data-i="${i}">${esc(c.foreign)}</textarea></div>`;
    const fS = (c, i) => `<div class="add-card-f"><label>Svenska</label><textarea rows="1" data-f="swedish" data-i="${i}">${esc(c.swedish)}</textarea></div>`;
    // Böjning och uttal kommer från modellen och MÅSTE gå att granska innan de sparas –
    // annars hamnar en gissning på kortet utan att någon sett den. Visas bara när ämnet
    // använder fältet, och bara när uppslaget faktiskt gav något.
    const extra = (c, i, nyckel, etikett) => (c[nyckel] !== undefined
      ? `<div class="add-card-f"><label>${etikett}</label><textarea rows="1" data-f="${nyckel}" data-i="${i}">${esc(c[nyckel] || "")}</textarea></div>` : "");
    const fB = (c, i) => (formsOn() ? extra(c, i, "form", "Böjning") : "");
    const fU = (c, i) => (subjectUsesTranslit() ? extra(c, i, "tr", "Uttal") : "");
    host.innerHTML = luCards.map((c, i) => `
      <div class="add-card">
        ${luDir === "sv2for" ? fS(c, i) + fF(c, i) : fF(c, i) + fS(c, i)}
        ${fU(c, i)}${fB(c, i)}
        ${c.tom ? `<div class="lu-tom">Modellen kände inte igen ordet – fyll i själv eller ta bort raden.</div>` : ""}
        <div class="add-card-foot"><span class="add-rprio" data-i="${i}"><span class="pl">Prio</span>
          <button data-p="1" class="${c.prio === 1 ? "on" : ""}">1</button><button data-p="2" class="${c.prio === 2 ? "on" : ""}">2</button><button data-p="3" class="${c.prio === 3 ? "on" : ""}">3</button></span>
          ${luCards.length > 1 ? `<button class="add-rm" data-i="${i}" title="Ta bort">✕</button>` : ""}</div>
      </div>`).join("");
    host.querySelectorAll("textarea[data-f]").forEach((t) => {
      const grow = () => { t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; };
      grow(); // väx så långa fraser syns helt (enstaka ord blir kompakta)
      t.oninput = () => { luCards[+t.dataset.i][t.dataset.f] = t.value; grow(); };
    });
    host.querySelectorAll(".add-rprio").forEach((s) => s.querySelectorAll("button").forEach((btn) => btn.onclick = () => {
      const i = +s.dataset.i, p = +btn.dataset.p; luCards[i].prio = luCards[i].prio === p ? null : p; renderLuCards();
    }));
    host.querySelectorAll(".add-rm").forEach((x) => x.onclick = () => { luCards.splice(+x.dataset.i, 1); renderLuCards(); });
    const addBtn = m.querySelector("#lu-add"); if (addBtn) addBtn.disabled = !luCards.length;
    // Säg vilken källa som svarade. Förr stod MyMemory-varningen kvar även när
    // språkmodellen svarat, och den enda ledtråden om att reservvägen slagit till var
    // att prio och böjning saknades.
    const note = m.querySelector("#lu-note");
    if (note) {
      // .lu-note är en flexbox (ikon + text). Texten MÅSTE ligga i ett eget span:
      // inline-element som <b> blir annars egna flexobjekt och meningen slits isär.
      const rad = (ico, text) => (ico ? `<span>${ico}</span>` : "") + `<span>${text}</span>`;
      note.innerHTML = luKalla === "ai"
        ? rad("✨", "Förslagen kommer från en språkmodell – granska dem innan du lägger till.")
        : luKalla === "enkel"
          ? rad("⚠️", `Språkmodellen svarade inte${luFelText ? ` (${esc(luFelText)})` : ""} – det här kommer från en enkel gratistjänst, utan böjning och prio.`)
          : rad("", "Skriv ett eller flera ord (separera med <b>;</b>) och tryck på förstoringsglaset.");
    }
  }
  async function doLookup() {
    const parts = (m.querySelector("#lu-src").value || "").split(";").map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return;
    const [from, to] = luDir === "sv2for" ? ["sv", foreignCode] : [foreignCode, "sv"];
    const go = m.querySelector("#lu-go"); go.textContent = "…";
    go.classList.add("busy");
    try {
      let out = null;
      luKalla = "";
      if (aiUppslagPa()) {
        // Ett anrop för hela listan: modellen ser orden tillsammans och kan hålla
        // stil och ordklass konsekvent, och det blir ett anrop mot kvoten i stället
        // för ett per ord.
        try { out = await slaUppViaAI(parts, luDir, fullLang, foreignLabel); luKalla = "ai"; }
        catch (e) { console.warn("AI-uppslag föll tillbaka:", e); luFelText = String(e.message || e); }
      }
      if (!out) {
        luKalla = "enkel";
        out = [];
        for (const p of parts) { const t = matchCase(p, await doTranslate(p, from, to));
          out.push(luDir === "sv2for" ? { foreign: t, swedish: p, prio: null } : { foreign: p, swedish: t, prio: null }); }
      }
      luCards = out; renderLuCards();
    } catch (e) { toast("Uppslag misslyckades: " + (e.message || e), 4000, "error"); }
    go.classList.remove("busy"); go.innerHTML = IC_SEARCH;
  }
  function wireLookup() {
    const src = m.querySelector("#lu-src");
    m.querySelectorAll("#lu-dir button").forEach((b) => {
      b.classList.toggle("seg-on", b.dataset.d === luDir);
      // Byt riktning UTAN att rensa sökfältet (bara resultaten, som är riktnings-specifika),
      // och slå upp direkt igen. Dialogen öppnas med "från svenska" och slår upp
      // automatiskt; har man skrivit ett utländskt ord byter man riktning – och då är
      // avsikten lika tydlig som första gången. Förut fick man trycka på
      // förstoringsglaset själv, eftersom autouppslaget bara gällde första öppningen.
      b.onclick = () => {
        if (b.dataset.d === luDir) return;        // samma riktning igen = ingenting att göra
        luSrcVal = src.value; luDir = b.dataset.d; luCards = [];
        luAutoDone = true;                        // hindra att wireLookup ALSO slår upp
        renderBody();
        m.querySelector("#lu-src").focus();
        if (luSrcVal.trim()) doLookup();
      };
    });
    m.querySelector("#lu-go").onclick = doLookup;
    src.oninput = () => { luSrcVal = src.value; };
    src.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doLookup(); } });
    renderLuCards();
    if (!luAutoDone) { luAutoDone = true; if (luSrcVal) doLookup(); else src.focus(); } // auto-slå-upp bara vid första öppning (prefill)
    else src.focus();
  }

  // ---- AI (allt-i-ett: skicka/kopiera + klistra in svaret) ----
  // Gästkontot delas av alla som provar appen och får bara den externa vägen. Valet
  // döljs helt i stället för att visas och sedan avvisas av servern.
  function inbyggdTillaten() { return currentUser !== "guest"; }

  function aiBody() {
    const l = inbyggdTillaten() ? aiLage() : "extern";
    return `<label>Antal ord/fraser</label>
      <div class="ai-stepper" style="margin:2px 0 0"><button type="button" id="ai2-dec">−</button><span id="ai2-cnt">${aiCount()}</span><button type="button" id="ai2-inc">+</button></div>
      <label>Tema</label>
      <input type="text" id="ai2-theme" value="${esc(lessonName())}" autocomplete="off" placeholder="t.ex. Sjöfart">
      ${inbyggdTillaten() ? `<label>Hämta orden</label>
      <div class="seg" id="ai2-lage">
        <button type="button" data-l="inbyggd" class="${l === "inbyggd" ? "seg-on" : ""}">Inbyggd</button>
        <button type="button" data-l="extern" class="${l === "extern" ? "seg-on" : ""}">Extern</button>
      </div>` : ""}
      <div id="ai2-mode"></div>
      <div class="modal-actions">
        <button class="btn-secondary" id="ai2-vanster">Stäng</button>
        <button class="btn-primary" id="ai2-hoger">Föreslå ord</button>
      </div>`;
  }

  // Inbyggda lägets tillstånd. Lever så länge dialogen är öppen; byter man flik och
  // tillbaka är förslagen kvar, precis som Slå upp-korten.
  let aiForslag = [], aiLaddar = false, aiFel = null;
  let aiTillfalligtExtern = false;   // efter ett fel, utan att ändra det sparade valet

  function aiDubblettKarta() {
    const m2 = new Map();
    currentSubject.lessons.forEach((l) => l.cards.forEach((c) => {
      const k = normPart(c.front);
      if (k && !m2.has(k)) m2.set(k, l.name);
    }));
    return m2;
  }

  function renderAiMode() {
    const host = m.querySelector("#ai2-mode");
    const vanster = m.querySelector("#ai2-vanster");
    const hoger = m.querySelector("#ai2-hoger");
    if (!host) return;

    if (!inbyggdTillaten() || aiTillfalligtExtern || aiLage() === "extern") {
      host.innerHTML = `<p class="modal-hint" style="margin-top:12px">Öppnas med prompten ifylld (du trycker skicka) – klistra sedan in svaret.</p>
        ${aiActionHTML("ai2")}
        <div class="add-divider">När du fått svaret</div>
        <div id="ai2-clipmsg"></div>
        <textarea id="ai2-paste" rows="3" autocapitalize="none" autocorrect="off" placeholder="Klistra in AI:ns svar här"></textarea>`;
      vanster.textContent = "Stäng"; vanster.onclick = () => closeModal();
      hoger.textContent = "Lägg till från svaret";
      hoger.disabled = false;
      hoger.onclick = () => commitCards(parseLines(m.querySelector("#ai2-paste").value));
      wireExternAi();
      return;
    }

    // ---- inbyggt ----
    if (aiLaddar) {
      host.innerHTML = `<div class="ai-vanta"><div class="ai-spin"></div>
        <div class="ai-vanta-t">Tar fram ${esc(String(aiCount()))} ord …</div>
        <div class="ai-vanta-s">${esc(aiTemaNu())} på ${esc(foreignLabel.toLowerCase())}</div></div>`;
      vanster.textContent = "Stäng"; vanster.onclick = () => closeModal();
      hoger.textContent = "Föreslår …"; hoger.disabled = true; hoger.onclick = null;
      return;
    }

    if (!aiForslag.length) {
      host.innerHTML = (aiFel
        ? `<div class="ai-fel"><b>${esc(AI_FEL[aiFel.kod] ? AI_FEL[aiFel.kod].rubrik : AI_FEL.okant.rubrik)}</b>`
          + `${esc(AI_FEL[aiFel.kod] ? AI_FEL[aiFel.kod].text : AI_FEL.okant.text)}`
          + `${aiFel.kod === "inga-nya" ? "" : `<div class="ai-fel-tips"><button type="button" class="btn-secondary ai-mer" id="ai2-byt">Fråga din egen AI i stället</button></div>`}</div>`
        : `<p class="modal-hint" style="margin-top:12px">Appen frågar modellen själv – du får orden i en lista att granska innan något sparas.</p>`);
      const byt = m.querySelector("#ai2-byt");
      // En knapp som byter läge på plats, i stället för en text som ber om att leta
      // efter ett reglage. Valet sparas inte: budgeten är tillbaka i morgon och då
      // ska Inbyggd vara kvar som förval.
      if (byt) byt.onclick = () => { aiTillfalligtExtern = true; renderAiMode(); };
      vanster.textContent = "Stäng"; vanster.onclick = () => closeModal();
      hoger.textContent = "Föreslå ord"; hoger.disabled = false; hoger.onclick = () => koraForslag(false);
      return;
    }

    const valda = aiForslag.filter((f) => f.vald).length;
    host.innerHTML = `<div class="ai-bar"><span class="ai-n">${valda} valda</span>
        <button type="button" class="link-action" id="ai2-toggla">${valda ? "Avmarkera alla" : "Välj alla"}</button></div>
      <div class="ai-lista">${aiForslag.map((f, i) => `
        <div class="ai-w ${f.vald ? "on" : "off"} ${f.dup ? "dup" : ""}" data-i="${i}">
          <div class="ai-cb">${f.vald ? "✓" : ""}</div>
          <div class="ai-txt">
            <div class="ai-fo" dir="auto">${esc(f.foreign)}</div>
            <div class="ai-sv">${esc(f.swedish)}</div>
            ${f.tr ? `<div class="ai-bo">${esc(f.tr)}</div>` : ""}
            ${f.form ? `<div class="ai-bo" dir="auto">${esc(f.form)}</div>` : ""}
            ${f.dup ? `<div class="ai-dup">finns redan i ${esc(f.dup)}</div>` : ""}
          </div>
          ${f.prio ? `<div class="ai-p p${f.prio}">${f.prio}</div>` : ""}
        </div>`).join("")}</div>
      <button type="button" class="btn-secondary ai-mer" id="ai2-mer">Hämta 10 till</button>`;

    host.querySelectorAll(".ai-w").forEach((el) => el.onclick = () => {
      const f = aiForslag[+el.dataset.i]; f.vald = !f.vald; renderAiMode();
    });
    m.querySelector("#ai2-toggla").onclick = () => {
      const nagon = aiForslag.some((f) => f.vald);
      aiForslag.forEach((f) => { f.vald = !nagon; }); renderAiMode();
    };
    m.querySelector("#ai2-mer").onclick = () => koraForslag(true);
    vanster.textContent = "Börja om"; vanster.onclick = () => { aiForslag = []; aiFel = null; renderAiMode(); };
    hoger.textContent = `Lägg till ${valda}`;
    hoger.disabled = !valda;
    hoger.onclick = () => commitCards(aiForslag.filter((f) => f.vald).map((f) => ({
      front: f.foreign, back: f.swedish, prio: f.prio,
      form: formsOn() ? f.form : "", tr: subjectUsesTranslit() ? f.tr : "",
    })));
  }

  const aiTemaNu = () => (m.querySelector("#ai2-theme").value || lessonName()).trim() || lessonName() || "temat";

  async function koraForslag(mer) {
    const tema = aiTemaNu();
    aiLaddar = true; aiFel = null; renderAiMode();
    try {
      const nya = await foreslaLektion({
        tema,
        antal: mer ? 10 : aiCount(),
        // Modellen ska inte föreslå om det som redan står i listan.
        undvik: aiForslag.map((f) => f.foreign),
      });
      const dupKarta = aiDubblettKarta();
      // Mängden växer medan vi går igenom: modellen upprepar sig ibland inom SAMMA
      // svar också, inte bara mellan omgångar ("la mela" och "La Mela").
      const sedda = new Set(aiForslag.map((f) => normPart(f.foreign)));
      const rader = [];
      nya.forEach((c) => {
        const k = normPart(c.foreign);
        if (!k || sedda.has(k)) return;
        sedda.add(k);
        const dup = dupKarta.get(k) || "";
        rader.push({ ...c, dup, vald: !dup });            // dubbletter avkryssade från start
      });
      aiForslag = mer ? aiForslag.concat(rader) : rader;
      track("ai-inbyggd/" + (mer ? "mer" : "forsta"));
      if (!aiForslag.length) aiFel = { kod: "inga-nya" };
    } catch (e) {
      aiFel = { kod: e.kod || "natverk", detalj: String(e.message || e) };
      track("ai-inbyggd/fel" + (e.kod ? "/" + e.kod : ""));
    }
    aiLaddar = false; renderAiMode();
  }
  function wireAi() {
    m.querySelector("#ai2-dec").onclick = () => { m.querySelector("#ai2-cnt").textContent = setAiCount(aiCount() - 5); };
    m.querySelector("#ai2-inc").onclick = () => { m.querySelector("#ai2-cnt").textContent = setAiCount(aiCount() + 5); };
    m.querySelectorAll("#ai2-lage button").forEach((b) => b.onclick = () => {   // saknas för gäst
      setAiLage(b.dataset.l); aiTillfalligtExtern = false;
      m.querySelectorAll("#ai2-lage button").forEach((x) => x.classList.toggle("seg-on", x === b));
      track("ai-lage/" + b.dataset.l);
      renderAiMode();
    });
    renderAiMode();
  }

  // Gamla vägen: prompt ut till en extern AI, svaret tillbaka via inklistring. Oförändrad
  // – den ska fungera exakt som förut, både för jämförelsen och som reservväg.
  function wireExternAi() {
    const promptNow = () => buildAiPrompt(aiCount(), aiTemaNu());
    // Modalen behålls här (till skillnad från openAiDialog) → paste-rutan finns kvar vid retur.
    wireAiAction(m, "ai2", promptNow, (val, q) => {
      if (val === "copy") {
        try { if (navigator.clipboard) navigator.clipboard.writeText(q).catch(() => {}); } catch (_) {}
        track("ai-prompt-kopierad");
        toast("Prompten kopierad – klistra in i din AI", 2600);
        return;
      }
      const base = val === "gpt" ? "https://chatgpt.com/?q=" : "https://claude.ai/new?q=";
      track("ai-oppna/" + val); markExternalNav(); location.href = base + encodeURIComponent(q);
    });
    // Urklipps-knappen är dold tills vidare (behåller koden – guardad om #ai2-clip saknas).
    const clipBtn = m.querySelector("#ai2-clip");
    if (clipBtn) clipBtn.onclick = async () => {
      const msg = m.querySelector("#ai2-clipmsg"), ta = m.querySelector("#ai2-paste");
      let text = "";
      try { text = navigator.clipboard && navigator.clipboard.readText ? await navigator.clipboard.readText() : ""; }
      catch (_) { msg.innerHTML = `<div class="paste-msg warn">Kunde inte läsa urklipp – klistra in manuellt i rutan nedan.</div>`; return; }
      const rows = parseLines(text || "");
      if (rows.length) { ta.value = text; msg.innerHTML = `<div class="paste-msg ok">✓ Hittade ${rows.length} ${rows.length === 1 ? "glosa" : "glosor"} – tryck Lägg till.</div>`; }
      else { msg.innerHTML = `<div class="paste-msg warn">Det där ser inte ut som glosor. Kopiera AI:ns svar (raderna med <b>;</b>) och försök igen.</div>`; }
    };
  }

  const lessonPickEl = m.querySelector("#add-lesson-pick"); // flyttas in ovanför knapparna per läge
  function renderBody() {
    if (pickLesson) m.appendChild(lessonPickEl); // parkera i modal-roten så innerHTML-bytet inte kastar bort select:en
    bodyEl.innerHTML = seg === "manual" ? manualBody() : seg === "lookup" ? lookupBody() : aiBody();
    // Inte alla lägen har en knapp som heter add-cancel (AI-fliken byter ut sina
    // knappar per läge). Utan den här kontrollen kastade raden på null, renderingen
    // dog mitt i, och INGA handtag kopplades – dialogen såg ut att hänga sig.
    const avbryt = m.querySelector("#add-cancel");
    if (avbryt) avbryt.onclick = closeModal;
    if (seg === "manual") m.querySelector("#add-manual-ok").onclick = () => commitCards(parseLines(m.querySelector("#add-manual").value));
    else if (seg === "lookup") { m.querySelector("#lu-add").onclick = () => commitCards(luCards.map((c) => ({ front: (c.foreign || "").trim(), back: (c.swedish || "").trim(), prio: c.prio, form: formsOn() ? (c.form || "") : "", tr: subjectUsesTranslit() ? (c.tr || "") : "" }))); wireLookup(); }
    else wireAi();
    if (pickLesson) { const acts = bodyEl.querySelector(".modal-actions"); bodyEl.insertBefore(lessonPickEl, acts); } // lektionsväljare direkt ovanför Stäng/Lägg till
  }
  function setSeg(s) {
    seg = s;
    m.querySelectorAll("#add-seg button").forEach((b) => b.classList.toggle("seg-on", b.dataset.s === s));
    renderBody();
  }
  m.querySelectorAll("#add-seg button").forEach((b) => b.onclick = () => setSeg(b.dataset.s));
  setSeg(seg);
}

function openTranslate(defaultLessonId, prefill) {
  if (!currentSubject) return;
  currentSubject = freshSubject(); // ta hänsyn till t.ex. nyligen ändrade lektionsnamn
  const fullLang = subjectLang(currentSubject);
  const foreignCode = fullLang.slice(0, 2);
  if (!foreignCode) {
    toast("Sätt ett språk på ämnet först (redigera ämnet ✎)", 4000, "error");
    return;
  }
  const foreignLabel = fullLang ? langLabel(fullLang) : "Utländska";
  let dir = "sv2for";

  const lessonItems = currentSubject.lessons
    .slice().sort((a, b) => sortCollator.compare(a.name, b.name)) // alfabetiskt i väljaren
    .map((l) => ({ value: l.id, label: l.name }))
    .concat([{ value: "__new__", label: "➕ Ny lektion…" }]);

  const m = openModal(`
    <h3>Slå upp ord</h3>
    <div class="seg" id="t-dir">
      <button data-dir="sv2for" class="seg-on">Svenska → ${esc(foreignLabel)}</button>
      <button data-dir="for2sv">${esc(foreignLabel)} → Svenska</button>
    </div>
    <label id="t-src-label">Svenska</label>
    <div class="t-row">
      <input type="text" id="t-src" autocomplete="off" autocapitalize="none" autocorrect="off" placeholder="t.ex. nord;syd;väst" />
      <button class="btn-secondary t-lookup" id="t-lookup">🔎</button>
    </div>
    <label id="t-dst-label">${esc(foreignLabel)}</label>
    <input type="text" id="t-dst" autocomplete="off" autocapitalize="none" autocorrect="off" placeholder="översättning (redigerbar)" />
    <label>Lägg till i</label>
    <div id="t-lesson-mount"></div>
    <input type="text" id="t-newlesson" class="hidden" placeholder="Namn på ny lektion" autocomplete="off" />
    <div class="modal-actions">
      <button class="btn-secondary" id="m-cancel">Stäng</button>
      <button class="btn-primary" id="t-add">Lägg till</button>
    </div>
    <p class="modal-hint">Flera ord? Separera med <b>;</b> (t.ex. <code>nord;syd;väst</code>) så blir det en glosa var. Översättning via MyMemory – kontrollera & justera vid behov.</p>`);

  const srcI = m.querySelector("#t-src");
  const dstI = m.querySelector("#t-dst");
  const newLessonI = m.querySelector("#t-newlesson");
  const lessonSel = buildSelect(lessonItems, defaultLessonId, (v) => {
    newLessonI.classList.toggle("hidden", v !== "__new__");
  });
  m.querySelector("#t-lesson-mount").appendChild(lessonSel.el);
  srcI.focus();

  if (!currentSubject.lessons.length) {
    lessonSel.value = "__new__";
    newLessonI.classList.remove("hidden");
  }

  function applyDir() {
    m.querySelectorAll("#t-dir button").forEach((b) => b.classList.toggle("seg-on", b.dataset.dir === dir));
    const sv = dir === "sv2for";
    m.querySelector("#t-src-label").textContent = sv ? "Svenska" : foreignLabel;
    m.querySelector("#t-dst-label").textContent = sv ? foreignLabel : "Svenska";
    srcI.placeholder = sv ? "t.ex. nord;syd;väst" : "t.ex. nord;sud;ovest";
  }
  m.querySelectorAll("#t-dir button").forEach((b) => (b.onclick = () => { dir = b.dataset.dir; applyDir(); srcI.focus(); }));

  const splitTerms = (s) => (s || "").split(";").map((x) => x.trim()).filter(Boolean);

  async function lookup() {
    const parts = splitTerms(srcI.value);
    if (!parts.length) return;
    const [from, to] = dir === "sv2for" ? ["sv", foreignCode] : [foreignCode, "sv"];
    dstI.value = "…";
    try {
      const out = [];
      for (const p of parts) out.push(matchCase(p, await doTranslate(p, from, to))); // ett ord i taget
      dstI.value = out.join("; "); // flera → samma ordning, separerade med ;
    } catch (e) {
      dstI.value = "";
      toast("Översättning misslyckades: " + e.message, 4000, "error"); // toast syns ovanför modalen
    }
  }
  m.querySelector("#t-lookup").onclick = lookup;
  srcI.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); lookup(); } });

  // Förifyll sökordet (svenska → utländskt) och slå upp direkt – då behöver man bara välja lektion.
  if (prefill) { srcI.value = prefill; lookup(); }

  m.querySelector("#m-cancel").onclick = closeModal;
  m.querySelector("#t-add").onclick = async () => {
    const srcParts = splitTerms(srcI.value);
    const dstParts = splitTerms(dstI.value);
    if (!srcParts.length || !dstParts.length) { toast("Fyll i båda fälten (slå upp eller skriv själv)", 3000, "error"); return; }
    if (srcParts.length !== dstParts.length) {
      toast(`Olika antal ord: ${srcParts.length} mot ${dstParts.length}. Lika många på båda sidor (separera med ;).`, 4500, "error");
      return;
    }
    // para ihop term för term → en glosa per par (front = utländskt, back = svenska)
    const cards = srcParts.map((sp, i) => {
      const dp = dstParts[i];
      return dir === "sv2for" ? { front: dp, back: sp } : { front: sp, back: dp };
    });
    // läs lektionsval INNAN dubblettdialogen (som ersätter denna modal)
    const newName = lessonSel.value === "__new__" ? newLessonI.value.trim() : null;
    if (lessonSel.value === "__new__" && !newName) { toast("Ange namn på den nya lektionen", 3000, "error"); return; }
    const finalCards = await confirmDuplicates(currentSubject, cards);
    if (!finalCards) return;                                   // avbröt
    if (!finalCards.length) { toast("Inget nytt – alla fanns redan", 3000); return; }
    const lessonId = newName ? createLessonReturning(currentSubject.id, newName) : lessonSel.value;
    addCards(currentSubject.id, lessonId, finalCards);
    flash(finalCards.length === 1 ? `La till "${finalCards[0].front}" ✓` : `La till ${finalCards.length} ord ✓`, 2000);
    closeModal();
  };
}

// #translate-subject är DOLT i ＋-menyn (se index.html) – dess "Slå upp & lägg till"
// överlappar nu med Slå upp-segmentet i openAddDialog. Handlern behålls så länge så
// den är redo om vi återinför den (antingen strykning, eller genväg in i openAddDialog).
$("translate-subject").onclick = () => openTranslate(null); // lektionslistans ＋-meny (väljer lektion) – enas senare
// (＋ Lägg till ord på lektionsskärmen går via openAddDialog; #translate-words-knappen borttagen)

// =========================================================================
//  CSV-import → lektioner (sektion;ord;svenska;favorit;minnesregel;prio;böjning;uttal)
// =========================================================================
// Tecken-för-tecken-parser som klarar citerade fält (med ; eller , inuti) och "" som escape.
function parseCsvRecords(text, delim) {
  const rows = [];
  let row = [], field = "", inQ = false;
  text = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === delim) { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function detectDelim(text) {
  const firstLine = (text.replace(/^﻿/, "").split("\n")[0] || "");
  return (firstLine.split(";").length - 1) >= (firstLine.split(",").length - 1) ? ";" : ",";
}

const FAV_FALSEY = new Set(["", "0", "nej", "no", "false", "n"]);
// Läs alla valda filer → lista av {sektion, front, back, fav, hint, prio, form}
function readCsvFiles(files) {
  return Promise.all([...files].map((f) => f.text())).then((texts) => {
    const out = [];
    texts.forEach((text) => {
      const delim = detectDelim(text);
      const rows = parseCsvRecords(text, delim);
      rows.forEach((r, i) => {
        const sektion = (r[0] || "").trim();
        const front = (r[1] || "").trim();
        const back = (r[2] || "").trim();
        if (i === 0 && sektion.toLowerCase() === "sektion") return; // rubrikrad
        if (!sektion || !front || !back) return;
        const fav = !FAV_FALSEY.has((r[3] || "").trim().toLowerCase());
        const hint = (r[4] || "").trim();
        const rawPrio = (r[5] || "").trim();
        const prio = rawPrio === "1" || rawPrio === "2" || rawPrio === "3" ? parseInt(rawPrio, 10) : null;
        // Kolumn 7 = böjning (kortets form-fält). Klammer runt värdet är tillåten,
        // så en rad kopierad från inklistringsformatet funkar rakt av.
        const form = (r[6] || "").trim().replace(/^\{|\}$/g, "").trim();
        // Kolumn 8 = uttal med latinska bokstäver, för språk vars skrift man inte läser
        // än. Visas bara i ämnen där appen använder translitterering (i dag persiska).
        const tr = (r[7] || "").trim();
        out.push({ sektion, front, back, fav, hint, prio, form, tr });
      });
    });
    return out;
  });
}

// Bygg importplan: gruppera per sektion, slå ihop med befintlig lektion (samma namn),
// hoppa över ord som redan finns i ämnet eller som dubbleras i samma lektion.
function buildImportPlan(subject, records) {
  const byName = new Map(); // gemener lektionsnamn -> befintlig lektion
  const existingFronts = new Set(); // normaliserade front i hela ämnet
  subject.lessons.forEach((l) => {
    byName.set(l.name.trim().toLowerCase(), l);
    l.cards.forEach((c) => existingFronts.add(normPart(c.front)));
  });
  const sections = new Map(); // sektionsnamn -> { name, existing, cards:[], seen:Set }
  let skipped = 0;
  records.forEach((rec) => {
    let s = sections.get(rec.sektion);
    if (!s) {
      const ex = byName.get(rec.sektion.toLowerCase()) || null;
      s = { name: rec.sektion, existing: ex, cards: [], seen: new Set() };
      sections.set(rec.sektion, s);
    }
    const k = normPart(rec.front);
    if (existingFronts.has(k) || s.seen.has(k)) { skipped++; return; } // redan i ämnet / dubbel i samma import-lektion
    s.seen.add(k);
    s.cards.push(rec);
  });
  const list = [...sections.values()].filter((s) => s.cards.length);
  const newCount = list.filter((s) => !s.existing).length;
  const mergeCount = list.filter((s) => s.existing).length;
  const wordCount = list.reduce((n, s) => n + s.cards.length, 0);
  return { list, newCount, mergeCount, wordCount, skipped };
}

function commitImport(subject, plan) {
  const sid = subject.id;
  const updates = {};
  const order0 = Date.now();
  const newLessonIds = [];
  const favKeys = [];
  plan.list.forEach((s, si) => {
    let lid = s.existing && s.existing.id;
    if (!lid) {
      lid = db.ref(`content/subjects/${sid}/lessons`).push().key;
      updates[`${sid}/lessons/${lid}/name`] = s.name;
      updates[`${sid}/lessons/${lid}/order`] = order0 + si;
      updates[`${sid}/lessons/${lid}/createdAt`] = TS;
      newLessonIds.push(lid);
    }
    s.cards.forEach((rec, ci) => {
      const ck = db.ref(`content/subjects/${sid}/lessons/${lid}/cards`).push().key;
      const card = { front: rec.front, back: rec.back, hint: rec.hint || null, order: order0 + si * 1000 + ci, createdAt: TS };
      if (rec.prio === 1 || rec.prio === 2 || rec.prio === 3) card.prio = rec.prio;
      if (rec.form) card.form = rec.form;
      if (rec.tr) card.tr = rec.tr;
      updates[`${sid}/lessons/${lid}/cards/${ck}`] = card;
      if (rec.fav) favKeys.push(`${normPart(rec.front)}|${normPart(rec.back)}`);
    });
  });
  // Stjärnmärken (personligt) + nya lektioner pausade (personligt) – innan skrivningen ekar tillbaka
  favKeys.forEach((k) => setFavKey(k, true));
  newLessonIds.forEach((lid) => setLessonPaused(lid, true));
  return enqueue([{ op: "batch", updates }]); // paths relativa content/subjects
}

async function startCsvImport(files) {
  if (!files || !files.length) return;
  const subject = freshSubject();
  if (!subject) return;
  let records;
  try { records = await readCsvFiles(files); }
  catch (e) { toast("Kunde inte läsa filen: " + e.message, 4000, "error"); return; }
  if (!records.length) { toast("Hittade inga giltiga rader (sektion;italienska;svenska)", 4000, "error"); return; }
  const plan = buildImportPlan(subject, records);
  if (!plan.wordCount) { toast("Inget nytt att importera – allt fanns redan", 4000); return; }

  // En fil vars FÖRSTA kolumn inte är lektionsnamnet (t.ex. en inklistringsfil,
  // där ordet står först) ger en lektion per rad. Det syns på att nästan varje
  // sektion bara innehåller ett ord – varna innan något skrivs.
  const singles = plan.list.filter((s) => s.cards.length === 1).length;
  const enPerLektion = plan.list.length >= 5 && singles / plan.list.length >= 0.9;
  const varning = enPerLektion ? `
    <p class="modal-warn">⚠️ <b>${singles} av ${plan.list.length}</b> lektioner får ett enda ord.
      Står lektionsnamnet verkligen i <b>första</b> kolumnen? I en inklistringsfil
      står ordet först – då blir varje ord en egen lektion.</p>` : "";

  const sample = plan.list.slice(0, 8).map((s) =>
    `<li>${esc(s.name)} <span class="dup-lesson">(${s.cards.length}${s.existing ? ", befintlig" : ""})</span></li>`).join("");
  const more = plan.list.length > 8 ? `<li class="dup-lesson">…och ${plan.list.length - 8} till</li>` : "";
  const m = openModal(`
    <h3>Importera CSV</h3>
    <p class="modal-hint"><b>${plan.wordCount}</b> ord i <b>${plan.list.length}</b> lektioner
      (${plan.newCount} nya, ${plan.mergeCount} befintliga)${plan.skipped ? ` · ${plan.skipped} dubbletter hoppas över` : ""}.
      Nya lektioner importeras <b>pausade</b>.</p>
    ${varning}
    <ul class="dup-list">${sample}${more}</ul>
    <div class="modal-actions">
      <button class="btn-secondary" id="imp-cancel">Avbryt</button>
      <button class="btn-primary" id="imp-go">${enPerLektion ? "Importera ändå" : "Importera"}</button>
    </div>`);
  if (enPerLektion) track("import-varning-en-per-lektion");
  m.querySelector("#imp-cancel").onclick = closeModal;
  m.querySelector("#imp-go").onclick = () => {
    closeModal();
    if (plan.list.some((s) => s.cards.some((c) => c.prio))) track("import-med-prio");
    if (plan.list.some((s) => s.cards.some((c) => c.form))) track("import-med-bojning");
    if (enPerLektion) track("import-varning-trots-allt");
    commitImport(subject, plan)
      .then(() => flash(`Importerade ${plan.wordCount} ord i ${plan.list.length} lektioner ✓`, 3000))
      .catch((e) => { writeError(e); toast("Importen misslyckades: " + (e.code || e.message), 5000, "error"); });
  };
}

$("import-csv").onclick = () => { const inp = $("csv-file"); inp.value = ""; inp.click(); };
// Öppna CSV-mallen utan att navigera webviewen (iOS-PWA gav vit sida med target=_blank).
// Bygg filen och öppna delningsbladet (Spara i Filer m.m.); desktop → vanlig nedladdning.
async function downloadTemplate(e) {
  if (e) e.preventDefault();
  track("csv-mall");
  try {
    const blob = await (await fetch("mall.csv")).blob();
    const file = new File([blob], "mall.csv", { type: "text/csv" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: "Flippa CSV-mall" }); } catch (_) {}
      return; // delat eller avbrutet – lämna aldrig appen
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = "mall.csv";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  } catch (_) {
    window.open("mall.csv", "_blank"); // sista utväg
  }
}
["dl-template", "dl-template-help"].forEach((id) => { const el = $(id); if (el) el.addEventListener("click", downloadTemplate); });
$("csv-file").addEventListener("change", (e) => { startCsvImport(e.target.files); });

// ＋-meny: samlar Ny lektion / Slå upp & lägg till ord / Importera CSV under en knapp.
// Menyvalens egna onclick-handlers (add-lesson/translate-subject/import-csv) är redan
// bundna på id ovan – här sköts bara öppna/stäng.
const addMenuBtn = $("add-menu-btn"), addMenu = $("add-menu");
function closeAddMenu() { addMenu.classList.add("hidden"); addMenuBtn.classList.remove("active"); }
addMenuBtn.onclick = (e) => {
  e.stopPropagation();
  const open = addMenu.classList.toggle("hidden") === false;
  addMenuBtn.classList.toggle("active", open);
};
$("library-btn").onclick = openLibrary;
addMenu.addEventListener("click", () => closeAddMenu()); // klick på ett val stänger menyn (valets handler kör ändå)
document.addEventListener("click", (e) => {
  if (!addMenu.classList.contains("hidden") && !addMenu.contains(e.target) && e.target !== addMenuBtn) closeAddMenu();
});

// Sök i lektions- och ordlistan hanteras nu av setupScrollSearch (lessonsSearchCtl /
// editorSearchCtl) längre upp: fältet lever överst i den scrollande listan, knappen
// visar/döljer det, och ett hårt drag i toppen ger fokus.

// =========================================================================
//  Backup: exportera / importera SRS-statistik (localStorage)
// =========================================================================
function buildBackup() {
  return JSON.stringify({
    app: "flippa",
    version: 1,
    exportedAt: new Date().toISOString(),
    srs: srs,
    sessionLimit: localStorage.getItem(SESSION_LIMIT_KEY) || "5",
    newPerDay: localStorage.getItem(NEW_PER_DAY_KEY) || "10",
    stats: getStats(),
  }, null, 0);
}

function downloadBackup(data) {
  const blob = new Blob([data], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `flippa-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openExport() {
  const data = buildBackup();
  const count = Object.keys(srs).length;
  const m = openModal(`
    <h3>Exportera statistik</h3>
    <p class="modal-hint">Din inlärningsstatistik (${count} poster) ligger lokalt och försvinner om du avinstallerar appen eller rensar webbläsardata. Spara den här som backup. Glosorna i sig ligger redan tryggt i molnet.</p>
    <textarea id="exp-text" readonly>${esc(data)}</textarea>
    <div class="modal-actions">
      <button class="btn-secondary" id="m-cancel">Stäng</button>
      <button class="btn-primary" id="exp-copy">Kopiera</button>
    </div>
    <button class="full-btn" id="exp-download">⬇︎ Ladda ner som fil</button>`);
  m.querySelector("#m-cancel").onclick = closeModal;
  m.querySelector("#exp-copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(data);
      flash("Kopierat ✓", 1500);
    } catch {
      m.querySelector("#exp-text").select();
      toast("Markera och kopiera manuellt", 3000, "error");
    }
  };
  m.querySelector("#exp-download").onclick = () => downloadBackup(data);
}

function openImport() {
  const m = openModal(`
    <h3>Importera statistik</h3>
    <p class="modal-hint">Välj en backup-fil eller klistra in JSON. Statistiken slås ihop med befintlig (importerad vinner vid krock).</p>
    <input type="file" id="imp-file" accept="application/json,.json" />
    <textarea id="imp-text" placeholder="…eller klistra in backup-JSON här"></textarea>
    <div class="modal-actions">
      <button class="btn-secondary" id="m-cancel">Avbryt</button>
      <button class="btn-primary" id="imp-go">Importera</button>
    </div>`);
  const ta = m.querySelector("#imp-text");
  m.querySelector("#imp-file").onchange = (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => { ta.value = reader.result; };
    reader.readAsText(f);
  };
  m.querySelector("#m-cancel").onclick = closeModal;
  m.querySelector("#imp-go").onclick = () => {
    const txt = ta.value.trim();
    if (!txt) { toast("Välj en fil eller klistra in JSON först", 3000, "error"); return; }
    let obj;
    try { obj = JSON.parse(txt); } catch { toast("Ogiltig JSON", 3000, "error"); return; }
    const imported = obj && obj.srs;
    if (!imported || typeof imported !== "object") { toast("Hittar ingen statistik i filen", 3000, "error"); return; }
    let n = 0;
    for (const k in imported) { srs[k] = imported[k]; n++; }
    saveSRS();
    migrateSrsKeys(content); // konvertera ev. gammal ID-nycklad backup till ordnyckel
    if (obj.sessionLimit != null) settSessionLimit(obj.sessionLimit, true);
    if (obj.newPerDay != null) lsSet(NEW_PER_DAY_KEY, String(obj.newPerDay));
    if (Array.isArray(obj.stats)) { // slå ihop träningsstatistik (unik på ts), behåll båda
      const merged = new Map(getStats().map((r) => [r.ts, r]));
      obj.stats.forEach((r) => { if (r && r.ts != null) merged.set(r.ts, r); });
      const arr = [...merged.values()].sort((a, b) => a.ts - b.ts);
      lsSet(STATS_KEY, JSON.stringify(arr));
    }
    closeModal();
    flash(`Importerade statistik för ${n} kort ✓`, 2500);
    renderCurrentScreen();
  };
}

// (Backup nås numera via Inställningar → Data; se openBackup ovan.)

// =========================================================================
//  Handsfree-läge
// =========================================================================
let handsfreeActive = false;
let hfListening = false;
let hfRecognition = null;
let hfTimeoutId = null;
let hfLoadCardTimer = null;
let hfWakeLock = null;

const hfStatusEl = $("hf-status");

// ---- Lägesväxel: dolt handtag → Svep | Handsfree (beta). Footern speglar läget. ----
const modeHandle = $("mode-handle");
const modeHandleLbl = $("mode-handle-lbl");
const modeSlide = $("mode-slide");
const modeSeg = $("mode-seg");
const cuesHf = document.querySelector(".cues-hf");

// Synka hela UI:t mot om handsfree är aktivt (anropas när HF startar/stoppar –
// även externt, t.ex. när passet tar slut → tillbaka till svep-läge automatiskt).
function setModeUI(hf) {
  modeSeg.classList.toggle("hf", hf);
  modeSeg.querySelectorAll(".mode-opt").forEach((o) => o.classList.toggle("on", (o.dataset.mode === "hf") === hf));
  cuesHf.classList.toggle("hidden", !hf);
  modeHandleLbl.textContent = "Läge: " + (hf ? "Handsfree" : "Svep");
  if (!hf) hfStatusEl.textContent = "Lyssnar…"; // återställ inför nästa gång
  updateAutospeakRow(); // dölj/visa uppläsnings-toggeln beroende på läge
}

function closeModeSlide() {
  modeSlide.classList.remove("open");
  modeHandle.setAttribute("aria-expanded", "false");
}

// Handtaget fäller upp/ihop segmentväxeln (håller låg profil tills man vill byta).
modeHandle.addEventListener("click", () => {
  const open = modeSlide.classList.toggle("open");
  modeHandle.setAttribute("aria-expanded", open ? "true" : "false");
});

// Segmentvalet driver läget. HF sätts bara om mikrofonen faktiskt gick att få
// (startHandsfree → setModeUI(true) vid lyckat läge; misslyckas → vi står kvar på Svep).
modeSeg.querySelectorAll(".mode-opt").forEach((opt) => {
  opt.addEventListener("click", async () => {
    if (opt.dataset.mode === "hf") {
      if (!handsfreeActive) await startHandsfree();
    } else if (handsfreeActive) {
      stopHandsfree();
    } else {
      setModeUI(false);
    }
    closeModeSlide();
  });
});

let hfMicGranted = false;

async function startHandsfree() {
  if (!session || !session.current) return;
  // iOS låser talsyntesen tills den körts i en användargest. Lås upp TTS synkront HÄR,
  // i tryck-gesten (görs alltid, även om getUserMedia saknas).
  unlockSpeech();
  // Säkra mikrofonen INNAN vi läser upp något. Annars läses ordet upp och passet
  // "dör" tyst så fort taligenkänningen nekas (knappen släcks) – förvirrande. Fela
  // hellre tidigt, med ett åtgärdbart meddelande, och läs inte upp ordet i onödan.
  if (!hfMicGranted) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast("Den här enheten ger inte appen mikrofon för handsfree. Prova att öppna Flippa i Safari i stället för från hemskärmen.", 5500, "error");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop()); // behöver inte strömmen – taligenkänningen sköter sin egen
      hfMicGranted = true;
    } catch (_) {
      toast("Mikrofonåtkomst nekad. Tillåt mikrofonen i Inställningar (eller öppna Flippa i Safari) för att köra handsfree.", 5500, "error");
      return;
    }
    if (!session || !session.current) return; // sessionen kan ha hunnit avslutas under await
  }
  track("handsfree-pa");
  handsfreeActive = true;
  setModeUI(true);
  // Snäpp tillbaka till framsidan om kortet råkar vara flippat
  if (card.classList.contains("flipped")) {
    cardInner.style.transition = "none";
    card.classList.remove("flipped");
    void cardInner.offsetWidth;
    cardInner.style.transition = "";
  }
  if ("wakeLock" in navigator) {
    navigator.wakeLock.request("screen").then((lock) => { hfWakeLock = lock; }).catch(() => {});
  }
  hfSpeakFront();
}

function stopHandsfree() {
  if (!handsfreeActive) return;
  handsfreeActive = false;
  hfListening = false;
  setModeUI(false);
  hfStatusEl.textContent = "";
  clearTimeout(hfTimeoutId);
  clearTimeout(hfLoadCardTimer);
  if (hfRecognition) { try { hfRecognition.abort(); } catch (_) {} hfRecognition = null; }
  if (hfWakeLock) { hfWakeLock.release().catch(() => {}); hfWakeLock = null; }
  speechSynthesis.cancel();
}

// Vilket text + språk som visas på fram- resp. baksidan just nu
function hfText(back) {
  const c = session.current;
  const f2b = session.shownDir === "f2b";
  return back ? (f2b ? c.back : c.front) : (f2b ? c.front : c.back);
}
function hfLang(back) {
  const foreign = subjectLang(currentSubject);
  const f2b = session.shownDir === "f2b";
  return back ? (f2b ? "sv-SE" : foreign) : (f2b ? foreign : "sv-SE");
}

function hfStopListening() {
  hfListening = false;
  clearTimeout(hfTimeoutId);
  if (hfRecognition) { try { hfRecognition.abort(); } catch (_) {} hfRecognition = null; }
}

function hfSpeakFront() {
  if (!handsfreeActive || !session || !session.current) return;
  clearTimeout(hfLoadCardTimer);
  hfStopListening();
  hfStatusEl.textContent = "";
  speak(hfText(false), hfLang(false), () => {
    if (handsfreeActive) hfStartListening(true);
  });
}

function hfSpeakBack(thenGrade) {
  if (!handsfreeActive || !session || !session.current) return;
  clearTimeout(hfLoadCardTimer);
  hfStopListening();
  card.classList.add("flipped");
  // "fail"/"hard" får 2 s eftertänkpaus – men om "hard" har en minnesregel ersätts
  // pausen av att regeln läses upp (i hfFinishGrade), så då räcker iOS-bufferten.
  const c = session.current;
  const willReadHint = thenGrade === "hard" && c && c.hint;
  const pause = (thenGrade === "fail" || (thenGrade === "hard" && !willReadHint)) ? 2000 : 400;
  speak(hfText(true), hfLang(true), () => {
    if (!handsfreeActive) return;
    setTimeout(() => {
      if (!handsfreeActive) return;
      if (thenGrade) hfFinishGrade(thenGrade);
      else hfStartListening(true);
    }, pause);
  });
}

// Betygssätt i röstläge. Vid "hopplöst" (hard) läses minnesregeln upp (svenska)
// som extra förstärkning innan nästa kort – om kortet har en sådan.
function hfFinishGrade(grade) {
  showFeedback(grade);
  const c = session && session.current;
  if (grade === "hard" && c && c.hint && handsfreeActive) {
    speak(c.hint, "sv-SE", () => {
      setTimeout(() => { if (handsfreeActive) flyOut(grade); }, 600);
    });
  } else {
    flyOut(grade);
  }
}

// Kommandon i matchningsordning (längsta/specifika fraser först)
const HF_CMDS = [
  { word: "hopplöst", grade: "hard" },
  { word: "flippa",   grade: null   },
  { word: "inte",     grade: "fail" },
  { word: "bra",      grade: "easy" },
  { word: "kan",      grade: "good" },
];

function hfHandleTranscript(transcript) {
  const t = transcript.toLowerCase();
  // "ångra" → ta tillbaka föregående kort. undoLastAnswer() läser upp det
  // återställda kortet och återupptar lyssning via loadCard. Om inget fanns
  // att ångra, återuppta lyssning direkt.
  if (t.includes("ångra") || t.includes("ongra")) {
    hfStatusEl.textContent = "ångra";
    hfStopListening();
    if (!undoLastAnswer()) hfStartListening(true);
    return true;
  }
  for (const cmd of HF_CMDS) {
    if (!t.includes(cmd.word)) continue;
    hfStatusEl.textContent = cmd.word;
    setTimeout(() => { if (hfStatusEl.textContent === cmd.word) hfStatusEl.textContent = "lyssnar…"; }, 1500);
    if (cmd.grade === null) {
      hfSpeakBack(null);
    } else if (card.classList.contains("flipped")) {
      // Redan flippat → svaret är redan uppläst (via "flippa"), läs inte upp igen.
      // hfFinishGrade läser ändå minnesregeln vid "hopplöst" innan nästa kort.
      hfStopListening();
      hfFinishGrade(cmd.grade);
    } else {
      // Inte flippat → läs upp svaret en gång innan betygssättning.
      hfSpeakBack(cmd.grade);
    }
    return true;
  }
  return false;
}

function hfStartListening(resetTimer) {
  if (!handsfreeActive) return;
  hfListening = true;
  hfStatusEl.textContent = "lyssnar…";

  if (resetTimer) {
    clearTimeout(hfTimeoutId);
    hfTimeoutId = setTimeout(() => {
      if (!handsfreeActive || !hfListening) return;
      if (hfRecognition) { try { hfRecognition.abort(); } catch (_) {} }
      hfListening = false;
      // Upprepa aktuell sida efter 15 s tystnad
      if (card.classList.contains("flipped")) hfSpeakBack(null);
      else hfSpeakFront();
    }, 15000);
  }

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { hfStatusEl.textContent = "Taligenkänning stöds ej på den här enheten"; return; }

  const rec = new SR();
  hfRecognition = rec;
  rec.lang = "sv-SE";
  rec.continuous = false;
  rec.interimResults = false;
  rec.maxAlternatives = 3;

  rec.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (!e.results[i].isFinal) continue;
      for (let j = 0; j < e.results[i].length; j++) {
        if (hfHandleTranscript(e.results[i][j].transcript)) return;
      }
    }
  };

  rec.onerror = (e) => {
    if (e.error === "aborted" || e.error === "no-speech") return;
    if (e.error === "not-allowed") {
      hfStatusEl.textContent = "Mikrofon ej tillåten";
      stopHandsfree();
    }
  };

  rec.onend = () => {
    // iOS stänger av continuous mode — starta om direkt
    if (handsfreeActive && hfListening) {
      setTimeout(() => {
        if (handsfreeActive && hfListening) {
          hfRecognition = null;
          hfStartListening(false); // fortsätt utan att nolla timeout
        }
      }, 250);
    }
  };

  try { rec.start(); } catch (_) {}
}

// =========================================================================
//  PWA + start
// =========================================================================
const APP_VERSION = "v460";
const versionTag = $("version-tag"); // kan saknas om en gammal cachad index.html serveras
let availableVersion = null; // version som ligger på servern, om den skiljer sig
// Är appen sparad för offline? Går annars inte att veta förrän man står utan nät och
// appen vägrar starta – vilket hände på ett flygplan 2026-10-24.
let offlineStatus = null;    // { har, av, saknas } från service workern
// TYST när allt är sparat. En rad som alltid säger "allt är bra" bär ingen
// information och är bara krafs – den ska synas just när något är fel.
function offlineText() {
  if (!offlineStatus || offlineStatus.har >= offlineStatus.av) return "";
  return ` · ⚠️ ${offlineStatus.av - offlineStatus.har} filer saknas offline`;
}
function renderVersionTag() {
  if (!versionTag) return;
  versionTag.textContent = availableVersion
    ? `Flippa ${APP_VERSION} → ${availableVersion} · tryck för att uppdatera`
    : "Flippa " + APP_VERSION + offlineText();
  versionTag.classList.add("tappable");
  versionTag.classList.toggle("update-ready", !!availableVersion);
  // Finns en ny version är raden en uppdateringsknapp, annars versionshistoriken.
  // Saknas filer är raden en felsökningsknapp: visa VILKA, så man slipper en konsol.
  const ofullstandig = offlineStatus && offlineStatus.har < offlineStatus.av;
  versionTag.onclick = availableVersion
    ? () => { track("uppdatering/manuell"); forceUpdate(); }
    : ofullstandig
      ? () => toast("Saknas offline: " + (offlineStatus.saknas || []).join(", "), 8000, "error")
      : openChangelog;
}
renderVersionTag();
// Fråga service workern om cachen är komplett. Svaret kommer som ett meddelande och
// uppdaterar versionsraden.
function fragaOfflineStatus() {
  try {
    const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (sw) sw.postMessage({ type: "flippa-cachestatus" });
  } catch (_) {}
}
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.ready.then(fragaOfflineStatus).catch(() => {});
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") fragaOfflineStatus();
  });
}

// Service workern är enda vägen till ny kod (fetch-handlern är cache-first), och den
// vägen kan fastna: GitHub Pages sätter max-age=600 på sw.js, så en uppdateringskoll kan
// få en gammal fil ur CDN-noden, och misslyckas en installation behåller iOS den gamla
// arbetaren. Därför frågar appen SJÄLV vad som ligger ute – sw.js med en unik query, som
// varken webbläsaren eller CDN:en har sett förut. Cachenamnet i sw.js bumpas vid varje
// deploy, så det är en sanningskälla som inte kan glömmas bort.
const VERSION_RE = /flashcards-(v\d+)/;
async function checkForNewVersion() {
  if (swReloading) return;
  try {
    const r = await fetch(`sw.js?cb=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return;
    const m = VERSION_RE.exec(await r.text());
    const live = m && m[1];
    if (!live || live === APP_VERSION) {
      if (availableVersion) { availableVersion = null; renderVersionTag(); }
      return;
    }
    if (availableVersion !== live) {
      availableVersion = live;
      renderVersionTag();
      track("uppdatering/upptackt");
    }
    pendingReload = true;       // vanliga vägen först: service workern kanske hinner själv
    maybeReloadForUpdate();
  } catch (_) { /* offline – försök igen vid nästa koll */ }
}

// Sista utväg när service workern inte byts ut: töm cacherna och ladda om. Fetch-handlern
// är `cached || fetch`, så utan cache hämtas allt från nätet igen och den nya koden når
// fram även om den gamla arbetaren lever kvar. Görs BARA en gång per version och session
// (annars kan en seg CDN-nod ge en omladdningsloop).
const FORCED_KEY = "flippa-forced-update";
async function forceUpdate() {
  if (swReloading) return;
  swReloading = true;
  try { sessionStorage.setItem(FORCED_KEY, availableVersion || "?"); } catch (_) {}
  try { sessionStorage.setItem("flippa-updated", "1"); } catch (_) {}
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (reg) await reg.update();
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
  } catch (_) {}
  location.reload();
}
function alreadyForced() {
  try { return sessionStorage.getItem(FORCED_KEY) === availableVersion; } catch (_) { return false; }
}

// Ladda bara om för en ny version när det är ofarligt: på ämnes-/lektionslistan eller i
// ordlistan, utan pågående pass, handsfree eller öppen modal. Ordlistan är säker eftersom
// all redigering sker i en modal – och grinden kräver att ingen modal är öppen.
// Osparat innehåll kan alltså inte gå förlorat; outboxen är dessutom durabel.
function isSafeToReloadForUpdate() {
  return (activeScreen === "subjects" || activeScreen === "lessons" || activeScreen === "editor")
    && !session && !handsfreeActive
    && modalRoot.classList.contains("hidden");
}
function maybeReloadForUpdate() {
  if (!pendingReload || swReloading) return;
  if (!isSafeToReloadForUpdate()) return;
  // Vet vi att servern har en nyare version men service workern inte har bytts ut,
  // räcker inte en vanlig omladdning – då serveras samma cachade filer igen.
  if (availableVersion && !alreadyForced()) { forceUpdate(); return; }
  swReloading = true;
  // Flagga att NÄSTA laddning är en uppdaterings-omladdning (ej vanlig kallstart) →
  // splashen visar en lugn text så det inte ser ut som en krasch. sessionStorage
  // överlever reload i samma flik men är tom vid äkta kallstart.
  try {
    sessionStorage.setItem("flippa-updated", "1");
    // Kom tillbaka till samma plats efteråt. Utan detta startar appen på ämneslistan,
    // och en uppdatering mitt i en ordlista skulle kasta ut en ur lektionen.
    sessionStorage.setItem("flippa-restore", JSON.stringify({
      screen: activeScreen,
      subject: currentSubject ? currentSubject.id : null,
      lesson: activeScreen === "editor" ? currentLessonId : null,
    }));
  } catch (_) {}
  location.reload();
}

if ("serviceWorker" in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  // Ny service worker tog över → ladda INTE om direkt (kan vara mitt i ett pass).
  // Markera väntande och ladda om vid nästa säkra tillfälle.
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) return;
    pendingReload = true;
    maybeReloadForUpdate();
  });
  // Notis-tryck när appen redan är öppen: service workern ber oss öppna senaste ämne.
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data && e.data.type === "flippa-open-subject") openLastSubjectFromPush();
    if (e.data && e.data.type === "flippa-cachestatus") {
      offlineStatus = e.data;
      if (e.data.saknas && e.data.saknas.length) console.warn("Saknas i offline-cachen:", e.data.saknas);
      renderVersionTag();
    }
  });
  navigator.serviceWorker
    .register("sw.js", { updateViaCache: "none" })
    .then((reg) => {
      reg.update();
      checkForNewVersion();
      // Leta efter ny version när appen kommer i förgrunden + periodiskt
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") { reg.update(); checkForNewVersion(); }
      });
      setInterval(() => { reg.update(); checkForNewVersion(); }, 60000);
    })
    .catch(() => {});
}

// Kallstart via notis (#pushopen) → öppna senaste ämne när innehållet laddats.
try {
  if (location.hash.indexOf("pushopen") >= 0) {
    pendingPushOpen = true;
    history.replaceState(null, "", location.pathname + location.search);
  }
} catch (_) {}

boot();

// Splash: visa minst SPLASH_MIN_MS (mätt från sidstart) och fejda sedan ut.
// Ändra SPLASH_MIN_MS för annan visningstid.
const SPLASH_MIN_MS = 1800;
(function () {
  const splash = document.getElementById("splash");
  if (!splash) return;
  // Uppdaterings-omladdning (flagga satt i maybeReloadForUpdate) → lugn text så det
  // inte ser ut som en krasch. Nollas direkt; syns inte vid vanlig kallstart.
  try {
    if (sessionStorage.getItem("flippa-updated")) {
      sessionStorage.removeItem("flippa-updated");
      const note = document.getElementById("splash-note"); // finns redan (tom platshållare)
      if (note) note.textContent = "Uppdaterar till senaste versionen…";
    }
  } catch (_) {}
  const t0 = performance.now();
  const hide = () => { splash.classList.add("hide"); setTimeout(() => splash.remove(), 500); };
  const schedule = () => setTimeout(hide, Math.max(0, SPLASH_MIN_MS - (performance.now() - t0)));
  if (document.readyState === "complete") schedule();
  else window.addEventListener("load", schedule);
})();
