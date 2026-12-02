// Home MiniSearch: prefix + fuzzy over names, ISO, country. An exact country name,
// in English or the UI language, lists that country's languages instead of ranking
// one hit first.
import MiniSearch from 'minisearch';

const RECORD_SEP = '\x1f';
const ELEMENT_SEP = '\t';
const LINE_SEP = '\n';
const RIGHTS = ['read', 'listen', 'watch', 'app', 'buy', 'other'];
// Score multiplier for a match on the ISO code field (vs. names/countries).
const ISO_BOOST = 5;
const PILL_LABEL = { read: 'Read', listen: 'Listen', watch: 'Watch', app: 'Apps', buy: 'Buy', other: 'Other' };

function decodeSearchIndex(raw) {
  const [headerLine, idxLine, codeLine, slugLine, nmLine, nmsLine, altLine, ccLine, rLine, vnLine] = raw.split(LINE_SEP);
  const countries = {};
  for (const entry of headerLine.split(RECORD_SEP)) {
    const sepIdx = entry.indexOf(ELEMENT_SEP);
    countries[entry.slice(0, sepIdx)] = entry.slice(sepIdx + 1);
  }
  const idxCol = idxLine.split(RECORD_SEP);
  const codeCol = codeLine.split(RECORD_SEP);
  const slugCol = slugLine.split(RECORD_SEP);
  const nmCol = nmLine.split(RECORD_SEP);
  const nmsCol = nmsLine.split(RECORD_SEP);
  const altCol = altLine.split(RECORD_SEP);
  const ccCol = ccLine.split(RECORD_SEP);
  const rCol = rLine.split(RECORD_SEP);
  const vnCol = (vnLine || '').split(RECORD_SEP);
  const data = idxCol.map((idxStr, i) => {
    const cc = ccCol[i] === '' ? [] : ccCol[i].split(ELEMENT_SEP);
    const mask = Number(rCol[i]);
    return {
      idx: Number(idxStr),
      slug: slugCol[i] === '' ? codeCol[i] : slugCol[i],
      code: codeCol[i],
      nm: nmCol[i],
      vn: vnCol[i] || '',
      nms: nmsCol[i] === '' ? [] : nmsCol[i].split(ELEMENT_SEP),
      alt: altCol[i] === '' ? [] : altCol[i].split(ELEMENT_SEP),
      where: cc.map((c) => countries[c]).join(', '),
      cc,
      r: RIGHTS.filter((_, bit) => mask & (1 << bit)),
      _text: '',
    };
  });
  return { countries, data };
}

function esc(s) {
  return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function fold(s) {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670]/g, '')
    .replace(/[\u0623\u0625\u0622]/g, '\u0627')
    .replace(/[\u0649\u06cc]/g, '\u064a')
    .replace(/\u0629/g, '\u0647')
    .toLowerCase();
}

function tokenize(text) {
  const tokens = [];
  const words = String(text).replace(/['\u2019\u02bc\u02bb\ua78c`]/g, '').match(/[\p{L}\p{N}]+/gu) || [];
  for (const w of words) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(w)) {
      for (const ch of w) tokens.push(ch);
    } else {
      tokens.push(w);
    }
  }
  return tokens;
}

function card(r) {
  const pills = (r.r || [])
    .map((k) => `<span class="pill" data-r="${k}"><span data-i18n="pill.${k}">${PILL_LABEL[k]}</span></span>`)
    .join('');
  return (
    `<a class="lang" href="/language/${r.slug}/">` +
    `<div class="top"><span class="code">${esc(r.code)}</span><span class="nm" data-i18n-name="${r.idx}">${esc(r.nm)}</span></div>` +
    (r.vn ? `<div class="variant">${esc(r.vn)}</div>` : '') +
    (r.cc?.length ? `<div class="where">${r.cc.map((c) => `<span data-i18n-country="${esc(c)}">${esc(COUNTRIES[c] || c)}</span>`).join(', ')}</div>` : '') +
    (r.altHit?.length ? `<div class="alt"><span data-i18n="meta.also">Also:</span> ${esc(r.altHit.join(', '))}</div>` : '') +
    `<div class="pills">${pills}</div></a>`
  );
}

