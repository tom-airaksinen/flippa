// Färdiga paket (data/bibliotek). Varje fall här har gått sönder på riktigt.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { grupp, test, lika } from "./rapport.mjs";
import { funktion, sandlada } from "./hamta.mjs";

grupp("Bibliotekspaket");

const BIB = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "bibliotek");
const paket = readdirSync(BIB).filter((f) => f.endsWith(".json") && f !== "index.json")
  .map((f) => [f, JSON.parse(readFileSync(join(BIB, f), "utf8"))]);

// v443: det ukrainska provpaketet kom med allmänna förklaringar i minnesregelfältet
// (💡 på kortet). Fältet är inlärarens eget minnesknep – paketen ska lämna det tomt.
test("inget paket fyller i minnesregeln åt inläraren", () => {
  const med = paket.flatMap(([f, p]) => p.lektioner.flatMap((l) =>
    l.kort.filter((k) => k.h).map((k) => `${f}: ${k.f}`)));
  lika(med, []);
});

// v459: svenskan bar ledtrådar som nästan gav bort svaret när kortet visas med svenskan
// först – "Jag är vegetarian. (en kvinna säger вегетаріанка)", "(ordagrant: …)",
// "(me gusta = jag tycker om det)". Svenskan ska vara svenska; böjningar hör hemma i form.
test("svenskan citerar inte målspråket och översätter inte ordagrant", () => {
  const LEDTRAD = /[а-яіїєґ]|ordagrant|kvinna (säger|skriver)|\([^)]*=[^)]*\)/i;
  const med = paket.flatMap(([f, p]) => p.lektioner.flatMap((l) =>
    l.kort.filter((k) => LEDTRAD.test(k.b)).map((k) => `${f}: ${k.f} = ${k.b}`)));
  lika(med, []);
});

// v454: paketet växte från 1 till 20 lektioner. Appen visar siffrorna ur index.json och
// hoppar tyst över en framsida som redan finns – båda ska stämma med det som faktiskt hämtas.
const index = JSON.parse(readFileSync(join(BIB, "index.json"), "utf8")).paket;

test("index.json säger samma antal lektioner och ord som paketfilen", () => {
  const iIndex = index.map((p) => `${p.id}: ${p.lektioner}/${p.ord}`).sort();
  const iFil = paket.map(([, p]) =>
    `${p.id}: ${p.lektioner.length}/${p.lektioner.reduce((n, l) => n + l.kort.length, 0)}`).sort();
  lika(iIndex, iFil);
});

test("hela paketet går att hämta till ett tomt område – inget kort faller bort som dubblett", () => {
  const { buildImportPlan } = sandlada(["buildImportPlan", "normPart"].map((n) => funktion("app.js", n)), {});
  const tappat = paket.map(([f, p]) => {
    const rader = p.lektioner.flatMap((l) => l.kort.map((k) => ({ sektion: l.namn, front: k.f, back: k.b })));
    const plan = buildImportPlan({ lessons: [] }, rader);
    return `${f}: ${plan.skipped} överhoppade, ${plan.newCount}/${p.lektioner.length} lektioner`;
  }).filter((r) => !/: 0 överhoppade, (\d+)\/\1 /.test(r));
  lika(tappat, []);
});
