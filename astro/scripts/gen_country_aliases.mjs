// Alternate country names per UI locale (src/data/country-aliases.json) for the
// home search's exact-country path. The browser's Intl.DisplayNames gives only the
// CLDR primary name ("Côte d’Ivoire" in Spanish); the common alternates live in
// CLDR's -alt-variant / -alt-short entries ("Costa de Marfil", "Elfenbeinküste",
// "Timor Oriental"), which Intl does not expose.
//
// All-caps abbreviations (US, UK, RU, VS, EUA, É.-U.) are dropped: the search
// treats an exact country name as a country listing, so they would hijack ISO-code
// and short name queries.
//
// Committed output; not part of any build. Usage:  node scripts/gen_country_aliases.mjs
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLDR = "https://cdn.jsdelivr.net/npm/cldr-localenames-full@46.0.0/main";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const locales = JSON.parse(readFileSync(path.join(root, "public/i18n/locales.json"), "utf8"));
const OUT = path.join(root, "src/data/country-aliases.json");

const out = {};
for (const { bcp } of Object.values(locales)) {
  const res = await fetch(`${CLDR}/${bcp}/territories.json`);
  if (!res.ok) throw new Error(`${bcp}: HTTP ${res.status}`);
  const names = (await res.json()).main[bcp].localeDisplayNames.territories;
  const byCode = {};
  for (const [key, name] of Object.entries(names)) {
    const m = /^([A-Z]{2})-alt-(?:variant|short)$/.exec(key);
    if (!m || name === names[m[1]]) continue;
    if (name === name.toUpperCase() && name !== name.toLowerCase()) continue; // uncased scripts pass
    (byCode[m[1]] ??= []).push(name);
  }
  out[bcp] = byCode;
}
writeFileSync(OUT, JSON.stringify(out) + "\n");
console.log(`wrote ${OUT} (${readFileSync(OUT).length} bytes)`);