async function loadSearchData() {
  // /search-index.txt is served with a hardcoded Content-Encoding: br. Unusual
  // clients can fail to decode; fall back to the plain copy.
  try {
    const res = await fetch('/search-index.txt');
    if (!res.ok) throw new Error(`search-index.txt: HTTP ${res.status}`);
    const decoded = decodeSearchIndex(await res.text());
    if (!Array.isArray(decoded.data) || decoded.data.length < 100) throw new Error('decoded search index looks wrong');
    return decoded;
  } catch (e) {
    console.warn('falling back to uncompressed search index:', e);
    const text = await fetch('/search-index.fallback.txt').then((r) => r.text());
    return decodeSearchIndex(text);
  }
}

const q = document.getElementById('q');
const results = document.getElementById('results');
const rhead = document.getElementById('rhead');
const rcount = document.getElementById('rcount');
const featured = document.getElementById('featured');
const heroStats = document.getElementById('hero-stats');
const browseLink = document.getElementById('browse-link');
const geoSuggest = document.getElementById('geo-suggest');
const worldMap = document.getElementById('world-map');
const form = document.getElementById('hero-form');
const noResults = document.getElementById('noresults');
const nrMsg = document.getElementById('nr-msg');
const nrGeo = document.getElementById('nr-geo');
const geoHome = geoSuggest?.parentElement;
if (!q || !form || !results) throw new Error('home search markup missing');
const hero = form.closest('.hero');

// "Tell us your language is missing" opens the Feedback dialog (it sends this page's
// address, so the ?q= search travels with the message). No Feedback button, no link.
const fbOpen = document.getElementById('fb-open');
const nrMissing = document.getElementById('nr-missing');
if (nrMissing) {
  if (fbOpen) nrMissing.addEventListener('click', () => fbOpen.click());
  else nrMissing.hidden = true;
}

let indexPromise = null;
let indexReady = false;
let records = [];
// code → English name, for result cards (localized by i18n.js via data-i18n-country).
let COUNTRIES = {};
// UI language (BCP 47) → code → CLDR alternate names; see scripts/gen_country_aliases.mjs.
let COUNTRY_ALIASES = {};

// Memoize the in-flight promise, not the finished engine: on a slow network every
// keystroke calls this before the first fetch resolves, and each would otherwise
// start its own download. A failed load is forgotten so the next query retries.
function getIndex() {
  indexPromise ??= buildIndex().catch((e) => {
    indexPromise = null;
    throw e;
  });
  return indexPromise;
}

async function buildIndex() {
  const [{ data, countries }, aliases] = await Promise.all([
    loadSearchData(),
    // Own chunk, fetched with the index; search still works without it.
    import('../data/country-aliases.json').then((m) => m.default, () => ({})),
  ]);
  COUNTRIES = countries;
  COUNTRY_ALIASES = aliases;
  data.forEach((d) => {
    d._text = [d.nm, d.vn, ...(d.nms || []), d.where].filter(Boolean).join(' ');
    d._alt = (d.alt || []).join(' ');
    // Name keys for rank(): main English name first, then variant, localized names, code.
    d._nk = [d.nm, d.vn, ...(d.nms || []), d.code].filter(Boolean).map(nameKey);
    d._ak = (d.alt || []).map(nameKey);
  });
  // Separate fields: the ISO code so a hit on it can be boosted above name/country
  // hits (typing "adj" lists Adioukrou before names starting with "adj"); alternate
  // names so a result can tell us which of them matched (see altHits).
  const engine = new MiniSearch({
    idField: 'idx',
    fields: ['_text', '_alt', 'code'],
    storeFields: ['idx', 'slug', 'code', 'nm', 'vn', 'where', 'cc', 'r', 'alt', '_nk', '_ak'],
    processTerm: (term) => fold(term) || null,
    tokenize,
  });
  engine.addAll(data);
  records = data;
  indexReady = true;
  return engine;
}

// Country name → codes, built per UI language on first use. English names come from
// the index; the UI language's from Intl.DisplayNames, the same source i18n.js uses
// for the country labels on cards, so a name the visitor reads can be typed back
// ("Camerún", "Cameroun", "الكاميرون") without growing the index. CLDR alternates
// cover names Intl lacks ("Costa de Marfil" where Intl says "Côte d’Ivoire").
// Keys (nameKey) ignore case, accents, apostrophes and hyphens: "Cote d'Ivoire" = "Côte d’Ivoire".
const countryMaps = new Map();

function countryCodes(term) {
  const lang = document.documentElement.lang || 'en';
  let byName = countryMaps.get(lang);
  if (!byName) {
    byName = new Map();
    const add = (name, code) => {
      const k = nameKey(name);
      if (!k) return;
      const list = byName.get(k);
      if (!list) byName.set(k, [code]);
      else if (!list.includes(code)) list.push(code);
    };
    // CLDR English too: the dump's names are older ("Swaziland", "East Timor").
    const langs = new Set([lang, 'en']);
    const dns = [];
    for (const l of langs) {
      try { dns.push(new Intl.DisplayNames([l], { type: 'region' })); } catch { /* no Intl.DisplayNames */ }
      for (const [code, names] of Object.entries(COUNTRY_ALIASES[l] || {})) {
        if (COUNTRIES[code]) names.forEach((n) => add(n, code));
      }
    }
    for (const [code, name] of Object.entries(COUNTRIES)) {
      add(String(name), code);
      for (const dn of dns) {
        try {
          const local = dn.of(code);
          if (local && local !== code) add(local, code);
        } catch { /* not an ISO 3166 code */ }
      }
    }
    countryMaps.set(lang, byName);
  }
  return byName.get(nameKey(term));
}

// The alternate names that contributed to a hit. MiniSearch reports the matched
// index terms per field; an alt name is shown only if one of its tokens is such a
// term in the _alt field (so a language found by its main name shows no alt names).
function altHits(hit) {
  const terms = new Set();
  for (const [term, fields] of Object.entries(hit.match || {})) if (fields.includes('_alt')) terms.add(term);
  if (!terms.size) return [];
  return (hit.alt || []).filter((name) => tokenize(name).some((tok) => terms.has(fold(tok))));
}

// Name, words joined by single spaces: "Quechua, Cusco" and "quechua cusco" match.
function nameKey(s) {
  return tokenize(s).map(fold).join(' ');
}

// MiniSearch scores short documents highest, so "english" listed Liberian English
// first and English tenth. Hits whose name IS the query come first: a main, variant
// or localized name or the code (0), then an alternate name (1, e.g. the varieties
// editors also call just "Quechua"), then main names that begin with it (2,
// "Quechua, Cusco"). Those tiers sort by name so a long family reads as a list; the
// rest keep MiniSearch's order.
function rank(hits, term) {
  const k = nameKey(term);
  const tier = (h) => {
    if (h._nk.includes(k)) return 0;
    if (h._ak.includes(k)) return 1;
    return h._nk[0].startsWith(k + ' ') ? 2 : 3;
  };
  return hits
    .map((h) => ({ h, t: tier(h) }))
    .sort((a, b) => a.t - b.t || (a.t < 3 ? a.h.nm.localeCompare(b.h.nm) : 0))
    .map((x) => x.h);
}

// `none` is a query that found nothing: show what to try instead of a bare "0".
function setSearching(on, none = '') {
  hero?.classList.toggle('searching', on);
  [heroStats, browseLink, featured, worldMap].forEach((el) => { if (el) el.hidden = on; });
  const empty = Boolean(on && none && noResults);
  if (empty) {
    // A fresh node each time: i18n.js caches a node's first text as its English.
    nrMsg.innerHTML = `<span data-i18n="results.none" data-i18n-n="${esc(none)}">No language found for “${esc(none)}”.</span>`;
  }
  // The geo hint (your country's chips) moves into the empty state as a suggestion.
  if (geoSuggest) (empty ? nrGeo : geoHome).append(geoSuggest);
  // Otherwise hide it while searching; on clear, restore it only if it is active
  // (rendered and not dismissed — geo-suggest.js owns that via data-geo-shown).
  if (geoSuggest) geoSuggest.hidden = (on && !empty) || geoSuggest.dataset.geoShown !== '1';
  results.hidden = rhead.hidden = !on || empty;
  if (noResults) noResults.hidden = !empty;
}

// #rcount is a role="status" region, so screen readers hear each change. A fresh
// span every time: i18n.js remembers a node's first (English) text as its fallback.
function setStatus(key, english, n) {
  const s = document.createElement('span');
  s.setAttribute('data-i18n', key);
  if (n != null) s.setAttribute('data-i18n-n', n);
  s.textContent = english;
  rcount.replaceChildren(s);
  rhead.classList.toggle('busy', key === 'search.loading');
  window.__seApplyI18n?.(rhead);
}

// "30 languages", in the plural form the UI language needs (chrome keys
// results.count.<CLDR category>).
function setCount(n) {
  const lang = document.documentElement.lang || 'en';
  const cat = new Intl.PluralRules(lang).select(n);
  setStatus(`results.count.${cat}`, `${n.toLocaleString('en')} ${n === 1 ? 'language' : 'languages'}`, n.toLocaleString(lang));
}

// The index is ~220 KB: until it has loaded, say so at once instead of showing nothing.
function showLoading() {
  results.replaceChildren();
  setStatus('search.loading', 'Searching…');
  setSearching(true);
}

// Keeps other params: a shared results link opened with ?lang= stays in that locale
// (updated to the current one if the visitor switched since).
function syncQueryUrl(term) {
  const params = new URLSearchParams(location.search);
  if (params.has('lang') && window.__seLoc) params.set('lang', window.__seLoc);
  if (term) params.set('q', term);
  else params.delete('q');
  const qs = params.toString();
  const want = qs ? `/?${qs}` : '/';
  if (location.pathname + location.search !== want) history.replaceState(null, '', want);
}

let searchSeq = 0;

async function search(term) {
  const seq = ++searchSeq;
  const t = String(term || '').trim();
  if (!t) {
    setSearching(false);
    syncQueryUrl('');
    return;
  }
  if (!indexReady) showLoading();
  let ms;
  try {
    ms = await getIndex();
  } catch (e) {
    console.error(e);
    if (seq === searchSeq) setStatus('search.failed', 'Search could not load. Check your connection and try again.');
    return;
  }
  // Queries typed while the index was loading all resume here; only the newest renders.
  if (seq !== searchSeq) return;
  const codes = countryCodes(t);
  const hits = codes?.length
    ? records.filter((d) => (d.cc || []).some((c) => codes.includes(c))).sort((a, b) => a.nm.localeCompare(b.nm))
    : rank(ms.search(t, { prefix: true, fuzzy: 0.2, combineWith: 'AND', boost: { code: ISO_BOOST } }), t).slice(0, 300)
        .map((h) => ({ ...h, altHit: altHits(h) }));
  results.innerHTML = hits.map(card).join('');
  setCount(hits.length);
  setSearching(true, hits.length ? '' : t);
  window.__seApplyI18n?.(hits.length ? results : noResults);
  syncQueryUrl(t);
}

let debounce;
q.addEventListener('input', () => {
  clearTimeout(debounce);
  if (!indexReady && q.value.trim()) showLoading();
  debounce = setTimeout(() => search(q.value.trim()), 120);
});
// Start the download when the box is focused, so it is usually done by the first keystroke.
q.addEventListener('focus', () => getIndex().catch(() => {}), { once: true });
form.addEventListener('submit', (e) => {
  e.preventDefault();
  search(q.value.trim());
});

const initial = new URLSearchParams(location.search).get('q');
if (initial) {
  q.value = initial;
  const headerQ = document.querySelector('header input[name="q"]');
  if (headerQ) headerQ.value = initial;
  if (initial.trim()) search(initial.trim());
}
