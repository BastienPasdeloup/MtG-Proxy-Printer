"use strict";

/* ============================================================
 * MtG Proxy Printer
 * - Load a decklist from Archidekt, MTGTop8 or CubeCobra, or pasted text
 *   (Moxfield decks are pasted from its export)
 * - Fetch card images from Scryfall in a chosen language
 * - Fallback: English image + official translated text overlay
 * - Generate an A4 or US Letter PDF, 9 cards per page, 62 x 87 or 63 x 88 mm each
 * ============================================================ */

const SCRYFALL = "https://api.scryfall.com";

// Proxies tried in order (Archidekt / MTGTop8 / CubeCobra deck exports do
// not send CORS headers).
// - r.jina.ai wraps the response in a markdown preamble ("Markdown Content:")
//   that gets stripped by `post`.
// Moxfield is not fetched at all: its API answers requests from hosting
// networks (every proxy) with "need a Moxfield API key", and has no CORS.
const PROXIES = [
  { wrap: (u) => u },
  { wrap: (u) => `https://corsproxy.io/?url=${encodeURIComponent(u)}` },
  { wrap: (u) => `https://r.jina.ai/${u}`, post: stripJinaPreamble },
  { wrap: (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}` },
  { wrap: (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}` },
];

function stripJinaPreamble(text) {
  const marker = "Markdown Content:";
  const i = text.indexOf(marker);
  return i === -1 ? text : text.slice(i + marker.length).trimStart();
}

// Layouts whose faces have separate images (both faces get printed as proxies).
const TWO_IMAGE_LAYOUTS = new Set([
  "transform", "modal_dfc", "double_faced_token", "reversible_card", "meld",
]);

// State: list of {name, qty, section, status, faces: [dataURL], printedName}
let cards = [];
let emptyDeck = false; // "start empty and add cards one by one" mode
let deckTitle = "";

const $ = (id) => document.getElementById(id);

// Native name of the currently selected CARD language ("Français"…), as
// written in the dropdown — used in the status line while searching prints.
const cardLangName = () => $("language").selectedOptions[0]?.textContent || $("language").value;

/* ------------------------------------------------------------
 * Small utilities
 * ---------------------------------------------------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fetch with retry + exponential backoff. Scryfall throttling can surface
// either as HTTP 429 or as a CORS/network failure (Cloudflare error responses
// carry no CORS headers, so fetch throws), and the block can last several
// seconds — back off up to ~16 s before giving up.
async function fetchRetry(url, opts = undefined, tries = 6) {
  let lastError = null;
  for (let i = 0; i < tries; i++) {
    try {
      const resp = await fetch(url, opts);
      if (resp.status === 429 || resp.status >= 500) {
        lastError = new Error(`HTTP ${resp.status}`);
      } else {
        return resp; // includes 404 etc. — the caller decides
      }
    } catch (e) {
      lastError = e;
    }
    await sleep(Math.min(30000, 1000 * 2 ** i));
  }
  throw lastError || new Error("Request failed");
}

function setStatus(text, frac = null, isError = false) {
  $("status").classList.remove("hidden");
  const st = $("status-text");
  st.textContent = text;
  st.classList.toggle("error", isError);
  if (frac !== null) {
    $("progress-bar").style.width = `${Math.round(frac * 100)}%`;
  }
}

function hideStatus() {
  $("status").classList.add("hidden");
  $("progress-bar").style.width = "0%";
}

async function fetchWithProxies(url, { json = false } = {}) {
  let lastError = null;
  for (const { wrap, post } of PROXIES) {
    try {
      const resp = await fetch(wrap(url), { signal: AbortSignal.timeout(45000) });
      if (!resp.ok) { lastError = new Error(`HTTP ${resp.status}`); continue; }
      let text = await resp.text();
      if (post) text = post(text);
      if (!json) return text;
      // Be tolerant of proxies that add wrappers around the JSON body
      const start = text.indexOf("{");
      if (start === -1) { lastError = new Error("No JSON in response"); continue; }
      return JSON.parse(text.slice(start, text.lastIndexOf("}") + 1));
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("All fetch attempts failed");
}

/* ------------------------------------------------------------
 * Decklist loading (Archidekt / MTGTop8 / CubeCobra / pasted text)
 * Returns { title, entries: [{name, qty, section, print}] }
 * ---------------------------------------------------------- */

function parseDeckText(text) {
  const entries = [];
  let section = "mainboard";
  let sawMain = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (sawMain) section = "sideboard";
      continue;
    }
    if (/^(sideboard|side\b|sb:?)\b/i.test(line)) { section = "sideboard"; continue; }
    if (/^(maybeboard|considering)\b:?$/i.test(line)) { section = "maybeboard"; continue; }
    if (/^(deck|mainboard|maindeck|main\b)\b:?$/i.test(line)) { section = "mainboard"; continue; }
    if (/^(commander|companion)\b:?$/i.test(line)) { section = "mainboard"; continue; }
    if (/^\/\//.test(line)) continue; // comments
    const m = line.match(/^(?:SB:\s*)?(\d+)x?\s+(.+)$/i);
    if (m) {
      const explicitSB = /^SB:/i.test(line);
      // Moxfield / Arena exports end lines with the printing, "(2X2) 117",
      // then foil / etched markers ("*F*", "*E*"): keep the printing as the
      // preferred version, like a deck page's
      const rest = m[2].replace(/(\s+\*[A-Z]+\*)+\s*$/i, "");
      const pm = rest.match(/^(.*?)\s*[([]([A-Z0-9]{2,6})[)\]]\s*(\S*)\s*$/i);
      // Moxfield writes double-faced and split cards "Front / Back"
      const name = (pm ? pm[1] : rest).trim().replace(/\s\/\s/g, " // ");
      const print = pm?.[3] ? { set: pm[2].toLowerCase(), cn: pm[3] } : null;
      entries.push({ name, qty: parseInt(m[1], 10), section: explicitSB ? "sideboard" : section, print });
      if (section === "mainboard" && !explicitSB) sawMain = true;
    }
  }
  // An export with printings (Moxfield, Arena) is a whole deck page: group it
  // by card type like one; a hand-typed list keeps its own order
  return { title: t("deck.pasted"), entries, sortByType: entries.some((e) => e.print) };
}

// Preconstructed decks come from MTGJSON (CORS-enabled): DeckList.json lists
// them, and each deck file gives every card with its set and collector
// number. Digital-only products (MTGO, Arena, Shandalar) are left out.
const MTGJSON = "https://mtgjson.com/api/v5";
const DIGITAL_DECK_TYPES = /MTGO|Arena|Shandalar/i;

let preconListPromise = null;
function preconDecks() {
  preconListPromise ||= fetchRetry(`${MTGJSON}/DeckList.json`)
    .then((resp) => {
      if (!resp.ok) throw new Error(`MTGJSON HTTP ${resp.status}`);
      return resp.json();
    })
    .then((json) => json.data.filter((d) => !DIGITAL_DECK_TYPES.test(d.type))
      .sort((a, b) => b.releaseDate.localeCompare(a.releaseDate)));
  preconListPromise.catch(() => { preconListPromise = null; }); // retry next time
  return preconListPromise;
}

// Scryfall's set list: set names for the precon search and the preferred
// sets picker
let setListPromise = null;
function scryfallSets() {
  setListPromise ||= fetchRetry(`${SCRYFALL}/sets`)
    .then((resp) => {
      if (!resp.ok) throw new Error(`Scryfall HTTP ${resp.status}`);
      return resp.json();
    })
    .then((json) => json.data);
  setListPromise.catch(() => { setListPromise = null; });
  return setListPromise;
}

// The deck's cards keep their exact printing. MTGJSON lists the tokens of
// recent decks only: those come with their own printing; the others are
// found like any deck's tokens, looked up first in the deck's token set
// ("T" + its code on Scryfall) through `sets`.
async function loadPrecon(fileName) {
  const resp = await fetchRetry(`${MTGJSON}/decks/${encodeURIComponent(fileName)}.json`);
  if (!resp.ok) throw new Error(`MTGJSON HTTP ${resp.status}`);
  const deck = (await resp.json()).data;
  const entries = [];
  const addBoard = (list, section) => {
    for (const c of list || []) {
      entries.push({ name: c.name, qty: c.count || 1, section,
        print: { set: c.setCode.toLowerCase(), cn: String(c.number) } });
    }
  };
  addBoard(deck.commander, "commander");
  addBoard(deck.mainBoard, "mainboard");
  addBoard(deck.sideBoard, "sideboard");

  const tokenIds = [...new Set((deck.tokens || [])
    .map((tk) => tk.identifiers?.scryfallId).filter(Boolean))];
  if (tokenIds.length) {
    const tr = await fetchRetry(`${SCRYFALL}/cards/collection`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: tokenIds.map((id) => ({ id })) }),
    });
    if (tr.ok) {
      for (const card of (await tr.json()).data || []) {
        entries.push({ name: card.name, qty: 1, section: "tokens", card, manual: true, deckToken: true,
          print: { set: card.set, cn: card.collector_number } });
      }
    }
  }
  const code = deck.code.toLowerCase();
  return { title: deck.name, entries, sortByType: true, sets: [code, `t${code}`] };
}

// Archidekt exposes the whole deck as JSON (no CORS headers for us, so it
// goes through the proxies). Boards are expressed as card
// "categories": the deck lists them with an `includedInDeck` flag, the
// premier one is the commander category, and the built-in "Sideboard" /
// "Maybeboard" names map to our sideboard / considering boards. Categories
// are also used as plain tags (a user category with includedInDeck: false
// such as "owned" sits on regular deck cards), so only the built-in
// Maybeboard actually pulls a card out of the deck.
async function loadArchidekt(url) {
  const m = url.match(/archidekt\.com\/(?:decks|api\/decks)\/(\d+)/i);
  if (!m) throw new Error(t("err.archidektid"));
  const data = await fetchWithProxies(`https://archidekt.com/api/decks/${m[1]}/`, { json: true });

  const premier = new Set((data.categories || [])
    .filter((c) => c.isPremier).map((c) => c.name));
  const sectionOf = (names) => {
    if (names.some((n) => premier.has(n))) return "commander";
    if (names.some((n) => /^maybeboard$/i.test(n))) return "maybeboard";
    if (names.some((n) => /^sideboard$/i.test(n))) return "sideboard";
    return "mainboard";
  };

  const entries = [];
  for (const item of data.cards || []) {
    const card = item.card || {};
    const name = card.oracleCard?.name;
    if (!name) continue;
    // Remember the exact printing chosen on the Archidekt page
    const set = card.edition?.editioncode;
    const print = set
      ? { set: String(set).toLowerCase(), cn: String(card.collectorNumber ?? "") }
      : null;
    entries.push({
      name, qty: item.quantity || 1, section: sectionOf(item.categories || []), print,
    });
  }
  if (entries.length === 0) throw new Error(t("err.archidektempty"));
  return { title: data.name || t("deck.archidekt"), entries, sortByType: true };
}

// CubeCobra hosts both cubes and the decks drafted out of them, so a
// CubeCobra address is one or the other:
// - a cube (/cube/overview/…, /cube/list/… and friends) comes from the
//   site's public JSON API, the one CubeCobra endpoint that sends CORS
//   headers, so it is read directly; its cards carry the printing picked in
//   the cube and the cube's own maybeboard maps to our "Considering" board,
// - a deck (/cube/deck/…) belongs to a draft holding one seat per drafter.
//   The deck page shows the first seat (the drafter); `?seat=N` picks
//   another. Of the deck's export formats only XMage carries everything we
//   need in a few lines — deck name, quantities, printings, sideboard — and
//   like Archidekt it has to go through the proxies.
const CUBECOBRA_DECK = /cubecobra\.com\/cube\/deck\/(?:download\/[a-z]+\/)?([A-Za-z0-9_-]+)(?:\/(\d+))?/i;
const CUBECOBRA_CUBE = /cubecobra\.com\/cube\/(?:api\/cubeJSON|[a-z]+)\/([^/?#]+)/i;

async function loadCubeCobra(url) {
  const deck = url.match(CUBECOBRA_DECK);
  if (deck) {
    const seat = deck[2] || url.match(/[?&]seat=(\d+)/)?.[1] || "0";
    return loadCubeCobraDeck(deck[1], seat);
  }
  const cube = url.match(CUBECOBRA_CUBE);
  if (cube) return loadCubeCobraCube(cube[1]);
  throw new Error(t("err.cubecobraid"));
}

async function loadCubeCobraCube(id) {
  const api = `https://cubecobra.com/cube/api/cubeJSON/${encodeURIComponent(id)}`;
  const data = await fetchWithProxies(api, { json: true });

  const entries = [];
  const addBoard = (board, section) => {
    // One entry per copy: a cube can hold the same card twice, and duplicates
    // are merged into a quantity later on.
    for (const item of board || []) {
      const details = item.details || {};
      if (!details.name) continue;
      const print = details.set
        ? { set: String(details.set).toLowerCase(), cn: String(details.collector_number ?? "") }
        : null;
      entries.push({ name: details.name, qty: 1, section, print });
    }
  };
  addBoard(data.cards?.mainboard, "mainboard");
  addBoard(data.cards?.maybeboard, "maybeboard");
  if (entries.length === 0) throw new Error(t("err.cubecobraempty"));
  return { title: data.name || t("deck.cubecobracube"), entries, sortByType: true };
}

// XMage export: "NAME:<deck name>", then "1 [SET:123] Card Name" per line,
// with "SB: " in front of the sideboard ones.
async function loadCubeCobraDeck(id, seat) {
  const url = `https://cubecobra.com/cube/deck/download/xmage/${encodeURIComponent(id)}/${seat}`;
  const text = await fetchWithProxies(url);

  let title = "";
  const entries = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const named = line.match(/^NAME:\s*(.+)$/i);
    if (named) { title = named[1].trim(); continue; }
    const m = line.match(/^(SB:\s*)?(\d+)\s+\[([^\]:]*):([^\]]*)\]\s+(.+)$/);
    if (!m) continue;
    entries.push({
      name: m[5].trim(),
      qty: parseInt(m[2], 10),
      section: m[1] ? "sideboard" : "mainboard",
      // Remember the exact printing the drafter picked from the cube
      print: m[3] ? { set: m[3].toLowerCase(), cn: m[4].trim() } : null,
    });
  }
  if (entries.length === 0) throw new Error(t("err.cubecobraempty"));
  return { title: title || t("deck.cubecobra"), entries, sortByType: true };
}

// The event page's document title is "Archetype - Player @ mtgtop8.com";
// the archetype (the entry selected in the left listing) is what we want.
async function fetchMtgTop8Title(eventUrl) {
  try {
    const md = await fetch(`https://r.jina.ai/${eventUrl}`, { signal: AbortSignal.timeout(45000) })
      .then((r) => (r.ok ? r.text() : ""));
    const line = md.match(/^Title:\s*(.+)$/m)?.[1] || "";
    const name = line.replace(/\s*@\s*mtgtop8\.com\s*$/i, "").trim();
    if (!name) return null;
    // Drop the trailing " - Player" segment, keep the archetype
    const parts = name.split(" - ");
    return parts.length > 1 ? parts.slice(0, -1).join(" - ") : name;
  } catch {
    return null;
  }
}

async function loadMtgTop8(url) {
  const m = url.match(/[?&]d=(\d+)/);
  if (!m) throw new Error(t("err.mtgtop8id"));
  const [text, title] = await Promise.all([
    fetchWithProxies(`https://mtgtop8.com/mtgo?d=${m[1]}`),
    fetchMtgTop8Title(url),
  ]);
  const parsed = parseDeckText(text);
  if (parsed.entries.length === 0) throw new Error(t("err.mtgtop8empty"));
  parsed.title = title || t("deck.mtgtop8");
  parsed.sortByType = true;
  return parsed;
}

// Identity of what is currently typed in: the deck behind it is fetched once
// and shared between the board-filter preview and "Load Cards".
const deckSourceKey = () => {
  const { url, pasted, precon } = deckInputs();
  return `${deckSource}\u0000${url}\u0000${pasted}\u0000${precon}`;
};

let deckCache = null; // { key, promise }

// Returns the deck behind the active source tab, or null when its input is
// empty. Repeated calls for the
// same inputs share a single fetch; a failed one is not remembered.
function loadDecklist() {
  const key = deckSourceKey();
  if (!deckCache || deckCache.key !== key) {
    deckCache = { key, promise: fetchDecklist() };
    deckCache.promise.catch(() => {
      if (deckCache?.key === key) deckCache = null;
    });
  }
  return deckCache.promise;
}

async function fetchDecklist() {
  const { url, pasted, precon } = deckInputs();
  if (deckSource === "precon") {
    if (!precon) throw new Error(t("err.precon"));
    return loadPrecon(precon);
  }
  if (url) {
    if (/archidekt\.com/i.test(url)) return loadArchidekt(url);
    if (/mtgtop8\.com/i.test(url)) return loadMtgTop8(url);
    if (/cubecobra\.com/i.test(url)) return loadCubeCobra(url);
    throw new Error(t("err.url"));
  }
  if (pasted) {
    const parsed = parseDeckText(pasted);
    if (parsed.entries.length === 0) throw new Error(t("err.parse"));
    return parsed;
  }
  return null;
}

/* ------------------------------------------------------------
 * Scryfall lookups
 * ---------------------------------------------------------- */

// Resolve unique names to canonical (English) cards, 75 per request.
async function resolveCards(names) {
  const found = new Map(); // lowercased requested name -> card object
  const notFound = [];
  for (let i = 0; i < names.length; i += 75) {
    const chunk = names.slice(i, i + 75);
    const resp = await fetchRetry(`${SCRYFALL}/cards/collection`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: chunk.map((name) => ({ name })) }),
    });
    if (!resp.ok) throw new Error(`Scryfall error (HTTP ${resp.status})`);
    const data = await resp.json();
    for (const card of data.data || []) {
      // Match returned card back to the requested name (front-face names count too)
      const keys = [card.name, ...(card.card_faces || []).map((f) => f.name)];
      for (const req of chunk) {
        const reqLower = req.toLowerCase();
        if (keys.some((k) => k.toLowerCase() === reqLower || card.name.toLowerCase() === reqLower)) {
          if (!found.has(reqLower)) found.set(reqLower, card);
        }
      }
    }
    await sleep(100);
  }
  // The bulk endpoint can't resolve some names (notably "Front // Back"
  // double-faced cards); retry those one at a time via the named endpoint.
  for (const name of names) {
    if (found.has(name.toLowerCase())) continue;
    const front = name.split("//")[0].trim();
    try {
      const resp = await fetchRetry(`${SCRYFALL}/cards/named?fuzzy=${encodeURIComponent(front)}`);
      if (resp.ok) {
        found.set(name.toLowerCase(), await resp.json());
      } else {
        notFound.push(name);
      }
    } catch {
      notFound.push(name);
    }
    await sleep(100);
  }
  return { found, notFound };
}

const hasGoodImage = (c) =>
  (c.image_status === "highres_scan" || c.image_status === "lowres") &&
  (c.image_uris || (c.card_faces && c.card_faces[0].image_uris));
const hasPrintedText = (c) =>
  c.printed_text || (c.card_faces || []).some((f) => f.printed_text);

// Among usable prints, prefer plain classic-frame versions over promos,
// showcase / borderless treatments and Universes Beyond crossovers.
// Ties keep the released-desc order from the search.
const printScore = (c) => {
  let s = 0;
  if (c.promo || c.promo_types) s += 2;
  if (c.full_art) s += 2;
  if (c.border_color !== "black") s += 2;
  if ((c.frame_effects || []).length) s += 1;
  if (c.frame !== "2015" && c.frame !== "2003") s += 1;
  if (c.security_stamp === "triangle") s += 1; // Universes Beyond
  if (["funny", "memorabilia", "masterpiece", "promo"].includes(c.set_type)) s += 2;
  if (c.image_status !== "highres_scan") s += 0.5;
  return s;
};

// Identity of a specific printing (language + set + collector number), used
// to tell whether two grid entries of the same card use the same version.
const printKey = (p) => `${p.lang}|${p.set}|${p.collector_number}`;

// Find printings of many cards in the requested language with as few API
// calls as possible: Scryfall's search accepts (oracleid:A or oracleid:B …),
// so ~18 cards fit in one request instead of one request per card (which
// used to trip Scryfall's rate limiting on big decks).
// Returns Map<oracle_id, { prints, fields }>:
// - prints: usable prints (good image), best-looking first
// - fields: per-face official translations merged across ALL prints of that
//   language — old prints often carry printed_name but no printed_text.
async function findLocalizedBatch(oracleIds, lang) {
  const printsById = new Map();
  const CHUNK = 18;
  for (let i = 0; i < oracleIds.length; i += CHUNK) {
    const ids = oracleIds.slice(i, i + CHUNK);
    const q = `(${ids.map((id) => `oracleid:${id}`).join(" or ")}) lang:${lang} game:paper`;
    let url = `${SCRYFALL}/cards/search?q=${encodeURIComponent(q)}` +
      `&unique=prints&order=released&include_multilingual=true`;
    while (url) {
      const resp = await fetchRetry(url);
      if (resp.status === 404) break; // none of this chunk exists in that language
      if (!resp.ok) throw new Error(`Scryfall error (HTTP ${resp.status})`);
      const data = await resp.json();
      for (const c of data.data || []) {
        if (c.lang !== lang) continue;
        if (!printsById.has(c.oracle_id)) printsById.set(c.oracle_id, []);
        printsById.get(c.oracle_id).push(c);
      }
      url = data.has_more ? data.next_page : null;
      await sleep(120);
    }
  }

  const result = new Map();
  for (const [oracleId, prints] of printsById) {
    const usable = prints.filter(hasGoodImage).sort((a, b) => printScore(a) - printScore(b));
    const fields = [];
    for (const p of prints) { // newest first: prefer current wording
      const pFaces = p.card_faces?.length ? p.card_faces : [p];
      pFaces.forEach((f, i) => {
        fields[i] = fields[i] || {};
        const s = sanitizePrintedFields({
          name: f.printed_name || (i === 0 ? p.printed_name : null),
          type: f.printed_type_line || (i === 0 ? p.printed_type_line : null),
          text: f.printed_text || (i === 0 ? p.printed_text : null),
          artist: f.artist || p.artist,
        });
        fields[i].name = fields[i].name || s.name;
        fields[i].type = fields[i].type || s.type;
        fields[i].text = fields[i].text || s.text;
      });
    }
    result.set(oracleId, { prints: usable, fields });
  }
  return result;
}

// Scryfall's printed_* fields are sometimes mis-segmented OCR (notably on
// split-card faces): the artist credit leaks into the rules text, and the
// "type line" contains the first rules sentence. Repair what we can.
function sanitizePrintedFields({ name, type, text, artist }) {
  const artists = (artist || "").split(/\s*&\s*/).map((a) => a.trim()).filter(Boolean);
  if (text && artists.length) {
    text = text.split("\n")
      .filter((line) => !artists.includes(line.trim()))
      .join("\n").trim() || null;
  }
  // A real type line never ends with sentence punctuation — this is a rules
  // sentence that slipped into the wrong field: move it back to the text.
  if (type && /[.!?…]\s*$/.test(type)) {
    text = text ? `${type.trim()}\n${text}` : type.trim();
    type = null;
  }
  return { name, type, text };
}

/* ------------------------------------------------------------
 * Translation fallback chain (for cards with no localized scan):
 * Scryfall printed fields -> magicthegathering.io (Gatherer data)
 * -> Google Translate (machine translation, flagged "MT")
 * ---------------------------------------------------------- */

const MTGIO_LANG = {
  fr: "French", de: "German", it: "Italian", es: "Spanish",
  pt: "Portuguese (Brazil)", ja: "Japanese", ko: "Korean", ru: "Russian",
  zhs: "Chinese Simplified", zht: "Chinese Traditional",
};
/* Machine-translation providers (all free and CORS-enabled). The one chosen
 * in the "Translator" dropdown is tried first; the others act as fallback. */

const GOOGLE_LANG = {
  fr: "fr", de: "de", it: "it", es: "es", pt: "pt", ja: "ja", ko: "ko",
  ru: "ru", zhs: "zh-CN", zht: "zh-TW",
};
const BING_LANG = {
  fr: "fr", de: "de", it: "it", es: "es", pt: "pt", ja: "ja", ko: "ko",
  ru: "ru", zhs: "zh-Hans", zht: "zh-Hant",
};
const MYMEMORY_LANG = {
  fr: "fr", de: "de", it: "it", es: "es", pt: "pt-BR", ja: "ja", ko: "ko",
  ru: "ru", zhs: "zh-CN", zht: "zh-TW",
};

async function googleTranslateImpl(text, lang) {
  const url = "https://translate.googleapis.com/translate_a/single" +
    `?client=gtx&sl=en&tl=${GOOGLE_LANG[lang]}&dt=t&q=${encodeURIComponent(text)}`;
  const resp = await fetchRetry(url, undefined, 3);
  if (!resp.ok) throw new Error(`Google Translate error (HTTP ${resp.status})`);
  const data = await resp.json();
  return (data[0] || []).map((seg) => seg[0]).join("");
}

// Microsoft Translator, via the token endpoint used by the Edge browser
let bingToken = null;
let bingTokenTime = 0;
async function bingTranslateImpl(text, lang) {
  if (!bingToken || Date.now() - bingTokenTime > 8 * 60 * 1000) {
    const auth = await fetchRetry("https://edge.microsoft.com/translate/auth", undefined, 2);
    if (!auth.ok) throw new Error("Microsoft Translator auth failed");
    bingToken = await auth.text();
    bingTokenTime = Date.now();
  }
  const url = "https://api-edge.cognitive.microsofttranslator.com/translate" +
    `?api-version=3.0&from=en&to=${BING_LANG[lang]}`;
  const resp = await fetchRetry(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${bingToken}` },
    body: JSON.stringify([{ Text: text }]),
  }, 2);
  if (!resp.ok) throw new Error(`Microsoft Translator error (HTTP ${resp.status})`);
  const data = await resp.json();
  const out = data?.[0]?.translations?.[0]?.text;
  if (!out) throw new Error("Microsoft Translator: empty result");
  return out;
}

function decodeHtmlEntities(s) {
  const el = document.createElement("textarea");
  el.innerHTML = s;
  return el.value;
}

async function myMemoryTranslateImpl(text, lang) {
  // MyMemory rejects long queries: translate in <=450-char line groups
  const chunks = [];
  let current = "";
  for (const line of text.split("\n")) {
    if (current && (current.length + line.length + 1) > 450) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);

  const out = [];
  for (const chunk of chunks) {
    const url = "https://api.mymemory.translated.net/get" +
      `?q=${encodeURIComponent(chunk)}&langpair=en|${MYMEMORY_LANG[lang]}`;
    const resp = await fetchRetry(url, undefined, 2);
    if (!resp.ok) throw new Error(`MyMemory error (HTTP ${resp.status})`);
    const data = await resp.json();
    const t = data.responseData?.translatedText;
    if (!t || data.responseStatus !== 200) throw new Error("MyMemory: no translation");
    out.push(decodeHtmlEntities(t));
    await sleep(150);
  }
  return out.join("\n");
}

// LLM-based translator (Pollinations, free and CORS-open): unlike generic
// MT engines it can be contextualized, so the prompt teaches it the official
// MtG vocabulary of the target language.
const LANG_NAME = {
  fr: "French", de: "German", it: "Italian", es: "Spanish",
  pt: "Brazilian Portuguese", ja: "Japanese", ko: "Korean", ru: "Russian",
  zhs: "Simplified Chinese", zht: "Traditional Chinese",
};

const MTG_GLOSSARY = {
  fr: "Official French MTG vocabulary (use these exact terms): " +
    'land = terrain (NEVER "terre"), play a land = jouer un terrain, ' +
    "this land = ce terrain, basic land = terrain de base, " +
    'tap = engager ("{T} :"), untap = dégager, tapped = engagé, ' +
    "target = ciblé(e) (after the noun: 'la créature ciblée'), " +
    "any target = n'importe quelle cible, " +
    "deals N damage = inflige N blessures (damage = blessures, NEVER " +
    '"dégâts"), prevent damage = prévenir les blessures, ' +
    "battlefield = champ de bataille, graveyard = cimetière, " +
    "library = bibliothèque, hand = main, exile = exiler, " +
    "cast = lancer, spell = sort, ability = capacité, " +
    "counter target spell = contrecarrez le sort ciblé, " +
    "+1/+1 counter = marqueur +1/+1, age counter = marqueur « âge », " +
    "draw a card = piochez une carte, discard = se défausser de, " +
    "sacrifice = sacrifier, destroy = détruire, return = renvoyer, " +
    "search your library = cherchez dans votre bibliothèque, " +
    "shuffle = mélanger, reveal = révéler, upkeep = entretien, " +
    "cumulative upkeep = entretien cumulatif, end step = étape de fin, " +
    "at the beginning of = au début de, combat = combat, " +
    "attacking creature = créature attaquante, block = bloquer, " +
    "controller = contrôleur, owner = propriétaire, " +
    "opponent = adversaire, player = joueur, " +
    "gain N life = gagnez N points de vie, lose N life = perdez N " +
    "points de vie, pay N life = payez N points de vie, " +
    "token = jeton, copy = copie, permanent = permanent, " +
    "enters = arrive sur le champ de bataille, leaves = quitte, " +
    "dies = meurt, until end of turn = jusqu'à la fin du tour, " +
    "at end of turn = à la fin du tour, add {C} = ajoutez {C}, " +
    "flying = vol, first strike = initiative, deathtouch = contact " +
    "mortel, trample = piétinement, haste = célérité, " +
    "vigilance = vigilance, lifelink = lien de vie, reach = portée, " +
    "menace = menace, defender = défenseur, flash = flash, " +
    "hexproof = défense talismanique, scry = regard, mill = meuler. " +
    'Creature types: goblin = gobelin (NEVER "gobelins" for the type), ' +
    "elf = elfe, dwarf = nain, wizard = sorcier, rogue = gredin, " +
    "wurm = guivre, drake = drakôn.",
  de: "Official German MTG vocabulary (use these exact terms): " +
    "land = Land, tap = tappen, untap = enttappen, tapped = getappt, " +
    "target creature = Kreatur deiner Wahl, battlefield = Schlachtfeld, " +
    "enters = kommt aufs Schlachtfeld, graveyard = Friedhof, " +
    "library = Bibliothek, hand = Hand, exile = ins Exil schicken, " +
    "cast = wirken, spell = Zauberspruch, ability = Fähigkeit, " +
    "counter target spell = neutralisiere den Zauberspruch deiner Wahl, " +
    "deals N damage = fügt N Schadenspunkte zu (damage = Schadenspunkte), " +
    "draw a card = ziehe eine Karte, discard = abwerfen, " +
    "sacrifice = opfern, destroy = zerstören, token = Spielstein, " +
    "creature = Kreatur, sorcery = Hexerei, instant = Spontanzauber, " +
    "enchantment = Verzauberung, artifact = Artefakt, " +
    "upkeep = Versorgungssegment, end step = Endsegment, " +
    "gain N life = erhältst N Lebenspunkte dazu, opponent = Gegner, " +
    "+1/+1 counter = +1/+1-Marke, controller = Beherrscher.",
  es: "Official Spanish MTG vocabulary (use these exact terms): " +
    "land = tierra, tap = girar, untap = enderezar, tapped = girada, " +
    "target creature = la criatura objetivo, " +
    "battlefield = campo de batalla, graveyard = cementerio, " +
    "library = biblioteca, hand = mano, exile = exiliar, " +
    "cast = lanzar, spell = hechizo, ability = habilidad, " +
    "counter target spell = contrarresta el hechizo objetivo, " +
    "deals N damage = hace N puntos de daño, " +
    "draw a card = roba una carta, discard = descartar, " +
    "sacrifice = sacrificar, destroy = destruir, token = ficha, " +
    "creature = criatura, sorcery = conjuro, instant = instantáneo, " +
    "enchantment = encantamiento, artifact = artefacto, " +
    "upkeep = mantenimiento, end step = paso final, " +
    "gain N life = ganas N vidas, opponent = oponente, " +
    "+1/+1 counter = contador +1/+1, controller = controlador.",
  it: "Official Italian MTG vocabulary (use these exact terms): " +
    "land = terra, tap = TAPpare, untap = STAPpare, tapped = TAPpata, " +
    "target creature = la creatura bersaglio, " +
    "battlefield = campo di battaglia, graveyard = cimitero, " +
    "library = grimorio, hand = mano, exile = esiliare, " +
    "cast = lanciare, spell = magia, ability = abilità, " +
    "counter target spell = neutralizza una magia bersaglio, " +
    "deals N damage = infligge N danni, draw a card = pesca una carta, " +
    "discard = scartare, sacrifice = sacrificare, destroy = distruggere, " +
    "token = pedina, creature = creatura, sorcery = stregoneria, " +
    "instant = istantaneo, enchantment = incantesimo, " +
    "artifact = artefatto, upkeep = mantenimento, " +
    "end step = sottofase finale, gain N life = guadagni N punti vita, " +
    "opponent = avversario, +1/+1 counter = segnalino +1/+1, " +
    "controller = controllore.",
  pt: "Official Portuguese MTG vocabulary (use these exact terms): " +
    "land = terreno, tap = virar, untap = desvirar, tapped = virado, " +
    "target creature = a criatura alvo, battlefield = campo de batalha, " +
    "graveyard = cemitério, library = grimório, hand = mão, " +
    "exile = exilar, cast = conjurar, spell = mágica, " +
    "ability = habilidade, counter target spell = anule a mágica alvo, " +
    "deals N damage = causa N pontos de dano, " +
    "draw a card = compre um card, card = card, discard = descartar, " +
    "sacrifice = sacrificar, destroy = destruir, token = ficha, " +
    "creature = criatura, sorcery = feitiço, " +
    "instant = mágica instantânea, enchantment = encantamento, " +
    "artifact = artefato, upkeep = manutenção, end step = etapa final, " +
    "gain N life = ganhe N pontos de vida, opponent = oponente, " +
    "+1/+1 counter = marcador +1/+1, controller = controlador.",
  ja: "Official Japanese MTG vocabulary (use these exact terms): " +
    "land = 土地, tap = タップ, untap = アンタップ, target = 対象, " +
    "battlefield = 戦場, graveyard = 墓地, library = ライブラリー, " +
    "hand = 手札, exile = 追放, cast = 唱える, spell = 呪文, " +
    "ability = 能力, counter target spell = 対象の呪文を打ち消す, " +
    "deals N damage = N点のダメージを与える, draw a card = カードを1枚引く, " +
    "discard = 捨てる, sacrifice = 生け贄に捧げる, destroy = 破壊する, " +
    "token = トークン, creature = クリーチャー, sorcery = ソーサリー, " +
    "instant = インスタント, enchantment = エンチャント, " +
    "artifact = アーティファクト, upkeep = アップキープ, " +
    "end step = 終了ステップ, gain N life = N点のライフを得る, " +
    "opponent = 対戦相手, +1/+1 counter = +1/+1カウンター.",
};

async function aiTranslateImpl(text, lang, opts = {}) {
  const system = opts.isName
    ? "You are an expert Magic: The Gathering translator. The user gives you " +
      `the NAME (title) of a single MTG card. Translate ONLY that name into ` +
      `${LANG_NAME[lang]}, matching the official localized ${LANG_NAME[lang]} ` +
      "card name. It is a short title, NOT rules text: never output an ability, " +
      "reminder text, mana cost or explanation — only the translated name, on " +
      "one line, with nothing added."
    : "You are an expert Magic: The Gathering card translator. Translate the " +
      `English MTG card text given by the user into ${LANG_NAME[lang]}, using ` +
      "EXACTLY the official game terminology printed on localized " +
      `${LANG_NAME[lang]} MTG cards. ${MTG_GLOSSARY[lang] || ""} ` +
      "Preserve line breaks and symbols in braces like {T}, {2}, {W/U} exactly. " +
      'ALL-CAPS tokens like "CARDNAME" or "DUNGEONNAME0" are placeholders for ' +
      "names: keep them EXACTLY as-is in your output, never drop or replace them. " +
      "Output ONLY the translation, nothing else.";
  const resp = await fetchRetry("https://text.pollinations.ai/openai", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "openai",
      messages: [
        { role: "system", content: system },
        { role: "user", content: text },
      ],
    }),
  }, 2);
  if (!resp.ok) throw new Error(`AI translator error (HTTP ${resp.status})`);
  const data = await resp.json();
  let out = data?.choices?.[0]?.message?.content?.trim();
  if (!out) throw new Error("AI translator: empty result");
  out = out.replace(/^["«\s]+|["»\s]+$/g, "");
  if (opts.isName) {
    // A name must stay a short single line — reject the model spilling into
    // rules text (a common failure on famous cards like Ancestral Recall).
    if (out.includes("\n") || out.length > text.length * 2 + 20) {
      throw new Error("AI translator: name looks like rules text");
    }
  } else if (out.length > text.length * 4 + 200) {
    throw new Error("AI translator: implausible output"); // guard against chatting
  }
  return out;
}

const MT_PROVIDERS = {
  ai: { label: "AI (MtG-aware)", fn: aiTranslateImpl },
  google: { label: "Google Translate", fn: googleTranslateImpl },
  bing: { label: "Microsoft Translator", fn: bingTranslateImpl },
  mymemory: { label: "MyMemory", fn: myMemoryTranslateImpl },
};

// Cached per face and language: the version picker's badge prediction and
// the actual translation both ask for it.
const mtgioCache = new Map();
function mtgioLookup(faceName, lang) {
  const key = `${lang}|${faceName}`;
  if (!mtgioCache.has(key)) mtgioCache.set(key, mtgioFetch(faceName, lang));
  return mtgioCache.get(key);
}

async function mtgioFetch(faceName, lang) {
  try {
    const url = "https://api.magicthegathering.io/v1/cards?name=" +
      encodeURIComponent(`"${faceName}"`);
    const resp = await fetchRetry(url, undefined, 2);
    if (!resp.ok) return null;
    const data = await resp.json();
    const target = MTGIO_LANG[lang];
    const best = {};
    for (const c of data.cards || []) {
      if (c.name.toLowerCase() !== faceName.toLowerCase()) continue;
      for (const f of c.foreignNames || []) {
        if (f.language !== target) continue;
        best.name = best.name || f.name;
        best.type = best.type || f.type;
        best.text = best.text || f.text;
      }
    }
    return best.name || best.type || best.text ? best : null;
  } catch {
    return null;
  }
}

// Official translations of common type lines — Google mistranslates game
// vocabulary badly ("Land" becomes the verb "to land"). Keyed by the part
// before the em-dash; subtypes are still machine-translated.
const TYPE_DICT = {
  fr: {
    "Land": "Terrain", "Creature": "Créature", "Artifact": "Artefact",
    "Enchantment": "Enchantement", "Instant": "Éphémère", "Sorcery": "Rituel",
    "Planeswalker": "Planeswalker", "Basic Land": "Terrain de base",
    "Legendary Creature": "Créature légendaire", "Legendary Land": "Terrain légendaire",
    "Legendary Artifact": "Artefact légendaire", "Legendary Enchantment": "Enchantement légendaire",
    "Legendary Planeswalker": "Planeswalker légendaire",
    "Artifact Creature": "Créature-artefact", "Enchantment Creature": "Créature-enchantement",
    "Artifact Land": "Terrain-artefact", "Snow Land": "Terrain neigeux",
    "Legendary Artifact Creature": "Créature-artefact légendaire",
    "World Enchantment": "Enchantement de monde",
    "Token Creature": "Créature-jeton", "Token Artifact": "Artefact-jeton",
    "Token Enchantment": "Enchantement-jeton",
    "Token Artifact Creature": "Créature-artefact-jeton",
    "Token Enchantment Creature": "Créature-enchantement-jeton",
    "Token Legendary Creature": "Créature-jeton légendaire",
    "Legendary Token Creature": "Créature-jeton légendaire",
    "Emblem": "Emblème",
  },
  de: {
    "Emblem": "Emblem",
    "Token Creature": "Spielstein-Kreatur", "Token Artifact": "Spielstein-Artefakt",
    "Token Artifact Creature": "Spielstein-Artefaktkreatur",
    "Token Legendary Creature": "Legendäre Spielstein-Kreatur",
    "Land": "Land", "Creature": "Kreatur", "Artifact": "Artefakt",
    "Enchantment": "Verzauberung", "Instant": "Spontanzauber", "Sorcery": "Hexerei",
    "Planeswalker": "Planeswalker", "Basic Land": "Standardland",
    "Legendary Creature": "Legendäre Kreatur", "Legendary Land": "Legendäres Land",
    "Legendary Artifact": "Legendäres Artefakt", "Artifact Creature": "Artefaktkreatur",
  },
  es: {
    "Emblem": "Emblema",
    "Token Creature": "Ficha de criatura", "Token Artifact": "Ficha de artefacto",
    "Token Artifact Creature": "Ficha de criatura artefacto",
    "Token Legendary Creature": "Ficha de criatura legendaria",
    "Land": "Tierra", "Creature": "Criatura", "Artifact": "Artefacto",
    "Enchantment": "Encantamiento", "Instant": "Instantáneo", "Sorcery": "Conjuro",
    "Planeswalker": "Planeswalker", "Basic Land": "Tierra básica",
    "Legendary Creature": "Criatura legendaria", "Legendary Land": "Tierra legendaria",
    "Artifact Creature": "Criatura artefacto",
  },
  it: {
    "Emblem": "Emblema",
    "Token Creature": "Pedina Creatura", "Token Artifact": "Pedina Artefatto",
    "Token Artifact Creature": "Pedina Creatura Artefatto",
    "Token Legendary Creature": "Pedina Creatura Leggendaria",
    "Land": "Terra", "Creature": "Creatura", "Artifact": "Artefatto",
    "Enchantment": "Incantesimo", "Instant": "Istantaneo", "Sorcery": "Stregoneria",
    "Planeswalker": "Planeswalker", "Basic Land": "Terra Base",
    "Legendary Creature": "Creatura Leggendaria", "Artifact Creature": "Creatura Artefatto",
  },
  pt: {
    "Emblem": "Emblema",
    "Token Creature": "Ficha de criatura", "Token Artifact": "Ficha de artefato",
    "Token Artifact Creature": "Ficha de criatura artefato",
    "Token Legendary Creature": "Ficha de criatura lendária",
    "Land": "Terreno", "Creature": "Criatura", "Artifact": "Artefato",
    "Enchantment": "Encantamento", "Instant": "Mágica Instantânea", "Sorcery": "Feitiço",
    "Planeswalker": "Planeswalker", "Basic Land": "Terreno Básico",
    "Legendary Creature": "Criatura Lendária", "Artifact Creature": "Criatura Artefato",
  },
  ja: {
    "Emblem": "紋章",
    "Token Creature": "トークン・クリーチャー", "Token Artifact": "トークン・アーティファクト",
    "Token Artifact Creature": "トークン・アーティファクト・クリーチャー",
    "Land": "土地", "Creature": "クリーチャー", "Artifact": "アーティファクト",
    "Enchantment": "エンチャント", "Instant": "インスタント", "Sorcery": "ソーサリー",
    "Planeswalker": "プレインズウォーカー", "Basic Land": "基本土地",
    "Legendary Creature": "伝説のクリーチャー",
  },
};
// French printed type lines separate subtypes with " : " instead of " — "
const TYPE_SEP = { fr: " : " };

// Official French creature/artifact subtypes (printed lowercase, joined
// with "et"): translated deterministically instead of machine-translated.
const SUBTYPE_DICT = {
  fr: {
    goblin: "gobelin", soldier: "soldat", zombie: "zombie", spirit: "esprit",
    elf: "elfe", dwarf: "nain", giant: "géant", ogre: "ogre", troll: "troll",
    orc: "orque", human: "humain", kor: "kor", merfolk: "ondin",
    vampire: "vampire", skeleton: "squelette", nightmare: "cauchemar",
    imp: "diablotin", devil: "diable", demon: "démon", angel: "ange",
    dragon: "dragon", drake: "drakôn", wurm: "guivre", hydra: "hydre",
    sphinx: "sphinx", griffin: "griffon", pegasus: "pégase", phoenix: "phénix",
    unicorn: "licorne", elemental: "élémental", golem: "golem", myr: "myr",
    thopter: "mécanoptère", construct: "construction", gnome: "gnome",
    gargoyle: "gargouille", illusion: "illusion", avatar: "avatar",
    sliver: "slivoïde", eldrazi: "eldrazi", faerie: "fée", satyr: "satyre",
    knight: "chevalier", warrior: "guerrier", wizard: "sorcier",
    sorcerer: "ensorceleur", cleric: "clerc", rogue: "gredin",
    monk: "moine", shaman: "shamane",
    ninja: "ninja", samurai: "samouraï", pirate: "pirate",
    beast: "bête", bird: "oiseau", cat: "chat", dog: "chien", wolf: "loup",
    bear: "ours", boar: "sanglier", elephant: "éléphant", horse: "cheval",
    goat: "chèvre", snake: "serpent", lizard: "lézard", frog: "grenouille",
    fish: "poisson", whale: "baleine", octopus: "pieuvre", crab: "crabe",
    kraken: "kraken", spider: "araignée", scorpion: "scorpion",
    insect: "insecte", bat: "chauve-souris", rat: "rat", mouse: "souris",
    squirrel: "écureuil", plant: "plante", saproling: "saprobionte",
    wall: "mur", minotaur: "minotaure",
    treasure: "trésor", clue: "indice", food: "nourriture",
    blood: "sang", gold: "or", map: "carte", powerstone: "pierre de puissance",
  },
  de: {
    goblin: "Goblin", soldier: "Soldat", zombie: "Zombie", spirit: "Geist",
    elf: "Elf", dwarf: "Zwerg", giant: "Riese", ogre: "Oger", troll: "Troll",
    human: "Mensch", knight: "Ritter", warrior: "Krieger", wizard: "Zauberer",
    cleric: "Kleriker", skeleton: "Skelett", vampire: "Vampir",
    angel: "Engel", demon: "Dämon", dragon: "Drache", hydra: "Hydra",
    sphinx: "Sphinx", phoenix: "Phönix", unicorn: "Einhorn", wurm: "Wurm",
    elemental: "Elementarwesen", golem: "Golem",
    beast: "Bestie", bird: "Vogel", cat: "Katze", dog: "Hund", wolf: "Wolf",
    bear: "Bär", boar: "Eber", elephant: "Elefant", horse: "Pferd",
    goat: "Ziege", snake: "Schlange", insect: "Insekt", rat: "Ratte",
    mouse: "Maus", squirrel: "Eichhörnchen", spider: "Spinne", fish: "Fisch",
    frog: "Frosch", plant: "Pflanze", wall: "Mauer", saproling: "Saproling",
    treasure: "Schatz", clue: "Hinweis", food: "Nahrung", blood: "Blut",
    gold: "Gold", map: "Karte",
  },
  es: {
    goblin: "Trasgo", soldier: "Soldado", zombie: "Zombie", spirit: "Espíritu",
    elf: "Elfo", dwarf: "Enano", giant: "Gigante", ogre: "Ogro", troll: "Trol",
    human: "Humano", knight: "Caballero", warrior: "Guerrero",
    wizard: "Hechicero", cleric: "Clérigo", skeleton: "Esqueleto",
    vampire: "Vampiro", angel: "Ángel", demon: "Demonio", dragon: "Dragón",
    hydra: "Hidra", sphinx: "Esfinge", phoenix: "Fénix", unicorn: "Unicornio",
    wurm: "Sierpe", elemental: "Elemental", golem: "Gólem",
    beast: "Bestia", bird: "Ave", cat: "Felino", dog: "Perro", wolf: "Lobo",
    bear: "Oso", elephant: "Elefante", horse: "Caballo", goat: "Cabra",
    snake: "Serpiente", insect: "Insecto", rat: "Rata", mouse: "Ratón",
    squirrel: "Ardilla", spider: "Araña", fish: "Pez", frog: "Rana",
    plant: "Planta", wall: "Muro",
    treasure: "Tesoro", clue: "Pista", food: "Comida", blood: "Sangre",
    gold: "Oro", map: "Mapa",
  },
  it: {
    goblin: "Goblin", soldier: "Soldato", zombie: "Zombie", spirit: "Spirito",
    elf: "Elfo", dwarf: "Nano", giant: "Gigante", ogre: "Ogre", troll: "Troll",
    human: "Umano", knight: "Cavaliere", warrior: "Guerriero", wizard: "Mago",
    cleric: "Chierico", skeleton: "Scheletro", vampire: "Vampiro",
    angel: "Angelo", demon: "Demone", dragon: "Drago", hydra: "Idra",
    sphinx: "Sfinge", phoenix: "Fenice", unicorn: "Unicorno",
    elemental: "Elementale", golem: "Golem",
    beast: "Bestia", bird: "Uccello", cat: "Felino", dog: "Cane",
    wolf: "Lupo", bear: "Orso", elephant: "Elefante", horse: "Cavallo",
    goat: "Capra", snake: "Serpente", insect: "Insetto", rat: "Ratto",
    mouse: "Topo", squirrel: "Scoiattolo", spider: "Ragno", fish: "Pesce",
    frog: "Rana", plant: "Pianta", wall: "Muro",
    treasure: "Tesoro", clue: "Indizio", food: "Cibo", blood: "Sangue",
    gold: "Oro", map: "Mappa",
  },
  pt: {
    goblin: "Goblin", soldier: "Soldado", zombie: "Zumbi", spirit: "Espírito",
    elf: "Elfo", dwarf: "Anão", giant: "Gigante", ogre: "Ogro", troll: "Trol",
    human: "Humano", knight: "Cavaleiro", warrior: "Guerreiro", wizard: "Mago",
    cleric: "Clérigo", skeleton: "Esqueleto", vampire: "Vampiro",
    angel: "Anjo", demon: "Demônio", dragon: "Dragão", hydra: "Hidra",
    sphinx: "Esfinge", phoenix: "Fênix", unicorn: "Unicórnio",
    elemental: "Elemental", golem: "Golem",
    beast: "Fera", bird: "Ave", cat: "Felino", dog: "Cão", wolf: "Lobo",
    bear: "Urso", elephant: "Elefante", horse: "Cavalo", goat: "Cabra",
    snake: "Serpente", insect: "Inseto", rat: "Rato",
    squirrel: "Esquilo", spider: "Aranha", fish: "Peixe", frog: "Rã",
    plant: "Planta", wall: "Muro",
    treasure: "Tesouro", clue: "Pista", food: "Comida", blood: "Sangue",
    gold: "Ouro", map: "Mapa",
  },
  ja: {
    goblin: "ゴブリン", soldier: "兵士", zombie: "ゾンビ", spirit: "スピリット",
    elf: "エルフ", dwarf: "ドワーフ", giant: "巨人", ogre: "オーガ", troll: "トロール",
    human: "人間", knight: "騎士", warrior: "戦士", wizard: "ウィザード",
    cleric: "クレリック", skeleton: "スケルトン", vampire: "吸血鬼",
    angel: "天使", demon: "デーモン", dragon: "ドラゴン", hydra: "ハイドラ",
    sphinx: "スフィンクス", phoenix: "フェニックス", unicorn: "ユニコーン",
    elemental: "エレメンタル", golem: "ゴーレム",
    beast: "ビースト", bird: "鳥", cat: "猫", dog: "犬", wolf: "狼",
    bear: "熊", elephant: "象", horse: "馬", snake: "蛇", insect: "昆虫",
    rat: "ネズミ", squirrel: "リス", spider: "蜘蛛", fish: "魚",
    plant: "植物", wall: "壁",
    treasure: "宝物", clue: "手掛かり", food: "食物", blood: "血",
    gold: "金", map: "地図",
  },
};

// Separator between translated subtypes ("Mouse Soldier"): French joins
// with "et", Japanese with the middle dot, other languages with a space.
const SUBTYPE_JOIN = { fr: " et ", ja: "・" };

async function translateTypeLine(typeLine, lang, mt = machineTranslate) {
  const [types, subtypes] = typeLine.split(/\s+—\s+/);
  const official = TYPE_DICT[lang]?.[types];
  if (!official) return { text: await mt(typeLine, lang), mt: true };
  if (!subtypes) return { text: official, mt: false };
  const dict = SUBTYPE_DICT[lang];
  const words = subtypes.split(/\s+/);
  if (dict && words.every((w) => dict[w.toLowerCase()])) {
    const sub = words.map((w) => dict[w.toLowerCase()]).join(SUBTYPE_JOIN[lang] || " ");
    return { text: official + (TYPE_SEP[lang] || " — ") + sub, mt: false };
  }
  const sub = await mt(subtypes, lang);
  return { text: official + (TYPE_SEP[lang] || " — ") + sub, mt: true };
}

// Text boxes made only of keywords ("Flying", "Flying, deathtouch"…) get
// the official printed wording, never machine translation.
const KEYWORD_DICT = {
  fr: {
    flying: "vol", "first strike": "initiative",
    "double strike": "double initiative", deathtouch: "contact mortel",
    trample: "piétinement", haste: "célérité", vigilance: "vigilance",
    lifelink: "lien de vie", reach: "portée", menace: "menace",
    defender: "défenseur", flash: "flash", indestructible: "indestructible",
    hexproof: "défense talismanique", prowess: "prouesse", fear: "peur",
    shroud: "linceul", changeling: "changeforme",
  },
  de: {
    flying: "Fliegend", "first strike": "Erstschlag",
    "double strike": "Doppelschlag", deathtouch: "Todesberührung",
    trample: "Verursacht Trampelschaden", haste: "Eile",
    vigilance: "Wachsamkeit", lifelink: "Lebensverknüpfung",
    reach: "Reichweite", menace: "Bedrohlich", defender: "Verteidiger",
    flash: "Aufblitzen", indestructible: "Unzerstörbar",
    hexproof: "Fluchsicher", prowess: "Bravour", fear: "Furcht",
  },
  es: {
    flying: "Vuela", "first strike": "Daña primero",
    "double strike": "Daña dos veces", deathtouch: "Toque mortal",
    trample: "Arrolla", haste: "Prisa", vigilance: "Vigilancia",
    lifelink: "Vínculo vital", reach: "Alcance", menace: "Amenaza",
    defender: "Defensor", flash: "Destello", indestructible: "Indestructible",
    hexproof: "Antimaleficio", prowess: "Valentía", fear: "Miedo",
  },
  it: {
    flying: "Volare", "first strike": "Attacco improvviso",
    "double strike": "Doppio attacco", deathtouch: "Tocco letale",
    trample: "Travolgere", haste: "Rapidità", vigilance: "Cautela",
    lifelink: "Legame vitale", reach: "Raggiungere", menace: "Minacciare",
    defender: "Difensore", flash: "Lampo", indestructible: "Indistruttibile",
    prowess: "Prodezza", fear: "Paura",
  },
  pt: {
    flying: "Voar", "first strike": "Iniciativa",
    "double strike": "Golpe duplo", deathtouch: "Toque mortífero",
    trample: "Atropelar", haste: "Ímpeto", vigilance: "Vigilância",
    lifelink: "Vínculo com a vida", reach: "Alcance", menace: "Ameaçar",
    defender: "Defensor", flash: "Lampejo", indestructible: "Indestrutível",
    fear: "Medo",
  },
  ja: {
    flying: "飛行", "first strike": "先制攻撃", "double strike": "二段攻撃",
    deathtouch: "接死", trample: "トランプル", haste: "速攻",
    vigilance: "警戒", lifelink: "絆魂", reach: "到達", menace: "威迫",
    defender: "防衛", flash: "瞬速", indestructible: "破壊不能",
    hexproof: "呪禁", prowess: "果敢",
  },
};

function translateKeywordText(text, lang) {
  const dict = KEYWORD_DICT[lang];
  if (!dict) return null;
  const out = [];
  for (const line of text.split("\n")) {
    const parts = line.split(/,\s*/).map((p) => dict[p.trim().toLowerCase()]);
    if (parts.some((p) => !p)) return null;
    out.push(parts.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join(", "));
  }
  return out.join("\n");
}

// Machine-translate with the provider chosen in the "Translator" dropdown,
// falling back to the other providers if it fails.
async function machineTranslate(text, lang, opts = {}) {
  const selected = $("translator").value || "google";
  const order = [selected, ...Object.keys(MT_PROVIDERS).filter((k) => k !== selected)];
  let lastError = null;
  for (const key of order) {
    try {
      const out = await MT_PROVIDERS[key].fn(text, lang, opts);
      // Some providers emit the two characters "\n" instead of a newline
      return out.replace(/\\n/g, "\n");
    } catch (e) {
      console.warn(`${MT_PROVIDERS[key].label} failed:`, e);
      lastError = e;
    }
  }
  throw lastError || new Error("All translators failed");
}

// Translated name of a deck card (or of one of its faces) whose English
// name is `engName` — used to name emblems after their producing card.
function deckFaceName(engName) {
  for (const c of cards) {
    if (!c.english) continue;
    if (c.english.name === engName) return c.printedName || null;
    const idx = (c.english.card_faces || []).findIndex((f) => f.name === engName);
    if (idx >= 0) {
      const parts = (c.printedName || "").split(" // ");
      return parts[idx] || parts[0] || null;
    }
  }
  return null;
}

// Build per-face {name, type, text} in the target language.
// With `dryRun`, machine translation is skipped (the English text is kept)
// but still reported in `usedMT`: it tells cheaply whether the overlay
// would get a T or an MT badge, for the pickers.
async function resolveTranslations(englishCard, lang, loc, { dryRun = false } = {}) {
  const mt = dryRun ? async (text) => text : machineTranslate;
  const faces = englishCard.card_faces?.length ? englishCard.card_faces : [englishCard];
  const texts = [];
  let usedMT = false;

  for (let i = 0; i < faces.length; i++) {
    const face = faces[i];
    const official = loc?.fields?.[i] || {};
    const t = {
      name: official.name || null,
      type: official.type || null,
      text: official.text || null,
    };
    if (!t.name || !t.type || (!t.text && face.oracle_text)) {
      const io = await mtgioLookup(face.name, lang);
      if (io) {
        t.name = t.name || io.name;
        t.type = t.type || io.type;
        t.text = t.text || io.text;
      }
    }
    try {
      if (!t.name) {
        // Tokens named after their creature type ("Goblin", "Zombie"…)
        // take the official subtype word, not machine translation.
        const sub = /\bToken\b/.test(face.type_line || "") && !face.name.includes(" ")
          ? SUBTYPE_DICT[lang]?.[face.name.toLowerCase()] : null;
        // Emblems are named after the card that produces them: reuse that
        // card's translated name from the deck (the producer may be one
        // face of a double-faced planeswalker).
        const producerName = /^Emblem\b/.test(face.type_line || "")
          ? deckFaceName(face.name.replace(/ Emblem$/, ""))
          : null;
        if (HELPER_NAMES[face.name]?.[lang]) {
          t.name = HELPER_NAMES[face.name][lang];
        } else if (producerName) {
          t.name = producerName;
        } else if (sub) {
          t.name = sub.charAt(0).toUpperCase() + sub.slice(1);
        } else if (/\bDungeon\b/.test(face.type_line || "")) {
          t.name = face.name; // dungeon names are proper nouns
        } else {
          t.name = await mt(face.name, lang, { isName: true });
          usedMT = true;
        }
      }
      if (!t.type && face.type_line) {
        const tl = await translateTypeLine(face.type_line, lang, mt);
        t.type = tl.text;
        usedMT = usedMT || tl.mt;
      }
      const engText = face.oracle_text || "";
      if (!t.text && engText) {
        // Keyword-only text ("Flying, deathtouch") → official wording
        t.text = translateKeywordText(engText, lang);
      }
      if (!t.text && engText) {
        // Cards referring to themselves: shield the name behind a token
        // that survives translation, then re-inject the translated name
        // (already resolved above).
        let src = engText;
        let substituted = false;
        if (t.name && t.name !== face.name) {
          const short = face.name.split(",")[0].trim();
          if (src.includes(face.name) || (short !== face.name && src.includes(short))) {
            src = src.split(face.name).join("CARDNAME");
            if (short !== face.name) src = src.split(short).join("CARDNAME");
            substituted = true;
          }
        }
        // Dungeon names referenced in the text (e.g. "venture into
        // Undercity" on The Initiative) are proper nouns: shield them too.
        const dungeonNames = faces
          .filter((f) => /\bDungeon\b/.test(f.type_line || "") && src.includes(f.name))
          .map((f) => f.name);
        dungeonNames.forEach((n, j) => { src = src.split(n).join(`DUNGEONNAME${j}`); });
        t.text = await mt(src, lang);
        if (substituted) {
          t.text = t.text.replace(/cardname/gi, t.name);
        }
        dungeonNames.forEach((n, j) => {
          t.text = t.text.replace(new RegExp(`dungeonname${j}`, "gi"), n);
        });
        usedMT = true;
      }
    } catch (e) {
      console.error(`Machine translation failed for ${face.name}:`, e);
    }
    texts.push(t);
  }
  return { texts, usedMT };
}

function faceImageUrls(card) {
  if (TWO_IMAGE_LAYOUTS.has(card.layout) && card.card_faces?.[0]?.image_uris) {
    return card.card_faces.map((f) => f.image_uris.large || f.image_uris.normal);
  }
  const uris = card.image_uris || card.card_faces?.[0]?.image_uris;
  return uris ? [uris.large || uris.normal] : [];
}

/* ------------------------------------------------------------
 * Image processing (canvas + translated-text overlay)
 * ---------------------------------------------------------- */

async function loadImage(url) {
  const resp = await fetchRetry(url);
  if (!resp.ok) throw new Error(`Image fetch failed (HTTP ${resp.status})`);
  const blob = await resp.blob();
  return await createImageBitmap(blob);
}

/* ------------------------------------------------------------
 * Low-resolution scans: Scryfall flags them via image_status
 * ("lowres" / "placeholder" instead of "highres_scan"). They print
 * blurry, so they are upscaled and sharpened — the HD badge on the
 * card lets the user switch back to the original scan.
 * ---------------------------------------------------------- */

// One pass of a separable 3x3 (1-2-1) Gaussian blur; returns a new buffer.
function blur121(src, W, H) {
  const tmp = new Uint8ClampedArray(src.length);
  const out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < H; y++) {
    const row = y * W * 4;
    for (let x = 0; x < W; x++) {
      const i = row + x * 4;
      const l = row + Math.max(0, x - 1) * 4;
      const r = row + Math.min(W - 1, x + 1) * 4;
      tmp[i] = (src[l] + 2 * src[i] + src[r]) / 4;
      tmp[i + 1] = (src[l + 1] + 2 * src[i + 1] + src[r + 1]) / 4;
      tmp[i + 2] = (src[l + 2] + 2 * src[i + 2] + src[r + 2]) / 4;
    }
  }
  for (let y = 0; y < H; y++) {
    const row = y * W * 4;
    const up = Math.max(0, y - 1) * W * 4;
    const dn = Math.min(H - 1, y + 1) * W * 4;
    for (let x = 0; x < W; x++) {
      const i = row + x * 4, u = up + x * 4, d = dn + x * 4;
      out[i] = (tmp[u] + 2 * tmp[i] + tmp[d]) / 4;
      out[i + 1] = (tmp[u + 1] + 2 * tmp[i + 1] + tmp[d + 1]) / 4;
      out[i + 2] = (tmp[u + 2] + 2 * tmp[i + 2] + tmp[d + 2]) / 4;
    }
  }
  return out;
}

// Unsharp mask, in place: `passes` blur passes widen the mask radius,
// `amount` scales how hard edges are pushed apart.
function unsharp(imgData, W, H, passes, amount) {
  const data = imgData.data;
  let blurred = data;
  for (let p = 0; p < passes; p++) blurred = blur121(blurred, W, H);
  for (let i = 0; i < data.length; i += 4) {
    data[i] += amount * (data[i] - blurred[i]);
    data[i + 1] += amount * (data[i + 1] - blurred[i + 1]);
    data[i + 2] += amount * (data[i + 2] - blurred[i + 2]);
  }
}

// Multi-stage enhancement of a low-resolution scan, aimed above all at
// making the small rules text legible:
//  1. At the scan's NATIVE resolution (where the blur actually lives),
//     sharpen twice — a fine 1px-radius pass to crisp glyph edges and a
//     wider pass to lift local contrast between ink and background.
//  2. Upscale 3x with smooth interpolation (capped near a highres "large"
//     scan tripled), giving the text enough pixels to stay sharp at 87 mm.
//  3. A final fine + wide unsharp pair to re-crisp the interpolated edges.
function enhanceBitmap(bitmap) {
  const w0 = bitmap.width, h0 = bitmap.height;
  const c0 = document.createElement("canvas");
  c0.width = w0; c0.height = h0;
  const ctx0 = c0.getContext("2d");
  ctx0.drawImage(bitmap, 0, 0);
  const img0 = ctx0.getImageData(0, 0, w0, h0);
  unsharp(img0, w0, h0, 1, 1.1); // fine: glyph edges
  unsharp(img0, w0, h0, 3, 0.9); // wide: ink/background contrast
  ctx0.putImageData(img0, 0, 0);

  const scale = Math.max(1, Math.min(3, 2016 / w0));
  const W = Math.round(w0 * scale);
  const H = Math.round(h0 * scale);
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(c0, 0, 0, W, H);

  const img = ctx.getImageData(0, 0, W, H);
  unsharp(img, W, H, 2, 0.8); // fine, at the upscaled resolution
  unsharp(img, W, H, 5, 0.5); // wide, to keep strokes solid
  ctx.putImageData(img, 0, 0);
  return canvas;
}

// Some scans (notably old French dual lands) show the card inset on a solid
// colored background instead of bleeding to the edge. Detect that thin,
// uniform, *colored* border and crop it away so the card fills the image
// (the overlay geometry and PDF corner sampling both assume a full-bleed
// card). Returns a cropped canvas, or null when there is nothing to crop —
// black/white/grey borders (sat≈0) and varied full-art edges are left alone.
function cropBackground(bitmap) {
  const W = bitmap.width, H = bitmap.height;
  if (W < 60 || H < 60) return null;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  let D;
  try { D = ctx.getImageData(0, 0, W, H).data; } catch { return null; }
  const px = (x, y) => { const i = (y * W + x) * 4; return [D[i], D[i + 1], D[i + 2]]; };

  // Background color = mean of the outermost ring.
  const ring = [];
  for (let x = 0; x < W; x += 2) { ring.push(px(x, 0)); ring.push(px(x, H - 1)); }
  for (let y = 0; y < H; y += 2) { ring.push(px(0, y)); ring.push(px(W - 1, y)); }
  const bg = [0, 1, 2].map((k) => ring.reduce((s, q) => s + q[k], 0) / ring.length);
  if (Math.max(...bg) - Math.min(...bg) < 35) return null; // not a colored border

  const T = 110;
  const close = (q) => Math.abs(q[0] - bg[0]) + Math.abs(q[1] - bg[1]) + Math.abs(q[2] - bg[2]) < T;
  if (ring.filter(close).length / ring.length < 0.7) return null; // border not one uniform color

  const rowFrac = (y) => { let n = 0, t = 0; for (let x = 0; x < W; x += 2) { t++; if (close(px(x, y))) n++; } return n / t; };
  const colFrac = (x) => { let n = 0, t = 0; for (let y = 0; y < H; y += 2) { t++; if (close(px(x, y))) n++; } return n / t; };
  const F = 0.5, LIMx = Math.floor(W * 0.1), LIMy = Math.floor(H * 0.1);
  let top = 0; while (top < LIMy && rowFrac(top) > F) top++;
  let bottom = 0; while (bottom < LIMy && rowFrac(H - 1 - bottom) > F) bottom++;
  let left = 0; while (left < LIMx && colFrac(left) > F) left++;
  let right = 0; while (right < LIMx && colFrac(W - 1 - right) > F) right++;
  // If any side ran to the cap the "border" is really content — bail out.
  if (top >= LIMy || bottom >= LIMy || left >= LIMx || right >= LIMx) return null;
  const sides = [top, bottom, left, right].filter((v) => v > 3).length;
  if (sides < 2 || Math.max(top, bottom, left, right) < 4) return null;

  const cw = W - left - right, ch = H - top - bottom;
  const out = document.createElement("canvas");
  out.width = cw; out.height = ch;
  out.getContext("2d").drawImage(bitmap, left, top, cw, ch, 0, 0, cw, ch);
  return out;
}

// A face image of the selected print: background cropped away if present,
// then enhanced when only a low-resolution scan exists — unless the user
// clicked the HD badge to keep the original.
async function loadFaceImage(entry, url) {
  let bitmap = await loadImage(url);
  const cropped = cropBackground(bitmap);
  if (cropped) { bitmap.close?.(); bitmap = cropped; }
  if (!entry.lowResScan || entry.useOriginalImage) return bitmap;
  const enhanced = enhanceBitmap(bitmap);
  bitmap.close?.();
  return enhanced;
}


/* ------------------------------------------------------------
 * Mana / game symbols: "{T}", "{2}{G}", "{W/U}"… are rendered with
 * Scryfall's official symbol SVGs, rasterized once and cached.
 * ---------------------------------------------------------- */

const symbolCache = new Map();

function symbolKey(code) {
  return code.toUpperCase().replace(/\//g, "");
}

async function loadSymbolImage(code) {
  const key = symbolKey(code);
  if (symbolCache.has(key)) return;
  let result = null;
  try {
    const resp = await fetchRetry(
      `https://svgs.scryfall.io/card-symbols/${encodeURIComponent(key)}.svg`, undefined, 2);
    if (resp.ok) {
      const url = URL.createObjectURL(await resp.blob());
      try {
        const img = await new Promise((resolve, reject) => {
          const i = new Image();
          i.onload = () => resolve(i);
          i.onerror = reject;
          i.src = url;
        });
        const c = document.createElement("canvas");
        c.width = c.height = 64;
        c.getContext("2d").drawImage(img, 0, 0, 64, 64);
        result = c;
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  } catch { /* unknown symbol: keep the {X} text form */ }
  symbolCache.set(key, result);
}

function symbolFor(code) {
  return symbolCache.get(symbolKey(code)) || null;
}

async function preloadSymbols(texts) {
  const codes = new Set();
  for (const t of texts || []) {
    for (const m of (t?.text || "").matchAll(/\{([^}]+)\}/g)) codes.add(m[1]);
  }
  await Promise.all([...codes].map(loadSymbolImage));
}

// Split a paragraph into wrappable atoms of {text}/{sym} segments.
// `glue` means "no space before this atom" (used for CJK, split per char).
function atomize(paragraph) {
  const segs = [];
  let last = 0;
  for (const m of paragraph.matchAll(/\{([^}]+)\}/g)) {
    if (m.index > last) segs.push({ text: paragraph.slice(last, m.index) });
    segs.push({ sym: m[1] });
    last = m.index + m[0].length;
  }
  if (last < paragraph.length) segs.push({ text: paragraph.slice(last) });

  const hasSpaces = paragraph.includes(" ");
  const atoms = [];
  let current = { segs: [], glue: false };
  const flush = (glueNext) => {
    if (current.segs.length) atoms.push(current);
    current = { segs: [], glue: !!glueNext };
  };
  for (const seg of segs) {
    if (seg.sym) { current.segs.push(seg); continue; }
    if (hasSpaces) {
      seg.text.split(" ").forEach((word, i) => {
        if (i > 0) flush(false);
        if (word) current.segs.push({ text: word });
      });
    } else {
      for (const ch of seg.text) {
        flush(true);
        current.segs.push({ text: ch });
      }
    }
  }
  flush();
  return atoms;
}

// Borderless parchment fill, for blanking leftover original text
// While buildFaces paints a face, every parchment rectangle is logged here
// (as width/height fractions) — the grid uses it to make exactly the
// repainted areas clickable for manual text editing.
let regionLog = null;
function logRegion(ctx, x0, y0, x1, y1) {
  if (!regionLog) return;
  const W = ctx.canvas.width, H = ctx.canvas.height;
  regionLog.push([x0 / W, y0 / H, x1 / W, y1 / H]);
}

// Dominant color of the card area a box is about to cover, sampled from the
// canvas before painting (downscaled, then a coarse color histogram — the
// text glyphs on top of the background land in their own buckets and are
// outvoted, so the winner is the background of the covered box itself).
function regionBaseColor(ctx, x0, y0, x1, y1) {
  const S = 32;
  const c = document.createElement("canvas");
  c.width = S; c.height = S;
  const cx = c.getContext("2d");
  cx.drawImage(ctx.canvas, x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0), 0, 0, S, S);
  const d = cx.getImageData(0, 0, S, S).data;
  const buckets = new Map();
  for (let i = 0; i < d.length; i += 4) {
    const key = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
    const b = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    b.n++; b.r += d[i]; b.g += d[i + 1]; b.b += d[i + 2];
    buckets.set(key, b);
  }
  let best = null;
  for (const b of buckets.values()) if (!best || b.n > best.n) best = b;
  return { r: best.r / best.n, g: best.g / best.n, b: best.b / best.n };
}

// Fill / ink colors for a box, matched to the area it covers so it blends
// with the frame: the dark title bar of a black card gets a dark box with
// light text, not a glaring cream rectangle.
function boxStyle(ctx, x0, y0, x1, y1) {
  let base = null;
  try { base = regionBaseColor(ctx, x0, y0, x1, y1); } catch { /* keep the parchment default */ }
  if (!base) return { fill: "#f3eedf", ink: "#141210" };
  const fill = `rgb(${Math.round(base.r)}, ${Math.round(base.g)}, ${Math.round(base.b)})`;
  const lum = 0.299 * base.r + 0.587 * base.g + 0.114 * base.b;
  return { fill, ink: lum < 130 ? "#f3efe6" : "#141210" };
}

// `fill` overrides the sampled color (used to continue the text box's fill
// into the strip beside the P/T box so the two read as one panel).
function paintPatch(ctx, x0, y0, x1, y1, fill) {
  logRegion(ctx, x0, y0, x1, y1);
  const style = fill ? { fill } : boxStyle(ctx, x0, y0, x1, y1);
  ctx.fillStyle = style.fill; // fully opaque or the English text ghosts through
  ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
  return style;
}

// Framed overlay boxes (name / type bars, text box) are drawn slightly
// smaller than the region they cover, so a sliver of the original frame's
// border stays visible around them. The clickable edit region and the text
// layout still use the full region (the inset is smaller than the text pad).
const BOX_INSET = 0.008; // fraction of W

// `sampleY0` overrides the top of the color-sampling region (not the fill):
// old-frame name bars sit right against the outer border, and sampling the
// full box would let that uniform border (black or white) win the modal color
// vote and tint the box the wrong shade. Sampling only the lower half keeps
// the fill matched to the frame background it covers.
function paintParchment(ctx, W, x0, y0, x1, y1, sampleY0 = null) {
  logRegion(ctx, x0, y0, x1, y1);
  const style = boxStyle(ctx, x0, sampleY0 == null ? y0 : sampleY0, x1, y1);
  const d = BOX_INSET * W;
  const ix0 = x0 + d, iy0 = y0 + d, ix1 = x1 - d, iy1 = y1 - d;
  ctx.fillStyle = style.fill; // fully opaque or the English text ghosts through
  ctx.beginPath();
  ctx.roundRect(ix0, iy0, Math.max(0, ix1 - ix0), Math.max(0, iy1 - iy0), 0.01 * W);
  ctx.fill();
  return style;
}

// Single line, shrunk to fit, vertically centered in its bar
// (horizontally centered too with `center` — token frames center the name)
function paintBarText(ctx, W, text, x0, y0, x1, y1, style, center = false, sampleY0 = null) {
  const box = paintParchment(ctx, W, x0, y0, x1, y1, sampleY0);
  const pad = 0.015 * W;
  const maxW = x1 - x0 - 2 * pad;
  let size = (y1 - y0) * 0.62;
  for (;;) {
    ctx.font = `${style}${size}px Georgia, "Times New Roman", serif`;
    if (ctx.measureText(text).width <= maxW || size < (y1 - y0) * 0.3) break;
    size *= 0.94;
  }
  ctx.fillStyle = box.ink;
  ctx.textBaseline = "middle";
  const x = center
    ? x0 + pad + Math.max(0, (maxW - ctx.measureText(text).width) / 2)
    : x0 + pad;
  // Nudge down ~0.04em: with the "middle" baseline, capital-heavy titles
  // otherwise render slightly above the true visual center of the bar.
  ctx.fillText(text, x, (y0 + y1) / 2 + 0.04 * (y1 - y0), maxW);
}

// Wrapped rules text, shrunk to fit its box, with {X} tokens drawn as
// game symbols (call preloadSymbols() on the text beforehand).
function paintTextBox(ctx, W, baseFontSize, text, x0, y0, x1, y1) {
  const pad = 0.018 * W;
  // Rules text sits a little below the box top (like a printed card), rather
  // than crammed against it — proportional so small boxes get a small margin.
  const topMargin = 0.08 * (y1 - y0);
  const box = paintParchment(ctx, W, x0, y0, x1, y1);
  const boxW = x1 - x0 - 2 * pad;
  const boxH = y1 - y0 - topMargin - pad;

  const atomWidth = (segs, symW) => {
    let w = 0;
    for (const s of segs) {
      w += s.sym
        ? (symbolFor(s.sym) ? symW : ctx.measureText(`{${s.sym}}`).width)
        : ctx.measureText(s.text).width;
    }
    return w;
  };

  // Wrap into lines of atoms, shrinking the font until the text fits
  let fontSize = baseFontSize;
  let lines;
  for (;;) {
    ctx.font = `${fontSize}px Georgia, "Times New Roman", serif`;
    const symW = fontSize * 1.02;
    const spaceW = ctx.measureText(" ").width;
    lines = [];
    for (const paragraph of text.split("\n")) {
      if (!paragraph.trim()) { lines.push([]); continue; }
      let line = [], lineW = 0;
      for (const atom of atomize(paragraph)) {
        const aw = atomWidth(atom.segs, symW);
        const gap = line.length && !atom.glue ? spaceW : 0;
        if (line.length && lineW + gap + aw > boxW) {
          lines.push(line);
          line = [{ ...atom, glue: true }];
          lineW = aw;
        } else {
          line.push(atom);
          lineW += gap + aw;
        }
      }
      lines.push(line);
    }
    if (lines.length * fontSize * 1.25 <= boxH || fontSize < baseFontSize * 0.35) break;
    fontSize *= 0.93;
  }

  ctx.fillStyle = box.ink;
  ctx.textBaseline = "top";
  const symW = fontSize * 1.02;
  const spaceW = ctx.measureText(" ").width;
  let y = y0 + topMargin;
  for (const line of lines) {
    let x = x0 + pad;
    line.forEach((atom, i) => {
      if (i > 0 && !atom.glue) x += spaceW;
      for (const seg of atom.segs) {
        if (seg.sym) {
          const img = symbolFor(seg.sym);
          if (img) {
            ctx.drawImage(img, x, y + fontSize * 0.06, symW, symW);
            x += symW;
          } else {
            const t = `{${seg.sym}}`;
            ctx.fillText(t, x, y);
            x += ctx.measureText(t).width;
          }
        } else {
          ctx.fillText(seg.text, x, y);
          x += ctx.measureText(seg.text).width;
        }
      }
    });
    y += fontSize * 1.25;
  }
}

// Draw a mana cost with the official symbol images, right-aligned at xRight.
function drawManaCost(ctx, manaCost, xRight, yCenter, size) {
  const syms = (manaCost || "").match(/\{([^}]+)\}/g) || [];
  let x = xRight - syms.length * size * 1.1;
  for (const s of syms) {
    const img = symbolFor(s.replace(/[{}]/g, ""));
    if (img) ctx.drawImage(img, x, yCenter - size / 2, size, size);
    x += size * 1.1;
  }
}

// Draw the English card, then paint the translated name, type line and
// rules text over their respective areas of a standard frame.
// `manaSymbols` = number of mana symbols, kept uncovered in the title bar.
// `hasPT` shrinks the text box so the power/toughness box stays visible.
// `frame` is Scryfall's frame year: the pre-modern frames ("1993"/"1997")
// have a shorter text box and put the P/T in the bottom border (outside the
// text box), so they get their own geometry and skip the P/T handling.
function drawWithOverlay(bitmap, tr, manaSymbols, hasPT, frame, isPW, pwRows = 3) {
  const W = bitmap.width, H = bitmap.height;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  const old = frame === "1993" || frame === "1997";
  // Planeswalker type line moves up as ability rows are added (the art window
  // shrinks): calibrated so the box covers the printed type bar — 3 rows →
  // 0.560, 4 rows → 0.494.
  const pwTypeTop = Math.min(0.62, Math.max(0.44, 0.560 - 0.066 * (pwRows - 3)));

  if (tr.name) {
    // Leave the mana cost (right side of the title bar) fully visible. The
    // title bar is taller than it looks — extend down so no English shows.
    // Planeswalker names sit a touch higher.
    const x1 = (manaSymbols > 0 ? 0.925 - manaSymbols * 0.052 - 0.012 : 0.93) * W;
    // Old frames (esp. artifacts, whose name sits on the border rather than a
    // plate) print the name high, just inside the outer border. Across prints
    // the black border ends ~0.039, the frame's bright top edge line sits at
    // ~0.040, and the name cap-tops start ~0.044 (4ED) to ~0.050 (classic).
    // Set the box top so the painted edge (after the ~0.006 inset) lands ~0.042
    // — below the border and frame line so neither is covered, above the name
    // caps so no English peeks. On old frames also sample the fill color from
    // the box's lower half so the outer border (black or white) doesn't hijack
    // the box's color (see paintParchment).
    const nameY = isPW ? [0.038, 0.096] : old ? [0.036, 0.088] : [0.046, 0.108];
    const nameSampleY0 = old && !isPW
      ? (nameY[0] + 0.45 * (nameY[1] - nameY[0])) * H
      : null;
    paintBarText(ctx, W, tr.name, 0.068 * W, nameY[0] * H, x1, nameY[1] * H, "bold ", false, nameSampleY0);
  }
  if (tr.type) {
    // Leave the set symbol (right side of the type bar) fully visible. On old
    // frames the expansion symbol sits further left than on the modern frame,
    // so pull the type box's right edge in more to avoid covering it.
    const typeY = isPW ? [pwTypeTop, pwTypeTop + 0.052] : old ? [0.548, 0.600] : [0.565, 0.624];
    const typeX1 = (old && !isPW ? 0.80 : 0.845) * W;
    paintBarText(ctx, W, tr.type, 0.068 * W, typeY[0] * H, typeX1, typeY[1] * H, "bold ");
  }
  if (tr.text) {
    if (old) {
      // Old frames keep the P/T in the bottom border, outside the text box:
      // no shrink, no patch — just fill the (shorter, narrower) beige box.
      // Keep the fill well inside the printed beige box (interior ~0.12–0.88 W
      // depending on print) so no parchment spills onto the surrounding frame
      // border. The 0.008 W inset pulls the painted edges in a touch further.
      paintTextBox(ctx, W, 0.032 * H, tr.text, 0.118 * W, 0.603 * H, 0.882 * W, 0.892 * H);
    } else if (isPW) {
      // Planeswalker: the ability box starts flush below the type line; shrink
      // above the loyalty count (bottom-right) so it stays visible, and
      // continue the fill down the left strip beside it.
      const tx0 = 0.07 * W, ty0 = (pwTypeTop + 0.052) * H, tx1 = 0.93 * W, ty1 = 0.878 * H;
      const boxColor = boxStyle(ctx, tx0, ty0, tx1, ty1).fill;
      paintTextBox(ctx, W, 0.032 * H, tr.text, tx0, ty0, tx1, ty1);
      const d = BOX_INSET * W;
      paintPatch(ctx, tx0 + d, 0.872 * H, 0.78 * W, 0.925 * H - d, boxColor);
    } else if (hasPT) {
      // Shrink the box above the P/T (kept visible), then continue that same
      // fill down the strip left of the P/T box so they read as one panel.
      const tx0 = 0.07 * W, ty0 = 0.626 * H, tx1 = 0.93 * W, ty1 = 0.892 * H;
      const boxColor = boxStyle(ctx, tx0, ty0, tx1, ty1).fill;
      paintTextBox(ctx, W, 0.034 * H, tr.text, tx0, ty0, tx1, ty1);
      const d = BOX_INSET * W; // match the text box's inset edges
      paintPatch(ctx, tx0 + d, 0.886 * H, 0.72 * W, 0.925 * H - d, boxColor);
    } else {
      paintTextBox(ctx, W, 0.034 * H, tr.text, 0.07 * W, 0.626 * H, 0.93 * W, 0.925 * H);
    }
  }

  return canvas.toDataURL("image/jpeg", 0.92);
}

// Sagas: the art is on the right half; the left column holds the reminder
// text and the chapter abilities (with I/II/III markers), and the type line
// ("Enchantment — Saga") sits in a bar along the bottom. Region fractions
// calibrated on Scryfall "large" saga scans. The chapter markers are covered
// by the text box, but the translated oracle text keeps its "I, II —"/"III —"
// labels, so the chapters stay identifiable.
function drawSagaOverlay(bitmap, tr, manaSymbols) {
  const W = bitmap.width, H = bitmap.height;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);

  if (tr.name) {
    const x1 = (manaSymbols > 0 ? 0.925 - manaSymbols * 0.052 - 0.012 : 0.93) * W;
    paintBarText(ctx, W, tr.name, 0.068 * W, 0.046 * H, x1, 0.104 * H, "bold ");
  }
  if (tr.text) {
    // Left column: reminder + chapters as one box.
    paintTextBox(ctx, W, 0.030 * H, tr.text, 0.048 * W, 0.116 * H, 0.492 * W, 0.850 * H);
  }
  if (tr.type) {
    // Type bar along the bottom; leave the set symbol (bottom-right) visible.
    paintBarText(ctx, W, tr.type, 0.058 * W, 0.856 * H, 0.85 * W, 0.910 * H, "bold ");
  }

  return canvas.toDataURL("image/jpeg", 0.92);
}

// Adventure cards: the text area is split into the adventure half (left
// column, with its own name/type/mana) and the creature text (right column).
// Region fractions calibrated on Scryfall "large" adventure scans.
function drawAdventureOverlay(bitmap, texts, engFaces, hasPT) {
  const W = bitmap.width, H = bitmap.height;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);

  const creature = texts[0] || {}, adventure = texts[1] || {};
  const creatureMana = (engFaces[0]?.mana_cost || "").match(/{[^}]+}/g)?.length || 0;

  // Creature: standard name and type bars, text in the right column
  if (creature.name) {
    const x1 = (creatureMana > 0 ? 0.925 - creatureMana * 0.052 - 0.012 : 0.93) * W;
    paintBarText(ctx, W, creature.name, 0.068 * W, 0.048 * H, x1, 0.100 * H, "bold ");
  }
  if (creature.type) {
    paintBarText(ctx, W, creature.type, 0.068 * W, 0.563 * H, 0.845 * W, 0.610 * H, "bold ");
  }
  // Adventure half (left column): name bar with the adventure's own mana
  // cost redrawn beside it, then type bar and text
  if (adventure.name) {
    paintBarText(ctx, W, adventure.name, 0.078 * W, 0.622 * H, 0.512 * W, 0.672 * H, "bold ");
    paintParchment(ctx, W, 0.512 * W, 0.622 * H, 0.640 * W, 0.684 * H);
    drawManaCost(ctx, engFaces[1]?.mana_cost, 0.632 * W, 0.651 * H, 0.034 * H);
  }
  if (adventure.type) {
    paintBarText(ctx, W, adventure.type, 0.078 * W, 0.678 * H, 0.508 * W, 0.726 * H, "bold ");
  }
  if (adventure.text) {
    paintTextBox(ctx, W, 0.028 * H, adventure.text, 0.078 * W, 0.732 * H, 0.505 * W, 0.918 * H);
  }

  // Creature text (right column): starts below the adventure header row —
  // blank the original first line beside the header, and the flavor area
  // above the P/T box
  if (creature.text) {
    paintPatch(ctx, 0.643 * W, 0.618 * H, 0.925 * W, 0.682 * H);
    paintPatch(ctx, 0.52 * W, 0.868 * H, hasPT ? 0.72 * W : 0.925 * W, 0.922 * H);
    const y1 = hasPT ? 0.885 : 0.915;
    paintTextBox(ctx, W, 0.028 * H, creature.text, 0.52 * W, 0.678 * H, 0.925 * W, y1 * H);
  }

  return canvas.toDataURL("image/jpeg", 0.92);
}

// Split cards, drawn on the rotated (landscape) scan: each half is a small
// card frame. Region fractions calibrated on Scryfall "large" split scans;
// the pre-2003 frame has its type band and text box noticeably higher.
const SPLIT_GEOM = {
  old: { typeY: [0.487, 0.548], textY: [0.553, 0.945] },      // 1993/1997 frames
  modern: { typeY: [0.540, 0.600], textY: [0.605, 0.950] },   // 2003/2015 frames
};

function drawSplitOverlay(ctx, W, H, texts, engFaces, frame) {
  const HALVES = [
    { x0: 0.048, x1: 0.492 },
    { x0: 0.525, x1: 0.958 },
  ];
  const g = (frame === "1997" || frame === "1993") ? SPLIT_GEOM.old : SPLIT_GEOM.modern;
  for (let i = 0; i < HALVES.length; i++) {
    const tr = texts[i];
    if (!tr) continue;
    const h = HALVES[i];
    const mana = (engFaces[i]?.mana_cost || "").match(/{[^}]+}/g)?.length || 0;
    // Text box first: it also covers any type-line text that sits lower on
    // some split frames; the type bar is then painted at its true position.
    if (tr.text) {
      paintTextBox(ctx, W, 0.036 * H, tr.text,
        (h.x0 + 0.004) * W, g.textY[0] * H, (h.x1 - 0.008) * W, g.textY[1] * H);
    }
    if (tr.type) {
      // Leave the set symbol (right end of the type bar) fully visible
      paintBarText(ctx, W, tr.type, (h.x0 + 0.004) * W, g.typeY[0] * H, (h.x1 - 0.07) * W, g.typeY[1] * H, "bold ");
    }
    if (tr.name) {
      // Leave the mana cost fully visible
      const x1 = (mana > 0 ? h.x1 - mana * 0.054 - 0.012 : h.x1 - 0.005) * W;
      paintBarText(ctx, W, tr.name, (h.x0 + 0.004) * W, 0.060 * H, x1, 0.140 * H, "bold ");
    }
  }
}

// Token / emblem frame (M15 token style): centered name in a rounded bar at
// the top, type bar and text box in the lower third (the art window is much
// taller than on a normal card). On textless (vanilla) tokens there is no
// text box at all and the type bar sits just above the P/T box. Region
// fractions calibrated on Scryfall "large" token scans.
function drawTokenOverlay(bitmap, tr, hasPT, textless = false) {
  const W = bitmap.width, H = bitmap.height;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);

  if (tr.name) {
    paintBarText(ctx, W, tr.name, 0.085 * W, 0.050 * H, 0.915 * W, 0.104 * H, "bold ", true);
  }
  if (tr.type) {
    // Type bar (calibrated on the M15 token frame, which the app prefers).
    // Textless (vanilla) tokens have a taller art window, so their type bar
    // sits much lower, just above the P/T box.
    const typeY = textless ? [0.812, 0.878] : [0.678, 0.735];
    paintBarText(ctx, W, tr.type, 0.075 * W, typeY[0] * H, 0.84 * W, typeY[1] * H, "bold ");
  }
  if (tr.text && !textless) {
    const tx0 = 0.075 * W, ty0 = 0.742 * H, tx1 = 0.925 * W;
    if (hasPT) {
      // Shrink above the P/T box, then continue the same fill down the strip
      // left of it so the two read as one panel (P/T stays visible).
      const ty1 = 0.888 * H;
      const boxColor = boxStyle(ctx, tx0, ty0, tx1, ty1).fill;
      paintTextBox(ctx, W, 0.032 * H, tr.text, tx0, ty0, tx1, ty1);
      const d = BOX_INSET * W;
      paintPatch(ctx, tx0 + d, 0.884 * H, 0.77 * W, 0.94 * H - d, boxColor);
    } else {
      paintTextBox(ctx, W, 0.032 * H, tr.text, tx0, ty0, tx1, 0.94 * H);
    }
  }

  return canvas.toDataURL("image/jpeg", 0.92);
}

// Game-aid helper cards (The Monarch, City's Blessing…): a black rounded
// title bar with a freeform text panel below it, at a different height on
// each card — every known helper has its own calibrated regions (fractions
// of the card height, calibrated on the newest printing, which is the one
// selected by default). `box: null` = full-art helper, name bar only.
// Official localized names for the game-aid helpers — fixed game
// vocabulary, so machine translation (which can drift) is never used.
const HELPER_NAMES = {
  "City's Blessing": { fr: "Agrément de la cité", de: "Segen der Stadt",
    es: "El beneplácito de la ciudad", it: "Benedizione della città",
    pt: "Bênção da cidade", ja: "都市の承認" },
  "The Monarch": { fr: "Le monarque", de: "Der Monarch", es: "El monarca",
    it: "Il monarca", pt: "O monarca", ja: "統治者" },
  "The Initiative": { fr: "L'initiative", de: "Die Initiative",
    es: "La iniciativa", it: "L'iniziativa", pt: "A iniciativa",
    ja: "イニシアチブ" },
  "Energy Reserve": { fr: "Réserve d'énergie", de: "Energiereserve",
    es: "Reserva de energía", it: "Riserva di energia",
    pt: "Reserva de energia" },
  "The Ring": { fr: "l'Anneau", de: "Der Ring", es: "El Anillo",
    it: "L'Anello", pt: "O Anel", ja: "指輪" },
  "The Ring Tempts You": { fr: "l'Anneau vous tente" },
};

const HELPER_GEOM = {
  "The Monarch":         { bar: [0.569, 0.621], box: [0.628, 0.922] },
  "City's Blessing":     { bar: [0.680, 0.732], box: null }, // flavor only: kept as printed
  "The Initiative":      { bar: [0.569, 0.621], box: [0.628, 0.922] },
  "Start Your Engines!": { bar: [0.674, 0.730], box: [0.737, 0.922] },
  "Max Speed":           { bar: [0.056, 0.107], box: null },
  "Energy Reserve":      { bar: [0.056, 0.107], box: null },
  // The Ring emblem (LTR): title bar over the art, then one box for its 4
  // abilities. The reminder back ("The Ring Tempts You") is all text (no
  // art), so one box covers its reminder + clarifications.
  "The Ring":            { bar: [0.406, 0.476], box: [0.478, 0.936] },
  "The Ring Tempts You": { bar: [0.050, 0.132], box: [0.130, 0.918] },
};

function drawHelperOverlay(bitmap, tr, geom) {
  const W = bitmap.width, H = bitmap.height;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);

  if (tr.name) {
    paintBarText(ctx, W, tr.name, 0.085 * W, geom.bar[0] * H, 0.915 * W, geom.bar[1] * H, "bold ", true);
  }
  if (tr.text && geom.box) {
    paintTextBox(ctx, W, 0.030 * H, tr.text, 0.08 * W, geom.box[0] * H, 0.92 * W, geom.box[1] * H);
  }

  return canvas.toDataURL("image/jpeg", 0.92);
}

function bitmapToDataUrl(bitmap) {
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width; canvas.height = bitmap.height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  return canvas.toDataURL("image/jpeg", 0.92);
}

/* ------------------------------------------------------------
 * Card pipeline: english card + language -> entry with images
 * ---------------------------------------------------------- */

// Layouts whose frame geometry supports the translation overlay: standard
// frames, split cards (drawn rotated with per-half regions), adventures
// (two-column text area), sagas (left text column + bottom type bar) and
// tokens/emblems (M15 token frame). Others (flip, class…) keep the English scan.
const TOKEN_LAYOUTS = new Set(["token", "double_faced_token", "emblem"]);
const OVERLAY_LAYOUTS = new Set(["normal", "transform", "modal_dfc", "meld", "split", "adventure",
  "saga", ...TOKEN_LAYOUTS]);

async function buildCardEntry(englishCard, lang, loc, eng, prefPrint, versionMode = "language",
  setPrefs = {}) {
  const langPrints = lang === "en" ? [] : (loc?.prints || []);
  const engPrints = eng?.prints?.length ? eng.prints : [englishCard];

  // The version picker offers the chosen language's printings AND the English
  // ones (translated on the fly), oldest release first.
  const prints = [...langPrints, ...engPrints]
    .sort((a, b) => (a.released_at || "").localeCompare(b.released_at || ""));

  // Default print selection. The user's preferred versions come first
  // (setPrefs.criteria, see preferredPrint): a printing of that kind, in the
  // chosen language if there is one, else in English. Then, with a deck-page
  // printing (Archidekt, CubeCobra, a precon, or a pasted Moxfield / Arena
  // export):
  // - "language" mode: that printing in the chosen language, else any print
  //   in the chosen language, else that printing in English (overlay).
  // - "source" mode: that printing in the chosen language (same artwork),
  //   else that printing in English (overlay).
  // Then the deck's own sets (setPrefs.last: a precon's set and token set,
  // which its tokens are looked up in). Without any of these: best print in
  // the language, else English.
  const bestOf = (pool) => pool.slice().sort((a, b) => printScore(a) - printScore(b))[0];
  const inSets = (codes) => {
    for (const code of codes || []) {
      const hit = bestOf(prints.filter((p) => p.set === code && p.lang === lang)) ||
        bestOf(prints.filter((p) => p.set === code && p.lang === "en"));
      if (hit) return hit;
    }
    return null;
  };
  let best = preferredPrint(englishCard, prints, lang, setPrefs, bestOf, inSets);
  if (!best && prefPrint) {
    const match = (p, l) =>
      p.set === prefPrint.set && p.collector_number === prefPrint.cn && p.lang === l;
    best = prints.find((p) => match(p, lang));
    if (!best && versionMode === "language" && langPrints.length) {
      best = bestOf(langPrints);
    }
    if (!best) best = prints.find((p) => match(p, "en"));
  }
  if (!best) best = inSets(setPrefs.last);
  if (!best) {
    let pool = langPrints.length ? langPrints : engPrints;
    if (TOKEN_LAYOUTS.has(englishCard.layout)) {
      // The token overlay geometry is calibrated on the M15 token frame
      const modern = pool.filter((p) => p.frame === "2015");
      if (modern.length) pool = modern;
    }
    best = bestOf(pool);
  }

  const entry = {
    lang, english: englishCard, loc,
    prints, printIndex: Math.max(0, prints.indexOf(best)),
    overlayTexts: null, usedMT: false,
    rotated: englishCard.layout === "split",
  };
  entry.faces = await buildFaces(entry);
  entry.status = computeStatus(entry);
  const faceName = (i) => loc?.fields?.[i]?.name || entry.overlayTexts?.[i]?.name ||
    langPrints[0]?.card_faces?.[i]?.printed_name || null;
  if (englishCard.card_faces?.length === 2 && faceName(0) && faceName(1)) {
    entry.printedName = `${faceName(0)} // ${faceName(1)}`;
  } else {
    entry.printedName = faceName(0) || langPrints[0]?.printed_name || englishCard.name;
  }
  return entry;
}

// The printing asked for by the "Preferred versions" criteria, tried in the
// user's order (the first one the card has a printing for wins), or null
// when it has none of them (it then gets the fallback choice). Tokens
// only follow specific sets: their translation overlay is calibrated on the
// modern token frame.
// - oldframe: 1993 / 1997 frames (original cards and retro-frame reprints)
// - fullart: full-art or borderless printings
// - altart: an illustration other than the card's usual one (the one most
//   of its printings use)
// - first / recent: its first / latest paper printing
// - set:<code>: its printing in that set
const OLD_FRAMES = new Set(["1993", "1997"]);
function preferredPrint(englishCard, prints, lang, setPrefs, bestOf, inSets) {
  for (const mode of setPrefs.criteria || []) {
    const hit = criterionPrint(mode, englishCard, prints, lang, setPrefs, bestOf, inSets);
    if (hit) return hit;
  }
  return null;
}

function criterionPrint(mode, englishCard, prints, lang, setPrefs, bestOf, inSets) {
  if (mode.startsWith("set:")) return inSets([mode.slice(4)]);
  if (TOKEN_LAYOUTS.has(englishCard.layout) || !prints.length) return null;
  const inLangFirst = (pool) =>
    bestOf(pool.filter((p) => p.lang === lang)) || bestOf(pool.filter((p) => p.lang === "en")) || null;
  const art = (p) => p.illustration_id || p.card_faces?.[0]?.illustration_id || null;
  switch (mode) {
    case "oldframe":
      return inLangFirst(prints.filter((p) => OLD_FRAMES.has(p.frame)));
    case "fullart":
      return inLangFirst(prints.filter((p) => p.full_art || p.border_color === "borderless"));
    case "altart": {
      const uses = new Map(); // illustration -> distinct printings using it
      for (const p of prints) {
        const id = art(p);
        if (!id) continue;
        if (!uses.has(id)) uses.set(id, new Set());
        uses.get(id).add(`${p.set}|${p.collector_number}`);
      }
      if (uses.size < 2) return null;
      const usual = [...uses].sort((a, b) => b[1].size - a[1].size)[0][0];
      return inLangFirst(prints.filter((p) => art(p) && art(p) !== usual));
    }
    case "first":
    case "recent": {
      const today = new Date().toISOString().slice(0, 10);
      const dated = prints.filter((p) => p.released_at && p.released_at <= today);
      if (!dated.length) return null;
      const date = dated.map((p) => p.released_at).sort()[mode === "first" ? 0 : dated.length - 1];
      // That exact printing (a set like Secret Lair spans many dates), in the
      // chosen language when it was printed in it
      const target = bestOf(dated.filter((p) => p.released_at === date));
      return prints.find((p) => p.set === target.set &&
        p.collector_number === target.collector_number && p.lang === lang) || target;
    }
    default:
      return null;
  }
}

// Whether the selected print could take a translation overlay (regardless
// of the user's "keep English" choice). Dungeons are maps with no frame to
// paint on; game-aid helpers (type "Card") are freeform panels, translated
// only when their layout is known (HELPER_GEOM), like The Monarch or
// City's Blessing — others (Storm Counter…) keep their English scan.
function overlayableFace(face) {
  const t = face.type_line || "";
  if (/\bDungeon\b/.test(t)) return false;
  if (/^Card\b/.test(t)) return !!HELPER_GEOM[face.name];
  return true;
}

function printTranslatable(entry, print = entry.prints[entry.printIndex]) {
  const faces = entry.english.card_faces?.length ? entry.english.card_faces : [entry.english];
  return entry.lang !== "en" && (print.lang !== entry.lang || print._badScan) &&
    OVERLAY_LAYOUTS.has(entry.english.layout) && faces.some(overlayableFace);
}

function printNeedsOverlay(entry) {
  return printTranslatable(entry) && !entry.forceEnglish;
}

function computeStatus(entry, print = entry.prints[entry.printIndex]) {
  if (entry.lang === "en" || (print.lang === entry.lang && !print._badScan)) return "localized";
  if (entry.forceEnglish) return "english";
  if (entry.overlayTexts) return entry.usedMT ? "mt" : "overlay";
  return "english";
}

// T or MT: whether translating this card would need machine translation,
// found by a dry run of resolveTranslations (nothing machine-translated).
async function dryRunStatus(englishCard, lang, loc) {
  const { usedMT } = await resolveTranslations(englishCard, lang, loc, { dryRun: true });
  return usedMT ? "mt" : "overlay";
}

// Badge `print` would get if picked in the version picker: a status, or a
// promise of one. The translation is per card, shared by all its English
// prints — until it has been resolved, a dry run tells T from MT.
function predictStatus(entry, print) {
  if (!printTranslatable(entry, print) || entry.forceEnglish || entry.overlayTexts) {
    return computeStatus(entry, print);
  }
  entry._overlayStatus ||= dryRunStatus(entry.english, entry.lang, entry.loc);
  return entry._overlayStatus;
}

// Same for a token in the token picker: ✓ when it has a printing in the
// chosen language (`loc`, from findLocalizedBatch), else T / MT / EN.
async function predictTokenStatus(card, lang, loc) {
  if (lang === "en" || loc?.prints?.length) return "localized";
  const faces = card.card_faces?.length ? card.card_faces : [card];
  if (!OVERLAY_LAYOUTS.has(card.layout) || !faces.some(overlayableFace)) return "english";
  return dryRunStatus(card, lang, loc);
}

// Render the faces of the currently selected printing (also used when the
// user picks another printing in the version picker). Translations are resolved
// lazily, the first time an English print needs the overlay.
// Scryfall sometimes attaches the English scan to a localized print (e.g.
// several ECL French cards). Detect it by comparing the localized scan with
// the English scan of the SAME printing (same artwork): a wrongly-attached
// image is pixel-identical, so both the name bar AND the text box match. We
// require BOTH to match so a genuine localized scan whose text box happens
// to look similar (e.g. a basic land, all art and no rules text) is not
// flagged — its name bar still differs ("Île" vs "Island").
function regionDiff(bmpA, bmpB, [rx, ry, rw, rh]) {
  const W = 64, H = 32;
  const sample = (bmp) => {
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const ctx = c.getContext("2d");
    ctx.drawImage(bmp,
      rx * bmp.width, ry * bmp.height, rw * bmp.width, rh * bmp.height,
      0, 0, W, H);
    return ctx.getImageData(0, 0, W, H).data;
  };
  const da = sample(bmpA), db = sample(bmpB);
  let sum = 0;
  for (let i = 0; i < da.length; i += 4) {
    const la = 0.299 * da[i] + 0.587 * da[i + 1] + 0.114 * da[i + 2];
    const lb = 0.299 * db[i] + 0.587 * db[i + 1] + 0.114 * db[i + 2];
    sum += Math.abs(la - lb);
  }
  return sum / (W * H);
}

async function isEnglishScan(entry, print) {
  try {
    const eng = entry.prints.find((p) => p.lang === "en" &&
      p.set === print.set && p.collector_number === print.collector_number);
    if (!eng) return false;
    const urlA = faceImageUrls(print)[0], urlB = faceImageUrls(eng)[0];
    if (!urlA || !urlB) return false;
    const [a, b] = await Promise.all([loadImage(urlA), loadImage(urlB)]);
    const nameDiff = regionDiff(a, b, [0.08, 0.045, 0.62, 0.055]); // title bar (left of mana)
    const textDiff = regionDiff(a, b, [0.10, 0.62, 0.80, 0.28]);   // text box
    a.close?.(); b.close?.();
    return nameDiff < 6 && textDiff < 8;
  } catch {
    return false; // if in doubt, trust the scan
  }
}

async function buildFaces(entry) {
  const print = entry.prints[entry.printIndex];
  const urls = faceImageUrls(print);
  if (urls.length === 0) throw new Error(`No image available for ${print.name}`);
  const printFaces = print.card_faces?.length ? print.card_faces : [print];

  // Only a low-resolution scan exists for this print: its faces get the
  // upscale + sharpen treatment (see loadFaceImage), flagged by the HD badge.
  entry.lowResScan = !!print.image_status && print.image_status !== "highres_scan";

  // Verify (once per print) that a localized scan really is localized
  if (entry.lang !== "en" && print.lang === entry.lang &&
      print._badScan === undefined && OVERLAY_LAYOUTS.has(entry.english.layout)) {
    print._badScan = await isEnglishScan(entry, print);
  }

  const needsOverlay = printNeedsOverlay(entry);
  if (needsOverlay && !entry.overlayTexts) {
    const { texts, usedMT } = await resolveTranslations(entry.english, entry.lang, entry.loc);
    entry.overlayTexts = texts;
    entry.usedMT = usedMT;
  }
  if (needsOverlay) await preloadSymbols(entry.overlayTexts);
  entry.editRegions = []; // per face, filled while painting (see logRegion)

  // Split cards: rotate the scan 90° clockwise so both halves read
  // horizontally (displayed landscape; rotated back at PDF time).
  if (entry.rotated) {
    const bitmap = await loadFaceImage(entry, urls[0]);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.height;
    canvas.height = bitmap.width;
    const ctx = canvas.getContext("2d");
    ctx.save();
    ctx.translate(canvas.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(bitmap, 0, 0);
    ctx.restore();
    bitmap.close?.();
    if (needsOverlay && entry.overlayTexts) {
      regionLog = [];
      drawSplitOverlay(ctx, canvas.width, canvas.height, entry.overlayTexts,
        entry.english.card_faces || [], print.frame);
      entry.editRegions = [regionLog];
      regionLog = null;
    }
    return [canvas.toDataURL("image/jpeg", 0.92)];
  }

  // Adventure cards: one image, two faces (creature + adventure column)
  if (entry.english.layout === "adventure" && needsOverlay && entry.overlayTexts) {
    const engFaces = entry.english.card_faces || [];
    await preloadSymbols([{ text: engFaces[1]?.mana_cost || "" }]);
    const bitmap = await loadFaceImage(entry, urls[0]);
    const hasPT = engFaces[0]?.power != null;
    regionLog = [];
    const face = drawAdventureOverlay(bitmap, entry.overlayTexts, engFaces, hasPT);
    entry.editRegions = [regionLog];
    regionLog = null;
    bitmap.close?.();
    return [face];
  }

  const engFaces = entry.english.card_faces?.length ? entry.english.card_faces : [entry.english];
  const faces = [];
  for (let i = 0; i < urls.length; i++) {
    const bitmap = await loadFaceImage(entry, urls[i]);
    const tr = needsOverlay ? entry.overlayTexts?.[i] : null;
    regionLog = [];
    if (tr && (tr.name || tr.type || tr.text)) {
      const mana = (printFaces[i]?.mana_cost || "").match(/{[^}]+}/g)?.length || 0;
      const hasPT = engFaces[i]?.power != null;
      const typeLine = engFaces[i]?.type_line || "";
      if (TOKEN_LAYOUTS.has(entry.english.layout)) {
        const engFace = engFaces[i] || entry.english;
        const geom = HELPER_GEOM[engFace.name];
        if (!overlayableFace(engFace)) {
          faces.push(bitmapToDataUrl(bitmap)); // dungeon map / unknown helper panel
        } else if (geom) {
          faces.push(drawHelperOverlay(bitmap, tr, geom));
        } else {
          faces.push(drawTokenOverlay(bitmap, tr, hasPT, !engFace.oracle_text));
        }
      } else if (entry.english.layout === "saga") {
        faces.push(drawSagaOverlay(bitmap, tr, mana));
      } else {
        const isPW = /planeswalker/i.test(typeLine);
        // Ability-row count sets where the type line sits (more rows → smaller
        // art window → higher type line).
        const pwRows = isPW
          ? (engFaces[i]?.oracle_text || "").split("\n").filter((s) => s.trim()).length
          : 0;
        faces.push(drawWithOverlay(bitmap, tr, mana, hasPT, print.frame, isPW, pwRows));
      }
    } else {
      faces.push(bitmapToDataUrl(bitmap));
    }
    entry.editRegions.push(regionLog);
    regionLog = null;
    bitmap.close?.();
  }
  return faces;
}

/* ------------------------------------------------------------
 * Main "Load Cards" flow
 * ---------------------------------------------------------- */

let failedEntries = []; // entries that failed in the last load, for the retry button
let currentLang = "en";
// What a bulk edit needs from the loaded deck: how it is ordered, its own
// sets (a precon's) and the entries its board options left out
let deckState = { sortByType: false, sets: [], extra: [] };
let editMode = false; // a list is loaded: the options edit it as a whole
// Preferred versions the list was built with (snapshot of the controls taken
// by Load / Update): retries and cards added with "+" follow the same rules
// even if the controls were changed since without updating the list.
// Also the language, translator and tokens choice, to tell what an update
// changes.
let pageRules = { criteria: [], fallback: "language", lang: "en", translator: "",
  tokens: false, sideboard: true, maybeboard: false };
const currentRules = () => ({ criteria: [...versionCriteria], fallback: fallbackPref(),
  lang: $("language").value, translator: $("translator").value, tokens: $("include-tokens").checked,
  sideboard: $("include-sideboard").checked, maybeboard: $("include-maybeboard").checked });
// The "Also include" choices: changing only these needs no rebuild
const INCLUDES = ["tokens", "sideboard", "maybeboard"];
const takePageRules = () => { pageRules = currentRules(); };

// Deck-page display order: commanders first, then type groups as shown on
// Moxfield, alphabetical within each group.
const SECTION_RANK = { commander: 0, mainboard: 1, sideboard: 2, maybeboard: 3, tokens: 4 };

function typeRank(card) {
  const tl = (card?.type_line || "").split("//")[0].toLowerCase();
  if (tl.includes("creature")) return 0;
  if (tl.includes("land")) return 7;
  if (tl.includes("planeswalker")) return 1;
  if (tl.includes("instant")) return 2;
  if (tl.includes("sorcery")) return 3;
  if (tl.includes("artifact")) return 4;
  if (tl.includes("enchantment")) return 5;
  if (tl.includes("battle")) return 6;
  return 8;
}

// Resolve and build the given entries, appending successes to `cards`.
// Entries may carry a pre-resolved Scryfall card object in `card` (used for
// tokens, which cannot be resolved by name — a token often shares its name
// with a real card). Returns the entries that could not be loaded.
// `deckSets`: sets the deck itself comes from (a precon's), tried after the
// user's preferred sets and each card's own printing.
async function loadEntries(entries, lang, sortByType = false, deckSets = []) {
  setStatus(t("status.resolving", { n: entries.length }), 0.02);
  const uniqueNames = [...new Set(entries.filter((e) => !e.card).map((e) => e.name))];
  const { found } = uniqueNames.length ? await resolveCards(uniqueNames) : { found: new Map() };
  const cardOf = (e) => e.card || found.get(e.name.toLowerCase());

  if (sortByType) {
    entries = entries.slice().sort((a, b) =>
      ((SECTION_RANK[a.section] ?? 1) - (SECTION_RANK[b.section] ?? 1)) ||
      (typeRank(cardOf(a)) - typeRank(cardOf(b))) ||
      a.name.localeCompare(b.name));
  }

  const oracleIds = [...new Set(
    entries.map((e) => cardOf(e)?.oracle_id).filter(Boolean)
  )];

  let localizedMap = new Map();
  if (lang !== "en") {
    setStatus(t("status.lookuplang", { lang: cardLangName() }), 0.06);
    localizedMap = await findLocalizedBatch(oracleIds, lang);
  }

  // English print lists are always fetched: they fill the version picker
  // (translated on the fly when selected) and are the display fallback for
  // cards without a usable localized scan.
  setStatus(t("status.lookup"), 0.09);
  const englishMap = await findLocalizedBatch(oracleIds, "en");

  const setPrefs = { criteria: pageRules.criteria, last: deckSets };
  const versionMode = pageRules.fallback;
  const total = entries.length;
  let done = 0;
  const failed = [];

  for (const entry of entries) {
    done++;
    setStatus(t("status.images", { done, total, name: entry.name }), 0.12 + 0.88 * (done / total));
    const englishCard = cardOf(entry);
    if (!englishCard) { failed.push(entry); continue; }
    try {
      const built = await buildCardEntry(englishCard, lang,
        localizedMap.get(englishCard.oracle_id), englishMap.get(englishCard.oracle_id),
        entry.print, versionMode, setPrefs);
      cards.push({ name: entry.name, qty: entry.qty, section: entry.section,
        helper: entry.helper, manual: entry.manual, deckToken: entry.deckToken,
        deckPrint: entry.print, ...built });
    } catch (e) {
      console.error(`Failed to build ${entry.name}:`, e);
      failed.push(entry);
    }
    await sleep(60); // images come from Scryfall's CDN, which is not rate-limited
  }
  return failed;
}

// Which token/emblem printing id (as referenced in `all_parts`) belongs to
// which token oracle_id — filled by collectTokenEntries, used to detect
// tokens whose last producing card was removed.
const tokenPartOracle = new Map();

// Cards whose rules reference a shared game aid come with the matching
// helper card(s) when tokens are included. Helpers are exact Scryfall card
// names ("Card" / "Dungeon" type game aids, e.g. The Monarch, dungeons).
const MECHANIC_HELPERS = [
  { key: "ascend", test: (c) => (c.keywords || []).includes("Ascend"),
    helpers: ["City's Blessing"] },
  { key: "monarch", test: (c) => /becomes? the monarch/i.test(oracleTextOf(c)),
    helpers: ["The Monarch"] },
  { key: "dungeon", test: (c) => /venture into the dungeon/i.test(oracleTextOf(c)),
    helpers: ["Lost Mine of Phandelver", "Dungeon of the Mad Mage", "Tomb of Annihilation"] },
  { key: "initiative", test: (c) => /takes? the initiative|venture into undercity/i.test(oracleTextOf(c)),
    helpers: ["Undercity // The Initiative"] },
  { key: "engines", test: (c) => /start your engines/i.test(oracleTextOf(c)),
    helpers: ["Start Your Engines! // Max Speed"] },
  { key: "energy", test: (c) => oracleTextOf(c).includes("{E}"),
    helpers: ["Energy Reserve"] },
  { key: "storm", test: (c) => (c.keywords || []).includes("Storm"),
    helpers: ["Storm Counter"] },
];

function oracleTextOf(c) {
  const faces = c.card_faces?.length ? c.card_faces : [c];
  return faces.map((f) => f.oracle_text || "").join("\n");
}

const helperCardCache = new Map();
async function fetchHelperCard(name) {
  if (helperCardCache.has(name)) return helperCardCache.get(name);
  let card = null;
  try {
    const resp = await fetchRetry(`${SCRYFALL}/cards/named?exact=${encodeURIComponent(name)}`);
    if (resp.ok) card = await resp.json();
  } catch (e) {
    console.warn(`Helper card "${name}" could not be fetched:`, e);
  }
  helperCardCache.set(name, card);
  await sleep(100);
  return card;
}

// Tokens (and emblems) that the given English cards can create, as
// loadEntries entries. Scryfall lists them in each card's `all_parts`:
// tokens have component "token"; emblems are "combo_piece" with an Emblem
// type line (the card itself is also listed and must be skipped). Different
// cards reference different printings of the same token, so dedupe by
// oracle_id — including against tokens already in the grid.
async function collectTokenEntries(englishCards) {
  const partIds = new Set();
  const collectParts = (card) => {
    for (const part of card?.all_parts || []) {
      if (part.id === card.id) continue;
      if (part.component === "token" || (part.type_line || "").startsWith("Emblem")) {
        partIds.add(part.id);
      }
    }
  };
  englishCards.forEach(collectParts);

  // Mechanic helper cards (monarch, dungeons, energy reserve…)
  const helpers = [];
  for (const rule of MECHANIC_HELPERS) {
    if (!englishCards.some((c) => rule.test(c))) continue;
    for (const name of rule.helpers) {
      const card = await fetchHelperCard(name);
      if (card) helpers.push({ card, rule: rule.key });
    }
  }
  // Tokens the helper cards themselves create (e.g. dungeon room rewards)
  helpers.forEach((h) => collectParts(h.card));

  if (partIds.size === 0 && helpers.length === 0) return [];

  setStatus(t("status.tokens", { n: partIds.size + helpers.length }), 0.02);
  const tokens = [];
  const idList = [...partIds];
  for (let i = 0; i < idList.length; i += 75) {
    const chunk = idList.slice(i, i + 75);
    const resp = await fetchRetry(`${SCRYFALL}/cards/collection`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: chunk.map((id) => ({ id })) }),
    });
    if (!resp.ok) throw new Error(`Scryfall error (HTTP ${resp.status})`);
    tokens.push(...((await resp.json()).data || []));
    await sleep(100);
  }

  const already = new Set(cards.map((c) => c.english.oracle_id));
  const byOracle = new Map();
  for (const h of helpers) {
    if (!already.has(h.card.oracle_id) && !byOracle.has(h.card.oracle_id)) {
      byOracle.set(h.card.oracle_id, { card: h.card, helper: h.rule });
    }
  }
  for (const t of tokens) {
    tokenPartOracle.set(t.id, t.oracle_id);
    if (!already.has(t.oracle_id) && !byOracle.has(t.oracle_id)) byOracle.set(t.oracle_id, { card: t });
  }
  return [...byOracle.values()]
    .sort((a, b) => a.card.name.localeCompare(b.card.name) || typeRank(a.card) - typeRank(b.card))
    .map(({ card, helper }) => ({ name: card.name, qty: 1, section: "tokens", card, helper }));
}

// Drop token-category entries whose producing cards have all been removed.
// Matching goes through tokenPartOracle (all_parts holds printing ids, the
// grid holds oracles); parts never seen by collectTokenEntries fall back to
// a name match — over-keeping is safer than wrongly removing. Mechanic
// helper cards stay as long as one remaining card matches their rule, and
// tokens created by surviving helpers (dungeon room rewards) stay with them.
// Tokens added by hand (`manual`) are never dropped.
function pruneOrphanTokens() {
  const tokenEntries = cards.filter((c) => c.section === "tokens");
  if (!tokenEntries.length) return;
  const regular = cards.filter((c) => c.section !== "tokens");
  const wantedOracles = new Set();
  const wantedNames = new Set();
  const addParts = (card) => {
    for (const part of card.all_parts || []) {
      if (part.id === card.id) continue;
      if (part.component === "token" || (part.type_line || "").startsWith("Emblem")) {
        const oid = tokenPartOracle.get(part.id);
        if (oid) wantedOracles.add(oid);
        else wantedNames.add(part.name);
      }
    }
  };
  regular.forEach((c) => addParts(c.english));
  const activeRules = new Set(MECHANIC_HELPERS
    .filter((r) => regular.some((c) => r.test(c.english)))
    .map((r) => r.key));
  const keep = (t) => t.manual ? true : t.helper
    ? activeRules.has(t.helper)
    : wantedOracles.has(t.english.oracle_id) || wantedNames.has(t.english.name);
  tokenEntries.filter(keep).forEach((t) => addParts(t.english));
  cards = cards.filter((c) => c.section !== "tokens" || keep(c));
}

function reportLoadResult() {
  renderGrid();
  if (editMode) updateOptionalControls();
  $("retry-btn").classList.toggle("hidden", failedEntries.length === 0);
  if (failedEntries.length > 0) {
    setStatus(t("status.donefailed", {
      n: failedEntries.length,
      list: failedEntries.map((e) => e.name).join(", "),
    }), 1, true);
  } else if (cards.length === 0) {
    setStatus(t("status.nocard"), 1, true);
  } else {
    hideStatus();
  }
}

async function onLoadCards() {
  const btn = $("load-btn");
  btn.disabled = true;
  $("retry-btn").classList.add("hidden");
  $("deck-section").classList.add("hidden");
  cards = [];
  failedEntries = [];

  try {
    setStatus(t("status.loadingdeck"), 0.02);
    const deck = await loadDecklist();
    // The preview's copy is good enough to start from, but a later reload
    // should see the deck page as it is then, not as it was when typed.
    deckCache = null;
    if (!deck) {
      // Nothing provided: offer to start an empty deck built card by card
      hideStatus();
      if (await askEmptyDeck()) {
        deckTitle = t("deck.custom");
        currentLang = $("language").value;
        takePageRules();
        emptyDeck = true;
        deckState = { sortByType: false, sets: [], extra: [] };
        renderGrid();
        setEditMode(true);
      }
      return;
    }
    emptyDeck = false;
    deckTitle = deck.title;

    const off = boardFilter();
    deckState = { sortByType: !!deck.sortByType, sets: deck.sets || [],
      extra: deck.entries.filter(off) };
    currentLang = $("language").value;
    takePageRules();
    failedEntries = await loadEntries(mergeEntries(deck.entries.filter((e) => !off(e))),
      currentLang, deckState.sortByType, deckState.sets);
    await loadDeckTokens();

    reportLoadResult();
    if (cards.length) setEditMode(true);
  } catch (e) {
    console.error(e);
    setStatus(t("status.error", { msg: e.message }), 1, true);
  } finally {
    btn.disabled = false;
  }
}

// Entries the board options leave out: the sideboard, the "Considering"
// board, and a precon's own tokens when tokens are excluded (tokens added by
// hand always stay)
function boardFilter() {
  const want = (id) => $(id).checked;
  const keep = { sideboard: want("include-sideboard"), maybeboard: want("include-maybeboard"),
    tokens: want("include-tokens") };
  return (e) => e.section === "tokens" ? !!e.deckToken && !keep.tokens
    : (e.section === "sideboard" || e.section === "maybeboard") && !keep[e.section];
}

// Merge duplicates by name across all boards: a card can appear in both the
// main deck and the sideboard — print the total number of copies.
function mergeEntries(entries) {
  const merged = new Map();
  for (const e of entries) {
    const key = `${e.section === "tokens" ? "token" : "card"}|${e.name.toLowerCase()}`;
    if (merged.has(key)) merged.get(key).qty += e.qty;
    else merged.set(key, { ...e });
  }
  return [...merged.values()];
}

// Tokens, emblems and game aids created by the cards in the list, when
// tokens are included
async function loadDeckTokens() {
  if (!pageRules.tokens) return;
  const tokenEntries = await collectTokenEntries(cards.map((c) => c.english));
  if (tokenEntries.length) {
    failedEntries.push(...await loadEntries(tokenEntries, currentLang, false, deckState.sets));
  }
}

// Bulk edit: the loaded list is built again with the current options
// (language, translator, preferred versions, boards, tokens). It starts from
// the list as it is now — cards added, removed or recounted by hand are
// kept — with each card's deck-page printing; boards switched off move to
// deckState.extra and come back from there when switched on again. Tokens
// found from the cards are collected again; tokens added by hand stay.
async function onApplyBulk() {
  const btn = $("load-btn");
  btn.disabled = true;
  $("retry-btn").classList.add("hidden");
  try {
    const next = currentRules();
    const rest = (r) => JSON.stringify({ ...r, tokens: 0, sideboard: 0, maybeboard: 0 });
    if (INCLUDES.some((k) => next[k] !== pageRules[k]) && rest(next) === rest(pageRules)) {
      await applyIncludes(next);
      return;
    }
    const current = cards
      .filter((c) => c.section !== "tokens" || c.manual)
      .map((c) => ({ name: c.name, qty: c.qty, section: c.section, card: c.english,
        print: c.deckPrint, helper: c.helper, manual: c.manual, deckToken: c.deckToken }))
      .concat(failedEntries);
    const off = boardFilter();
    const back = deckState.extra.filter((e) => !off(e));
    deckState.extra = [...deckState.extra.filter(off), ...current.filter(off)];
    const entries = mergeEntries([...current.filter((e) => !off(e)), ...back]);

    $("deck-section").classList.add("hidden");
    cards = [];
    failedEntries = [];
    currentLang = $("language").value;
    takePageRules();
    // Cards stay in the order they had on the page (cards added with "+"
    // included), rather than being sorted by type again
    failedEntries = await loadEntries(entries, currentLang, false, deckState.sets);
    await loadDeckTokens();
    reportLoadResult();
  } catch (e) {
    console.error(e);
    setStatus(t("status.error", { msg: e.message }), 1, true);
  } finally {
    btn.disabled = false;
  }
}

// A card of the list back to a decklist entry (kept aside in deckState.extra
// while its board is left out)
const cardToEntry = (c) => ({ name: c.name, qty: c.qty, section: c.section, card: c.english,
  print: c.deckPrint, helper: c.helper, manual: c.manual, deckToken: c.deckToken });

// Only the "Also include" choices changed: the rest of the list stays as it
// is (versions and texts picked by hand included).
// - A board switched off (sideboard, "Considering") goes to deckState.extra;
//   switched on, it comes back from there, after the main deck.
// - Tokens switched on: the deck's own tokens (a precon's) come back and the
//   missing ones are collected; switched off, the tokens found from the cards
//   go (a precon's own wait in deckState.extra), those added by hand stay.
// With tokens included, cards coming back bring their tokens, and tokens of
// cards that left are dropped.
async function applyIncludes(next) {
  const prev = pageRules;
  pageRules = { ...pageRules, tokens: next.tokens, sideboard: next.sideboard, maybeboard: next.maybeboard };
  const leaving = (c) =>
    ((c.section === "sideboard" || c.section === "maybeboard") && prev[c.section] && !next[c.section]) ||
    (c.section === "tokens" && prev.tokens && !next.tokens && (!c.manual || c.deckToken));
  const boardLeft = cards.some((c) => c.section !== "tokens" && leaving(c));
  deckState.extra.push(...cards.filter((c) => leaving(c) && (c.section !== "tokens" || c.deckToken))
    .map(cardToEntry));
  cards = cards.filter((c) => !leaving(c));

  const returning = (e) => next[e.section] && !prev[e.section];
  const back = deckState.extra.filter(returning);
  deckState.extra = deckState.extra.filter((e) => !returning(e));
  if (back.length) {
    failedEntries.push(...await loadEntries(back, currentLang, false, deckState.sets));
    // Tokens stay last, so the grid and the PDF keep the same order
    cards = [...cards.filter((c) => c.section !== "tokens"), ...cards.filter((c) => c.section === "tokens")];
  }
  if (next.tokens) {
    if (boardLeft) pruneOrphanTokens();
    await loadDeckTokens();
  }
  reportLoadResult();
}

// The boards of the loaded list (on the page or left aside), for the edit
// box's checkboxes
function loadedBoards() {
  const has = (section) => cards.some((c) => c.section === section) ||
    deckState.extra.some((e) => e.section === section) ||
    failedEntries.some((e) => e.section === section);
  return { sideboard: has("sideboard"), maybeboard: has("maybeboard") };
}

// Start page (choose a source, load) vs. bulk edit of the loaded list: the
// source is hidden and the options and button act on the list instead.
function setEditMode(on) {
  editMode = on;
  // A loaded deck switches the page to two columns (boxes left, cards right)
  document.querySelector("main").classList.toggle("loaded", on);
  $("source-row").classList.toggle("hidden", on);
  const title = $("controls-title");
  title.dataset.i18n = on ? "bulk.title" : "controls.title";
  title.textContent = t(title.dataset.i18n);
  title.classList.toggle("editing", on);
  const btn = $("load-btn");
  btn.dataset.i18n = on ? "btn.apply" : "btn.load";
  btn.textContent = t(btn.dataset.i18n);
  updateOptionalControls();
}

// The site title leads back to the start page (after confirming, since the
// loaded list is dropped; what was entered in the source tab stays).
async function goHome() {
  if (editMode) {
    const dlg = $("home-dialog");
    const ok = await new Promise((resolve) => {
      dlg.addEventListener("close", () => resolve(dlg.returnValue === "home"), { once: true });
      dlg.showModal();
    });
    if (!ok) return;
  }
  cards = [];
  failedEntries = [];
  emptyDeck = false;
  deckState = { sortByType: false, sets: [], extra: [] };
  $("deck-section").classList.add("hidden");
  $("retry-btn").classList.add("hidden");
  hideStatus();
  setEditMode(false);
  updateOptionalControls();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function onRetryFailed() {
  const btn = $("retry-btn");
  btn.disabled = true;
  $("load-btn").disabled = true;
  try {
    failedEntries = await loadEntries(failedEntries, currentLang);
    reportLoadResult();
  } catch (e) {
    console.error(e);
    setStatus(t("status.error", { msg: e.message }), 1, true);
  } finally {
    btn.disabled = false;
    $("load-btn").disabled = false;
  }
}

/* ------------------------------------------------------------
 * Grid rendering
 * ---------------------------------------------------------- */

const BADGES = {
  localized: { cls: "badge-localized", label: "✓", titleKey: "badge.localized" },
  overlay: { cls: "badge-overlay", label: "T", titleKey: "badge.overlay" },
  mt: { cls: "badge-mt", label: "MT", titleKey: "badge.mt" },
  english: { cls: "badge-english", label: "EN", titleKey: "badge.english" },
};

function renderGrid() {
  window.__cards__ = cards; // exposed for debugging / testing
  closeThumbPicker?.(); // its button is about to be replaced
  const grid = $("card-grid");
  grid.innerHTML = "";

  // Cards sit under a "Cards" heading; tokens get their own category at the
  // end. Each category ends with its own "+" tile: a card after the last
  // regular card, a token after the last token. The token category is shown
  // even when empty (tokens not included automatically), so tokens can
  // always be added by hand.
  const regular = cards.filter((c) => c.section !== "tokens");
  const tokens = cards.filter((c) => c.section === "tokens");
  const sectionLabel = (text) => {
    const label = document.createElement("div");
    label.className = "section-label";
    label.textContent = text;
    grid.appendChild(label);
  };
  sectionLabel(t("grid.cards"));
  for (const card of regular) {
    grid.appendChild(makeTile(card));
  }
  grid.appendChild(makeAddTile());
  sectionLabel(t("grid.tokens"));
  for (const card of tokens) {
    grid.appendChild(makeTile(card));
  }
  grid.appendChild(makeAddTile(true));

  updateDeckStats();
  $("deck-section").classList.toggle("hidden", cards.length === 0 && !emptyDeck);
}

// Cards / proxies / pages counters (pages named after the paper format). With the card backs option, every
// card is one proxy (a double-faced card gets its other face on the back)
// and each page of cards is followed by its page of backs.
function updateDeckStats() {
  const withBacks = $("print-backs").checked;
  const hasDfc = cards.some((c) => c.faces.length > 1);
  $("dfc-wrap").classList.toggle("hidden", !hasDfc);
  // Both faces of a double-faced card take two slots, unless the other face
  // goes on the back of the sheet
  const bothFaces = $("print-dfc").checked && !withBacks;
  const totalSlots = cards.reduce((s, c) => s + c.qty * (bothFaces ? c.faces.length : 1), 0);
  const pages = Math.ceil(totalSlots / 9) * (withBacks ? 2 : 1);
  $("deck-stats").textContent = t("grid.stats", {
    slots: totalSlots, pages,
    proxyword: plural("grid.proxy", totalSlots),
    pageword: plural("grid.page", pages, { format: paperFormat().label }),
  });
}

function updateBadge(badgeEl, card) {
  const badge = BADGES[card.status];
  badgeEl.className = `badge ${badge.cls}`;
  badgeEl.textContent = badge.label;
  badgeEl.title = t(badge.titleKey);
  if (printTranslatable(card)) {
    badgeEl.classList.add("badge-click");
    badgeEl.title = card.forceEnglish
      ? t("badge.translate")
      : t("badge.keepenglish", { title: t(badge.titleKey) });
  }
}

// Double-click on a translated card: edit its overlay texts in a dialog,
// then repaint the faces with the edited content.
async function openEditDialog(card, img, tile) {
  if (!printNeedsOverlay(card) || !card.overlayTexts) return false;
  const engFaces = card.english.card_faces?.length ? card.english.card_faces : [card.english];
  const wrap = $("edit-fields");
  wrap.innerHTML = "";
  const fields = card.overlayTexts.map((face, i) => {
    const engFace = engFaces[i] || card.english;
    // Offer only the fields the overlay actually paints on this face
    if (!overlayableFace(engFace)) return null; // dungeon map: nothing painted
    const isHelper = /^Card\b/.test(engFace.type_line || "");
    const geom = HELPER_GEOM[engFace.name];
    const showName = true;
    const showType = !isHelper; // helper panels have no type line
    const showText = isHelper
      ? !!(geom?.box && engFace.oracle_text)
      : !!(face.text || engFace.oracle_text); // e.g. no text field on vanilla tokens
    if (!showName && !showType && !showText) return null;

    const fs = document.createElement("fieldset");
    if (card.overlayTexts.length > 1) {
      const lg = document.createElement("legend");
      lg.textContent = engFace.name || t("edit.face", { n: i + 1 });
      fs.appendChild(lg);
    }
    const mkField = (label, value, isArea) => {
      const lab = document.createElement("label");
      lab.textContent = label;
      const el = document.createElement(isArea ? "textarea" : "input");
      if (isArea) el.rows = 4; else el.type = "text";
      el.value = value || "";
      lab.appendChild(el);
      fs.appendChild(lab);
      return el;
    };
    const name = showName ? mkField(t("edit.name"), face.name, false) : null;
    const type = showType ? mkField(t("edit.type"), face.type, false) : null;
    const text = showText ? mkField(t("edit.text"), face.text, true) : null;
    wrap.appendChild(fs);
    return { name, type, text };
  });
  if (fields.every((f) => !f)) return false;

  const dlg = $("edit-dialog");
  const saved = await new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "save"), { once: true });
    dlg.showModal();
  });
  if (!saved) return false;

  card.overlayTexts = card.overlayTexts.map((face, i) => {
    const f = fields[i];
    if (!f) return face;
    return {
      ...face,
      name: f.name ? (f.name.value.trim() || null) : face.name,
      type: f.type ? (f.type.value.trim() || null) : face.type,
      text: f.text ? (f.text.value.trim() || null) : face.text,
    };
  });
  img.style.opacity = "0.4";
  try {
    card.faces = await buildFaces(card);
    img.src = card.faces[0];
    const n0 = card.overlayTexts[0]?.name, n1 = card.overlayTexts[1]?.name;
    card.printedName = n0 && n1 ? `${n0} // ${n1}` : (n0 || card.printedName);
    const nameDiv = tile.querySelector(".card-name");
    if (nameDiv) nameDiv.textContent = card.printedName;
  } catch (e) {
    console.error(e);
    setStatus(t("status.updatefail", { name: card.name, msg: e.message }), null, true);
  }
  img.style.opacity = "";
  return true;
}

/* ------------------------------------------------------------
 * Thumbnail picker: a panel dropping down under its button, listing
 * card images to choose from (printings of a card, or the tokens
 * matching a name)
 * ---------------------------------------------------------- */

// Scryfall's small image (146 × 204) of a print, front face for DFCs
const thumbUrl = (p) => p.image_uris?.small || p.card_faces?.[0]?.image_uris?.small || "";

let closeThumbPicker = null; // closes the open panel, if any
let thumbPickerAnchor = null; // the button that opened it

// items: [{ thumb, lines: [caption lines], title, flagged, badge }], where
// badge is the status badge picking it would give (a BADGES key, or a
// promise of one, shown as "…" meanwhile). Resolves with the chosen index,
// or null when dismissed (Escape, click outside, ✕).
function openThumbPicker(anchor, items, { selected = -1, heading = "" } = {}) {
  // Clicking the button of the open panel again just closes it
  const toggledOff = thumbPickerAnchor === anchor;
  closeThumbPicker?.();
  if (toggledOff) return Promise.resolve(null);
  thumbPickerAnchor = anchor;
  return new Promise((resolve) => {
    const panel = document.createElement("div");
    panel.className = "thumb-picker";
    panel.setAttribute("role", "listbox");

    const head = document.createElement("div");
    head.className = "thumb-picker-head";
    const title = document.createElement("span");
    title.textContent = heading;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "dialog-close";
    close.textContent = "✕";
    close.title = t("dlg.close");
    close.setAttribute("aria-label", t("dlg.close"));
    head.append(title, close);

    const list = document.createElement("div");
    list.className = "thumb-picker-list";
    const buttons = items.map((item, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "thumb-item";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(i === selected));
      btn.classList.toggle("selected", i === selected);
      btn.classList.toggle("flagged", !!item.flagged);
      btn.title = item.title || "";
      const img = document.createElement("img");
      img.src = item.thumb;
      img.alt = item.title || "";
      img.loading = "lazy";
      const imgBox = document.createElement("div");
      imgBox.className = "thumb-img";
      imgBox.appendChild(img);
      btn.appendChild(imgBox);
      if (item.badge) {
        const badge = document.createElement("span");
        const show = (status) => {
          const b = BADGES[status];
          if (!b) { badge.remove(); return; }
          badge.className = `badge thumb-badge ${b.cls}`;
          badge.textContent = b.label;
          badge.title = t(b.titleKey);
        };
        if (typeof item.badge === "string") {
          show(item.badge);
        } else {
          badge.className = "badge thumb-badge badge-pending";
          badge.textContent = "…";
          item.badge.then(show, () => badge.remove());
        }
        imgBox.appendChild(badge);
      }
      for (const line of item.lines || []) {
        if (!line) continue;
        const cap = document.createElement("span");
        cap.className = "thumb-caption";
        cap.textContent = line;
        btn.appendChild(cap);
      }
      btn.addEventListener("click", () => done(i));
      list.appendChild(btn);
      return btn;
    });
    panel.append(head, list);
    document.body.appendChild(panel);

    // Under the button (above it when there is clearly more room there),
    // kept inside the viewport horizontally. Positioned in page coordinates
    // so it scrolls along with its card.
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const width = Math.min(440, vw - 32);
      panel.style.width = `${width}px`;
      const left = Math.max(16, Math.min(r.left, vw - width - 16));
      const below = window.innerHeight - r.bottom;
      const above = r.top;
      const up = below < 320 && above > below;
      panel.style.maxHeight = `${Math.max(220, Math.min(520, (up ? above : below) - 16))}px`;
      panel.style.left = `${left + window.scrollX}px`;
      panel.style.top = up
        ? `${r.top + window.scrollY - panel.offsetHeight - 6}px`
        : `${r.bottom + window.scrollY + 6}px`;
    };
    place();
    // A picker opened above its button must be re-placed once its height
    // is known (thumbnails load lazily but have a fixed aspect ratio).
    requestAnimationFrame(place);

    const onDocDown = (e) => {
      if (!panel.contains(e.target) && !anchor.contains(e.target)) done(null);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); done(null); return; }
      const k = buttons.indexOf(document.activeElement);
      if (k === -1) return;
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (step) {
        e.preventDefault();
        buttons[(k + step + buttons.length) % buttons.length].focus();
      }
    };
    // Follow layout changes (window resize, mobile keyboard closing…)
    const onResize = () => place();
    function done(result) {
      document.removeEventListener("pointerdown", onDocDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      panel.remove();
      closeThumbPicker = null;
      thumbPickerAnchor = null;
      if (result === null) anchor.focus?.();
      resolve(result);
    }
    close.addEventListener("click", () => done(null));
    document.addEventListener("pointerdown", onDocDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    closeThumbPicker = () => done(null);

    const current = buttons[selected] || buttons[0];
    current?.focus({ preventScroll: true });
    current?.scrollIntoView({ block: "nearest" });
  });
}

function makeTile(card) {
  const tile = document.createElement("div");
  tile.className = "card-tile";

  const badgeEl = document.createElement("span");
  updateBadge(badgeEl, card);
  badgeEl.addEventListener("click", async () => {
    if (!printTranslatable(card) || badgeEl.dataset.busy) return;
    badgeEl.dataset.busy = "1";
    card.forceEnglish = !card.forceEnglish;
    img.style.opacity = "0.4";
    try {
      card.faces = await buildFaces(card);
      face = Math.min(face, card.faces.length - 1); // keep the viewed side
      img.src = card.faces[face];
      card.status = computeStatus(card);
      updateBadge(badgeEl, card);
    } catch (e) {
      console.error(e);
      setStatus(t("status.updatefail", { name: card.name, msg: e.message }), null, true);
    }
    img.style.opacity = "";
    delete badgeEl.dataset.busy;
  });

  tile.classList.toggle("wide", !!card.rotated);

  // HD badge (top left): shown when the selected print only has a
  // low-resolution scan, which the app upscales and sharpens by default —
  // clicking toggles back to the original image.
  const resEl = document.createElement("span");
  resEl.className = "badge badge-res badge-click";
  const updateResBadge = () => {
    resEl.classList.toggle("hidden", !card.lowResScan);
    if (!card.lowResScan) return;
    if (card.useOriginalImage) {
      resEl.textContent = "LR";
      resEl.title = t("badge.lr");
    } else {
      resEl.textContent = "HD";
      resEl.title = t("badge.hd");
    }
  };
  updateResBadge();
  resEl.addEventListener("click", async () => {
    if (resEl.dataset.busy) return;
    resEl.dataset.busy = "1";
    card.useOriginalImage = !card.useOriginalImage;
    img.style.opacity = "0.4";
    try {
      card.faces = await buildFaces(card);
      // Keep the side the user is looking at — toggling resolution must not
      // flip a double-faced card back to its front.
      face = Math.min(face, card.faces.length - 1);
      img.src = card.faces[face];
    } catch (e) {
      console.error(e);
      setStatus(t("status.updatefail", { name: card.name, msg: e.message }), null, true);
    }
    updateResBadge();
    img.style.opacity = "";
    delete resEl.dataset.busy;
  });

  const imgWrap = document.createElement("div");
  imgWrap.className = "img-wrap";
  // Right-side control stack, top to bottom: version/status badge, HD badge,
  // then (for double-faced cards) the flip button last. A hidden HD badge
  // collapses out, so the flip button moves up to fill its slot.
  const badges = document.createElement("div");
  badges.className = "card-badges";
  badges.appendChild(badgeEl);
  badges.appendChild(resEl);
  imgWrap.appendChild(badges);
  const img = document.createElement("img");
  img.src = card.faces[0];
  img.alt = card.name;
  img.loading = "lazy";
  imgWrap.appendChild(img);

  // The repainted (parchment) areas are clickable to edit the translation:
  // pointer cursor when hovering one, click opens the dialog.
  let face = 0; // face currently displayed (flip button below)
  const hitRegion = (e) => {
    if (!printNeedsOverlay(card)) return false;
    const r = img.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    const fy = (e.clientY - r.top) / r.height;
    return (card.editRegions?.[face] || []).some(([x0, y0, x1, y1]) =>
      fx >= x0 && fx <= x1 && fy >= y0 && fy <= y1);
  };
  img.addEventListener("mousemove", (e) => {
    const hit = hitRegion(e);
    img.style.cursor = hit ? "pointer" : "";
    img.title = hit ? t("tile.edit") : "";
  });
  img.addEventListener("click", async (e) => {
    if (hitRegion(e) && await openEditDialog(card, img, tile)) face = 0;
  });

  // Flipping a double-sided card happens only via its icon, last in the
  // right-side control stack (below the badges).
  if (card.faces.length > 1) {
    const flipBtn = document.createElement("button");
    flipBtn.className = "flip-btn";
    flipBtn.title = t("tile.flip");
    flipBtn.innerHTML =
      '<svg viewBox="0 0 24 24"><path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z"/></svg>';
    flipBtn.addEventListener("click", () => {
      face = (face + 1) % card.faces.length;
      img.src = card.faces[face];
    });
    badges.appendChild(flipBtn);
  }
  tile.appendChild(imgWrap);

  if (card.prints.length > 1) {
    // Version picker: a button showing the current printing, which opens a
    // panel with the thumbnails of every available printing.
    const sel = document.createElement("button");
    sel.type = "button";
    sel.className = "print-select";
    sel.title = t("tile.printing");
    sel.setAttribute("aria-haspopup", "listbox");
    const langTag = (p) => card.lang !== "en" ? `${p.lang.toUpperCase()} · ` : "";
    const year = (p) => (p.released_at || "").slice(0, 4);
    const refreshLabel = () => {
      const p = card.prints[card.printIndex];
      sel.textContent = `${langTag(p)}${p.set.toUpperCase()} #${p.collector_number} · ${p.set_name}` +
        (year(p) ? ` (${year(p)})` : "");
    };
    refreshLabel();
    sel.addEventListener("click", async () => {
      // Printings already used by another copy of the same card (a distinct
      // entry in the grid) are flagged: picking one merges the two copies.
      const sib = new Set();
      for (const c of cards) {
        if (c !== card && c.english.oracle_id === card.english.oracle_id) {
          sib.add(printKey(c.prints[c.printIndex]));
        }
      }
      const items = card.prints.map((p) => {
        const dup = sib.has(printKey(p));
        return {
          thumb: thumbUrl(p),
          lines: [`${langTag(p)}${p.set.toUpperCase()} #${p.collector_number}`, year(p)],
          title: `${langTag(p)}${p.set_name}${year(p) ? ` (${year(p)})` : ""}${dup ? t("tile.merge") : ""}`,
          flagged: dup,
          badge: predictStatus(card, p),
        };
      });
      const chosen = await openThumbPicker(sel, items, {
        selected: card.printIndex,
        heading: t("picker.versions", { n: items.length }),
      });
      if (chosen === null || chosen === card.printIndex) return;
      // Picking a printing another copy already uses merges the two entries:
      // drop this one and add its quantity to that copy.
      const twin = cards.find((c) => c !== card &&
        c.english.oracle_id === card.english.oracle_id &&
        printKey(c.prints[c.printIndex]) === printKey(card.prints[chosen]));
      if (twin) {
        twin.qty += card.qty;
        cards = cards.filter((c) => c !== card);
        renderGrid();
        return;
      }
      card.printIndex = chosen;
      refreshLabel();
      sel.disabled = true;
      img.style.opacity = "0.4";
      try {
        card.faces = await buildFaces(card);
        face = Math.min(face, card.faces.length - 1); // keep the viewed side
        img.src = card.faces[face];
        card.status = computeStatus(card);
        updateBadge(badgeEl, card);
        updateResBadge(); // the new print may (not) be a low-res scan
      } catch (e) {
        console.error(e);
        setStatus(t("status.printfail", { name: card.name, msg: e.message }), null, true);
      }
      img.style.opacity = "";
      sel.disabled = false;
    });
    tile.appendChild(sel);
  }

  const nameEl = document.createElement("div");
  nameEl.className = "card-name";
  nameEl.textContent = card.printedName;
  nameEl.title = card.name;
  tile.appendChild(nameEl);

  const controls = document.createElement("div");
  controls.className = "card-controls";

  const minus = document.createElement("button");
  minus.className = "qty-btn";
  minus.textContent = "−";
  minus.title = t("tile.less");
  minus.addEventListener("click", () => {
    if (card.qty > 1) { card.qty--; renderGrid(); }
  });

  const qty = document.createElement("span");
  qty.className = "qty-display";
  qty.textContent = `×${card.qty}`;

  const plus = document.createElement("button");
  plus.className = "qty-btn";
  plus.textContent = "+";
  plus.title = t("tile.more");
  plus.addEventListener("click", () => { card.qty++; renderGrid(); });

  const remove = document.createElement("button");
  remove.className = "remove-btn";
  remove.textContent = "✕";
  remove.title = t("tile.remove");
  remove.addEventListener("click", () => {
    cards = cards.filter((c) => c !== card);
    // Removing a card may orphan tokens only that card produced
    if (card.section !== "tokens") pruneOrphanTokens();
    renderGrid();
  });

  controls.append(minus, qty, plus, remove);
  tile.appendChild(controls);
  return tile;
}

/* ------------------------------------------------------------
 * "+" tiles: add an extra card — or, in the token category, a
 * token / emblem / game aid — by name (Scryfall autocomplete)
 * ---------------------------------------------------------- */

let autocompleteTimer = null;

// Scryfall filter for what the token "+" tile can add: tokens and game-aid
// helpers (is:token covers both, e.g. The Monarch), emblems and dungeons.
const TOKEN_QUERY = "(is:token or t:emblem or t:dungeon)";

// Distinct token names containing `q`, for the token tile's autocomplete
async function tokenNameSuggestions(q) {
  const query = `${TOKEN_QUERY} name:"${q.replace(/"/g, "")}"`;
  const resp = await fetch(`${SCRYFALL}/cards/search?q=${encodeURIComponent(query)}&unique=cards&order=name`);
  if (!resp.ok) return [];
  return [...new Set(((await resp.json()).data || []).map((c) => c.name))];
}

// Names can also be typed in the chosen card language. Localized names
// offered as suggestions are remembered with their English name, so picking
// one resolves to exactly that card.
const localizedNames = new Map(); // "lang|lowercased name" -> English name
const localizedKey = (lang, name) => `${lang}|${name.trim().toLowerCase()}`;
const capitalize = (w) => w.charAt(0).toUpperCase() + w.slice(1);

function printedNameOf(c) {
  const faces = (c.card_faces || []).map((f) => f.printed_name).filter(Boolean);
  return faces.length > 1 ? faces.join(" // ") : (c.printed_name || faces[0] || null);
}

// Localized suggestions for `q`: [{ name, english }]. Cards are matched on
// the names printed in `lang` (Scryfall searches printed names when a
// language is given). Tokens are hardly ever printed in another language,
// so for them the app's own vocabulary is searched too: the creature-type
// words naming most tokens ("Soldat" → Soldier) and the game-aid names.
async function localizedSuggestions(q, lang, forToken = false) {
  if (lang === "en") return [];
  const ql = q.toLowerCase();
  const out = [];
  if (forToken) {
    for (const [en, loc] of Object.entries(SUBTYPE_DICT[lang] || {})) {
      if (loc.toLowerCase().includes(ql)) out.push({ name: capitalize(loc), english: capitalize(en) });
    }
    for (const [en, names] of Object.entries(HELPER_NAMES)) {
      if (names[lang]?.toLowerCase().includes(ql)) out.push({ name: names[lang], english: en });
    }
  }
  const query = `${forToken ? TOKEN_QUERY : ""} name:"${q.replace(/"/g, "")}" lang:${lang}`.trim();
  const resp = await fetch(`${SCRYFALL}/cards/search?q=${encodeURIComponent(query)}` +
    `&unique=cards&include_multilingual=true`);
  if (resp.ok) {
    for (const c of (await resp.json()).data || []) {
      const name = printedNameOf(c);
      if (name) out.push({ name, english: c.name });
    }
  }
  // Names starting with what was typed first
  out.sort((a, b) => Number(!a.name.toLowerCase().startsWith(ql)) - Number(!b.name.toLowerCase().startsWith(ql)));
  for (const sug of out) localizedNames.set(localizedKey(lang, sug.name), sug.english);
  return out;
}

// English name for a name typed in the card language, when known
const englishNameOf = (name, lang) => localizedNames.get(localizedKey(lang, name)) || null;

// The English card object for a card found through one of its localized
// printings (Scryfall's fuzzy search also matches printed names, and then
// returns that printing).
async function toEnglishCard(card) {
  if (!card || card.lang === "en") return card;
  const resp = await fetchRetry(`${SCRYFALL}/cards/named?exact=${encodeURIComponent(card.name)}`);
  return resp.ok ? resp.json() : card;
}

function makeAddTile(forToken = false) {
  const tile = document.createElement("div");
  tile.className = "card-tile add-tile";

  const plus = document.createElement("button");
  plus.className = "add-plus";
  plus.textContent = "+";
  plus.title = t(forToken ? "add.token.tile" : "add.tile");

  const form = document.createElement("div");
  form.className = "add-form hidden";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = t(forToken ? "add.token.placeholder" : "add.placeholder");
  const listId = forToken ? "token-name-suggestions" : "card-name-suggestions";
  input.setAttribute("list", listId);
  let datalist = $(listId);
  if (!datalist) {
    datalist = document.createElement("datalist");
    datalist.id = listId;
    document.body.appendChild(datalist);
  }
  const qtyInput = document.createElement("input");
  qtyInput.type = "number";
  qtyInput.min = "1";
  qtyInput.value = "1";
  qtyInput.className = "add-qty";
  qtyInput.title = t("add.qty");
  const addBtn = document.createElement("button");
  addBtn.className = "primary";
  addBtn.textContent = t("add.btn");
  const row = document.createElement("div");
  row.className = "add-row";
  row.append(qtyInput, addBtn);
  form.append(input, row);

  plus.addEventListener("click", () => {
    plus.classList.add("hidden");
    form.classList.remove("hidden");
    input.focus();
  });

  input.addEventListener("input", (e) => {
    clearTimeout(autocompleteTimer);
    // Picking a datalist suggestion fires an input event too
    // (inputType "insertReplacementText" / undefined): clear the list and
    // stay quiet until the user actually types again.
    if (!e.inputType || e.inputType === "insertReplacementText") {
      datalist.innerHTML = "";
      return;
    }
    const q = input.value.trim();
    if (q.length < 2) return;
    autocompleteTimer = setTimeout(async () => {
      try {
        // English names and names in the card language, side by side
        const english = (async () => {
          if (forToken) return tokenNameSuggestions(q);
          const resp = await fetch(`${SCRYFALL}/cards/autocomplete?q=${encodeURIComponent(q)}`);
          return resp.ok ? (await resp.json()).data || [] : [];
        })();
        const [engNames, locNames] = await Promise.all([
          english.catch(() => []),
          localizedSuggestions(q, currentLang, forToken).catch(() => []),
        ]);
        datalist.innerHTML = "";
        const seen = new Set();
        const add = (value, label) => {
          if (seen.has(value.toLowerCase())) return;
          seen.add(value.toLowerCase());
          const opt = document.createElement("option");
          opt.value = value;
          if (label && label !== value) opt.label = label; // the English name
          datalist.appendChild(opt);
        };
        locNames.slice(0, 12).forEach((s) => add(s.name, s.english));
        engNames.slice(0, 12).forEach((n) => add(n));
      } catch { /* suggestions are best-effort */ }
    }, 250);
  });

  const submit = async () => {
    const name = input.value.trim();
    if (!name) return;
    const qty = Math.max(1, parseInt(qtyInput.value, 10) || 1);
    const setBusy = (busy) => {
      input.disabled = busy;
      qtyInput.disabled = busy;
      addBtn.disabled = busy;
    };
    setBusy(true);
    try {
      // On success the grid is re-rendered, replacing this tile
      const added = forToken ? await addTokenByName(name, qty, addBtn) : (await addCustomCard(name, qty), true);
      if (!added) { setBusy(false); input.focus(); }
    } catch (e) {
      console.error(e);
      setStatus(t("status.addfail", { name, msg: e.message }), null, true);
      setBusy(false);
    }
  };
  addBtn.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });

  tile.append(plus, form);
  return tile;
}

// Tokens matching a name, one per distinct token (oracle_id): the exact name
// first ("Soldier" alone has a dozen variants), else any name containing it.
// Several matches open a thumbnail picker anchored on `anchor`. Returns
// false if the picker was dismissed.
async function addTokenByName(name, qty, anchor) {
  setStatus(t("status.adding", { name }), null);
  const lang = currentLang;
  const search = async (q) => {
    const resp = await fetchRetry(`${SCRYFALL}/cards/search?q=${encodeURIComponent(`${TOKEN_QUERY} ${q}`)}` +
      `&unique=cards&order=name`);
    await sleep(100);
    return resp.ok ? ((await resp.json()).data || []).filter(hasGoodImage) : [];
  };
  // A name typed in the card language goes through its English name
  const clean = (englishNameOf(name, lang) || name).replace(/"/g, "");
  let matches = [];
  for (const q of [`!"${clean}"`, `name:"${clean}"`]) {
    matches = await search(q);
    if (matches.length) break;
  }
  // Else the (rare) tokens printed in that language, by their printed name
  if (!matches.length && lang !== "en") {
    const resp = await fetchRetry(`${SCRYFALL}/cards/search?q=` +
      encodeURIComponent(`${TOKEN_QUERY} name:"${clean}" lang:${lang}`) + "&unique=cards&include_multilingual=true");
    const ids = resp.ok ? [...new Set(((await resp.json()).data || []).map((c) => c.oracle_id))] : [];
    if (ids.length) matches = await search(`(${ids.slice(0, 18).map((id) => `oracleid:${id}`).join(" or ")})`);
  }
  if (!matches.length) throw new Error(t("err.notoken"));

  let card = matches[0];
  if (matches.length > 1) {
    hideStatus();
    const lang = currentLang;
    const locs = lang === "en" ? Promise.resolve(new Map())
      : findLocalizedBatch(matches.map((c) => c.oracle_id), lang);
    const pt = (c) => c.power !== undefined ? `${c.power}/${c.toughness}` : "";
    const colors = (c) => (c.colors || c.card_faces?.[0]?.colors || []).join("") || "C";
    const items = matches.map((c) => ({
      thumb: thumbUrl(c),
      lines: [c.name, [pt(c), colors(c)].filter(Boolean).join(" · ")],
      title: `${c.name} — ${c.type_line}${oracleTextOf(c) ? `\n${oracleTextOf(c)}` : ""}`,
      badge: locs.then((m) => predictTokenStatus(c, lang, m.get(c.oracle_id))),
    }));
    const chosen = await openThumbPicker(anchor, items, {
      heading: t("picker.tokens", { n: matches.length }),
    });
    if (chosen === null) return false;
    card = matches[chosen];
  }
  await addCustomCard(card.name, qty, { card, section: "tokens" });
  return true;
}

// Add a card by name to the grid — or, with `card` given (pre-resolved:
// tokens cannot be found by name), that exact card in the given section.
async function addCustomCard(name, qty = 1, { card = null, section = "mainboard" } = {}) {
  setStatus(t("status.adding", { name }), null);
  let englishCard = card;
  if (!englishCard) {
    // English name or name printed in the card language: Scryfall's fuzzy
    // search knows both (a suggestion picked in the list maps to its exact
    // English name). Failing that, any card whose printed name contains it.
    const known = englishNameOf(name, currentLang);
    const resp = await fetchRetry(known
      ? `${SCRYFALL}/cards/named?exact=${encodeURIComponent(known)}`
      : `${SCRYFALL}/cards/named?fuzzy=${encodeURIComponent(name)}`);
    if (resp.ok) {
      englishCard = await resp.json();
    } else if (currentLang !== "en") {
      const q = `name:"${name.replace(/"/g, "")}" lang:${currentLang}`;
      const r = await fetchRetry(`${SCRYFALL}/cards/search?q=${encodeURIComponent(q)}&include_multilingual=true`);
      if (r.ok) englishCard = ((await r.json()).data || [])[0] || null;
    }
    if (!englishCard) throw new Error(t("err.notfound"));
    englishCard = await toEnglishCard(englishCard);
  }
  const isToken = section === "tokens";

  const lang = currentLang;
  const existingEntries = cards.filter((c) => c.english.oracle_id === englishCard.oracle_id);

  const loc = lang !== "en"
    ? (await findLocalizedBatch([englishCard.oracle_id], lang)).get(englishCard.oracle_id)
    : undefined;
  const eng = (await findLocalizedBatch([englishCard.oracle_id], "en")).get(englishCard.oracle_id);
  // A token picked from its thumbnail keeps that artwork when the page's
  // rules give it no other printing
  const prefPrint = card ? { set: card.set, cn: card.collector_number } : undefined;
  // The page's preferred versions, as when the list was loaded (a precon's
  // own sets included)
  const setPrefs = { criteria: pageRules.criteria, last: deckState.sets };
  const built = await buildCardEntry(englishCard, lang, loc, eng, prefPrint, pageRules.fallback,
    setPrefs);

  // Card already in the list: add a SECOND entry only if we can give it a
  // printing different from every copy already present (so the two show
  // different artworks). If no distinct version exists, just bump the first.
  if (existingEntries.length) {
    const used = new Set(existingEntries.map((c) => printKey(c.prints[c.printIndex])));
    if (used.has(printKey(built.prints[built.printIndex]))) {
      // The page's rules again among the printings not used yet, else the
      // best-looking one left
      const free = built.prints.filter((p) => !used.has(printKey(p)));
      const bestOf = (pool) => pool.slice().sort((a, b) => printScore(a) - printScore(b))[0];
      const inSets = (codes) => {
        for (const code of codes || []) {
          const hit = bestOf(free.filter((p) => p.set === code && p.lang === lang)) ||
            bestOf(free.filter((p) => p.set === code && p.lang === "en"));
          if (hit) return hit;
        }
        return null;
      };
      const ruled = preferredPrint(englishCard, free, lang, setPrefs, bestOf, inSets) ||
        inSets(setPrefs.last) || bestOf(free.filter((p) => p.lang === lang));
      const alt = ruled ? built.prints.indexOf(ruled) : built.prints
        .map((_, i) => i)
        .sort((a, b) => printScore(built.prints[a]) - printScore(built.prints[b]))
        .find((i) => !used.has(printKey(built.prints[i])));
      if (alt === undefined) {
        existingEntries[0].qty += qty;
        // A token asked for by hand stays even if its producing card goes
        if (isToken) existingEntries[0].manual = true;
        hideStatus();
        renderGrid();
        return;
      }
      built.printIndex = alt;
      built.faces = await buildFaces(built);
      built.status = computeStatus(built);
    }
  }

  if (isToken) {
    // Hand-added tokens go at the end of the token category
    cards.push({ name: englishCard.name, qty, section, manual: true, ...built });
  } else {
    // Insert before the token category so display and PDF order match
    const firstToken = cards.findIndex((c) => c.section === "tokens");
    const insertAt = firstToken === -1 ? cards.length : firstToken;
    cards.splice(insertAt, 0, { name: englishCard.name, qty, section, ...built });
  }

  // If tokens are included, also add the tokens/emblems this card creates
  // (skipping any already in the grid).
  if (!isToken && pageRules.tokens) {
    const tokenEntries = await collectTokenEntries([englishCard]);
    if (tokenEntries.length) await loadEntries(tokenEntries, lang);
  }

  hideStatus();
  renderGrid();
}

/* ------------------------------------------------------------
 * PDF generation: A4 or US Letter, 3 x 3 grid, 62 x 87 or 63 x 88 mm cards
 * ---------------------------------------------------------- */

// Paper formats offered for the PDF, in mm. Both fit the grid of either card
// size (up to 189 x 264 mm), which stays centered so mirrored card backs line
// up on duplex prints.
const PAPER_FORMATS = {
  a4: { jspdf: "a4", label: "A4", w: 210, h: 297 },
  letter: { jspdf: "letter", label: "Letter", w: 215.9, h: 279.4 },
};
function paperFormat() {
  return PAPER_FORMATS[$("print-paper").value] || PAPER_FORMATS.a4;
}

// Printed card sizes, in mm: slightly under a real card so the proxy slides
// into perfect fit inner sleeves (default), or the real Magic card size.
const CARD_SIZES = {
  sleeve: { w: 62, h: 87 },
  card: { w: 63, h: 88 },
};
function cardSize() {
  return CARD_SIZES[$("print-size").value] || CARD_SIZES.sleeve;
}

// Rotate a landscape face (split card) back to portrait for printing.
async function rotateToPortrait(dataUrl) {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = dataUrl;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.height;
  canvas.height = img.width;
  const ctx = canvas.getContext("2d");
  ctx.translate(0, canvas.height);
  ctx.rotate(-Math.PI / 2);
  ctx.drawImage(img, 0, 0);
  return canvas.toDataURL("image/jpeg", 0.92);
}

// Square off a scan's rounded corners: each pixel outside the curve takes the
// color of the card just inside it, along the same radius, so the border (or
// borderless art) simply runs on to the square corner. Done in the image
// itself: vector triangles drawn on top never quite matched the scan, and
// showed as small crosses where four cards meet.
async function squareCorners(dataUrl) {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = dataUrl;
  });
  const W = img.naturalWidth, H = img.naturalHeight;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  // Scans have a corner radius of ~4% of the card width: R covers it, with
  // the anti-aliased edge blended over the last few pixels
  const R = Math.max(4, Math.round(0.045 * Math.min(W, H)));
  const inner = 0.82 * R, edge = 0.91 * R;
  // Corner squares, with the curve's center in each square's own pixels
  for (const [ox, oy, cx, cy] of [[0, 0, R, R], [W - R, 0, 0, R], [0, H - R, R, 0], [W - R, H - R, 0, 0]]) {
    const data = ctx.getImageData(ox, oy, R, R);
    const px = data.data;
    for (let y = 0; y < R; y++) {
      for (let x = 0; x < R; x++) {
        const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
        const d = Math.hypot(dx, dy);
        if (d <= edge) continue;
        // Source: a 3 x 3 average (smooths out JPEG noise), clamped to the square
        const sx = Math.floor(cx + dx / d * inner), sy = Math.floor(cy + dy / d * inner);
        const src = [0, 0, 0];
        for (let v = -1; v <= 1; v++) {
          for (let u = -1; u <= 1; u++) {
            const j = (Math.min(R - 1, Math.max(0, sy + v)) * R + Math.min(R - 1, Math.max(0, sx + u))) * 4;
            for (let k = 0; k < 3; k++) src[k] += px[j + k] / 9;
          }
        }
        const a = Math.min(1, (d - edge) / (R - edge)), i = (y * R + x) * 4;
        for (let k = 0; k < 3; k++) px[i + k] += (src[k] - px[i + k]) * a;
      }
    }
    ctx.putImageData(data, ox, oy);
  }
  return canvas.toDataURL("image/jpeg", 0.95);
}

// No decklist given: propose starting an empty deck (cards added via "+").
function askEmptyDeck() {
  return new Promise((resolve) => {
    const dlg = $("empty-dialog");
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "start"), { once: true });
    dlg.showModal();
  });
}

// The regular Magic card back (Scryfall's card_back_id of almost every card)
const CARD_BACK_URL = "https://backs.scryfall.io/large/0/a/0aeebaf5-8c7d-4636-9e82-8c27447861f7.jpg";
let cardBackPromise = null;
function cardBackDataUrl() {
  cardBackPromise ||= loadImage(CARD_BACK_URL).then((bmp) => {
    const url = bitmapToDataUrl(bmp);
    bmp.close?.();
    return url;
  });
  cardBackPromise.catch(() => { cardBackPromise = null; }); // retry next time
  return cardBackPromise;
}

async function onGeneratePdf() {
  const btn = $("generate-btn");
  btn.disabled = true;
  try {
    const withBacks = $("print-backs").checked; // a page of backs after each page
    const cutLines = $("print-cutlines").checked;
    // Double-faced cards: both faces, or the front only. With card backs, the
    // other face goes behind the front instead of taking a slot of its own.
    const bothFaces = $("print-dfc").checked;
    const { jsPDF } = window.jspdf;
    const paper = paperFormat();
    const doc = new jsPDF({ unit: "mm", format: paper.jspdf });

    const PAGE_W = paper.w, PAGE_H = paper.h;
    const { w: CARD_W, h: CARD_H } = cardSize();
    const COLS = 3, ROWS = 3;
    // 62 x 87 mm cards: A4 12 x 18 mm, Letter 14.95 x 9.2 mm
    // 63 x 88 mm cards: A4 10.5 x 16.5 mm, Letter 13.45 x 7.7 mm
    const MARGIN_X = (PAGE_W - COLS * CARD_W) / 2;
    const MARGIN_Y = (PAGE_H - ROWS * CARD_H) / 2;

    // Flatten: each copy of each printed face is one slot. Split cards are
    // stored landscape for display — rotate them back to portrait here.
    // With card backs, each slot also carries what goes behind it: the
    // card's other face, or the regular Magic card back.
    const cardBack = withBacks ? await cardBackDataUrl() : null;
    const slots = [];
    for (const card of cards) {
      const dfc = bothFaces && card.faces.length > 1;
      const faces = dfc && !withBacks ? card.faces : card.faces.slice(0, 1);
      for (let i = 0; i < card.qty; i++) {
        for (const f of faces) {
          slots.push({ url: f, rotated: !!card.rotated, back: withBacks ? (dfc ? card.faces[1] : cardBack) : null });
        }
      }
    }
    const portraitCache = new Map();
    for (const s of slots) {
      if (s.rotated && !portraitCache.has(s.url)) {
        portraitCache.set(s.url, await rotateToPortrait(s.url));
      }
    }

    // Square off the scans' rounded corners (baked into each image, see
    // squareCorners), so a straight cut looks clean. Cached per image.
    const squared = new Map();
    for (const s of slots) {
      for (const url of [s.rotated ? portraitCache.get(s.url) : s.url, s.back]) {
        if (url && !squared.has(url)) squared.set(url, await squareCorners(url));
      }
    }

    const drawCutMarks = () => {
      doc.setDrawColor(150);
      doc.setLineWidth(0.1);
      // 6 mm marks, shortened to stay 4 mm clear of the paper edge (Letter
      // only leaves 9.2 mm above and below the grid, 7.7 mm with 63 x 88 cards)
      const lenX = Math.min(6, MARGIN_X - 4), lenY = Math.min(6, MARGIN_Y - 4);
      for (let c = 0; c <= COLS; c++) {
        const x = MARGIN_X + c * CARD_W;
        doc.line(x, MARGIN_Y - lenY, x, MARGIN_Y);
        doc.line(x, MARGIN_Y + ROWS * CARD_H, x, MARGIN_Y + ROWS * CARD_H + lenY);
      }
      for (let r = 0; r <= ROWS; r++) {
        const y = MARGIN_Y + r * CARD_H;
        doc.line(MARGIN_X - lenX, y, MARGIN_X, y);
        doc.line(MARGIN_X + COLS * CARD_W, y, MARGIN_X + COLS * CARD_W + lenX, y);
      }
    };


    // Thin grey lines between adjacent cards, drawn on top of the images as
    // a cutting guide (the outer edge is covered by the cut marks).
    const drawInnerLines = () => {
      doc.setDrawColor(150);
      doc.setLineWidth(0.1); // ~1px hairline
      for (let c = 1; c < COLS; c++) {
        const x = MARGIN_X + c * CARD_W;
        doc.line(x, MARGIN_Y, x, MARGIN_Y + ROWS * CARD_H);
      }
      for (let r = 1; r < ROWS; r++) {
        const y = MARGIN_Y + r * CARD_H;
        doc.line(MARGIN_X, y, MARGIN_X + COLS * CARD_W, y);
      }
    };

    const placeCard = (dataUrl, col, row) => {
      const x = MARGIN_X + col * CARD_W;
      const y = MARGIN_Y + row * CARD_H;
      doc.addImage(squared.get(dataUrl), "JPEG", x, y, CARD_W, CARD_H);
    };

    const perPage = COLS * ROWS;
    for (let start = 0; start < slots.length; start += perPage) {
      const page = slots.slice(start, start + perPage);
      if (start > 0) doc.addPage();
      page.forEach((slot, k) => {
        placeCard(slot.rotated ? portraitCache.get(slot.url) : slot.url, k % COLS, Math.floor(k / COLS));
      });
      if (cutLines) {
        drawCutMarks();
        drawInnerLines();
      }
      // The backs page, printed on the other side of the sheet: flipped on
      // the long edge, each column lands mirrored (left ↔ right) behind its
      // card — the grid is centered, so mirrored positions line up exactly.
      // No cut lines there: they could show through a slight misalignment.
      if (withBacks) {
        doc.addPage();
        page.forEach((slot, k) => placeCard(slot.back, COLS - 1 - (k % COLS), Math.floor(k / COLS)));
      }
    }

    const safeTitle = (deckTitle || "proxies").replace(/[^\w\s-]/g, "").trim()
      .replace(/\s+/g, "_").toLowerCase() || "proxies";
    doc.save(`${safeTitle}_proxies.pdf`);
  } catch (e) {
    console.error(e);
    setStatus(t("status.pdffail", { msg: e.message }), 1, true);
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------
 * Wire up
 * ---------------------------------------------------------- */

$("load-btn").addEventListener("click", () => (editMode ? onApplyBulk() : onLoadCards()));
$("home-link").addEventListener("click", (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // new tab / window
  e.preventDefault();
  goHome();
});
$("retry-btn").addEventListener("click", onRetryFailed);
$("generate-btn").addEventListener("click", onGeneratePdf);

// The left column (loaded deck) follows the cards as they scroll. It is
// sticky: when it fits in the window it simply stays at the top; when taller,
// its top moves with each scroll, between 16 px from the top and its bottom
// 16 px from the window's, so it scrolls along until its end shows and then
// stays there — and the same way back up.
{
  const side = $("side");
  const M = 16;
  let top = M;
  let lastY = window.scrollY;
  const place = () => {
    const y = window.scrollY;
    const lowest = Math.min(M, window.innerHeight - side.offsetHeight - M);
    top = Math.max(lowest, Math.min(M, top - (y - lastY)));
    lastY = y;
    side.style.top = `${top}px`;
  };
  window.addEventListener("scroll", place, { passive: true });
  window.addEventListener("resize", place);
  new ResizeObserver(place).observe(side);
}

// Print options, remembered in the browser (a per-viewer convenience)
for (const [id, key] of [
  ["print-backs", "mtg-proxy-print-backs"],
  ["print-cutlines", "mtg-proxy-print-cutlines"],
  ["print-dfc", "mtg-proxy-print-dfc"],
]) {
  const box = $(id);
  try {
    const stored = localStorage.getItem(key);
    if (stored !== null) box.checked = stored === "1";
  } catch { /* private mode */ }
  box.addEventListener("change", () => {
    try { localStorage.setItem(key, box.checked ? "1" : "0"); } catch { /* private mode */ }
    updateDeckStats();
  });
}
{
  const paper = $("print-paper");
  try {
    const stored = localStorage.getItem("mtg-proxy-print-paper");
    if (stored in PAPER_FORMATS) paper.value = stored;
  } catch { /* private mode */ }
  paper.addEventListener("change", () => {
    try { localStorage.setItem("mtg-proxy-print-paper", paper.value); } catch { /* private mode */ }
    updateDeckStats();
  });
  const size = $("print-size");
  try {
    const stored = localStorage.getItem("mtg-proxy-print-size");
    if (stored in CARD_SIZES) size.value = stored;
  } catch { /* private mode */ }
  size.addEventListener("change", () => {
    try { localStorage.setItem("mtg-proxy-print-size", size.value); } catch { /* private mode */ }
  });
}
$("deck-url").addEventListener("keydown", (e) => {
  if (e.key === "Enter") onLoadCards();
});
// Which boards the deck currently entered actually has, or null while that is
// unknown (nothing entered, still loading, or the source could not be read).
let deckBoards = null;

// Decklist sources, one tab each. A URL tab reads #deck-url, a text tab
// #deck-text (Moxfield is a text tab: its decks cannot be fetched, see
// PROXIES, so the tab shows how to copy its export), the precon tab its
// list. Only the active tab's input counts. Every tab shows its text (URL
// label, hint or steps) the same way, above its field.
const SOURCES = {
  archidekt: { site: /archidekt\.com/i, placeholder: "https://archidekt.com/decks/123456/…" },
  cubecobra: { site: /cubecobra\.com/i, placeholder: "https://cubecobra.com/cube/overview/…",
    hint: "source.hint.cubecobra" },
  moxfield: { text: true },
  mtgtop8: { site: /mtgtop8\.com/i, placeholder: "https://mtgtop8.com/event?e=…&d=…" },
  precon: { precon: true, hint: "source.hint.precon" },
  manual: { text: true, hint: "source.hint.manual" },
};
let deckSource = "archidekt";
const MANUAL_PLACEHOLDER = $("deck-text").placeholder; // an example decklist
let preconChoice = null; // MTGJSON file name of the chosen precon

function deckInputs() {
  const src = SOURCES[deckSource];
  return {
    url: src.site ? $("deck-url").value.trim() : "",
    pasted: src.text ? $("deck-text").value.trim() : "",
    precon: src.precon ? preconChoice || "" : "",
  };
}

function showSource() {
  const src = SOURCES[deckSource];
  for (const tab of document.querySelectorAll(".source-tab")) {
    const on = tab.dataset.source === deckSource;
    tab.setAttribute("aria-selected", on);
    tab.tabIndex = on ? 0 : -1;
  }
  $("deck-url-label").classList.toggle("hidden", !src.site);
  $("deck-url").classList.toggle("hidden", !src.site);
  $("deck-text").classList.toggle("hidden", !src.text);
  $("precon-wrap").classList.toggle("hidden", !src.precon);
  $("moxfield-steps").classList.toggle("hidden", deckSource !== "moxfield");
  if (src.site) {
    const site = document.querySelector(`.source-tab[data-source="${deckSource}"]`).textContent;
    $("deck-url-label").textContent = deckSource === "cubecobra" ? t("source.url.cube") : t("source.url", { site });
    $("deck-url").placeholder = src.placeholder;
  }
  $("deck-text").placeholder = deckSource === "moxfield" ? t("source.paste") : MANUAL_PLACEHOLDER;
  $("source-hint").textContent = src.hint ? t(src.hint) : "";
  $("source-hint").classList.toggle("hidden", !src.hint);
  if (src.precon) renderPrecons();
}

function selectSource(name, focus = false) {
  if (!(name in SOURCES) || name === deckSource) return;
  deckSource = name;
  try { localStorage.setItem("mtg-proxy-source", name); } catch { /* private mode */ }
  // A precon comes with its tokens (the option stays visible and can be
  // switched back)
  if (name === "precon") $("include-tokens").checked = true;
  showSource();
  updateOptionalControls();
  refreshDeckBoards();
  if (focus) {
    const src = SOURCES[name];
    (src.text ? $("deck-text") : src.precon ? $("precon-search") : $("deck-url")).focus();
  }
}

// Precon list: filtered by type (Commander decks first) and by every word of
// the search, matched against the deck name, its set code and set name.
let preconTypesFilled = false;

async function renderPrecons() {
  const list = $("precon-results");
  const note = (text) => {
    const li = document.createElement("li");
    li.className = "precon-note";
    li.textContent = text;
    return li;
  };
  if (!preconListPromise) list.replaceChildren(note(t("precon.loading")));
  let decks, sets;
  try {
    [decks, sets] = await Promise.all([preconDecks(), scryfallSets().catch(() => [])]);
  } catch (e) {
    list.replaceChildren(note(t("precon.fail", { msg: e.message })));
    return;
  }
  const typeSel = $("precon-type");
  if (!preconTypesFilled) {
    preconTypesFilled = true;
    const counts = new Map();
    for (const d of decks) counts.set(d.type, (counts.get(d.type) || 0) + 1);
    const types = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a));
    const all = new Option(t("precon.type.all"), "*");
    all.dataset.i18n = "precon.type.all";
    typeSel.replaceChildren(all, ...types.map((ty) => new Option(ty, ty)));
    typeSel.value = counts.has("Commander Deck") ? "Commander Deck" : "*";
  }
  const setName = new Map(sets.map((st) => [st.code.toUpperCase(), st.name]));
  const words = $("precon-search").value.toLowerCase().split(/\s+/).filter(Boolean);
  const type = typeSel.value;
  const matches = decks.filter((d) => {
    if (type !== "*" && d.type !== type) return false;
    const hay = `${d.name} ${d.code} ${setName.get(d.code) || ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const items = matches.map((d) => {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "precon-item";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", d.fileName === preconChoice);
    const name = document.createElement("span");
    name.textContent = d.name;
    const meta = document.createElement("span");
    meta.className = "precon-meta";
    meta.textContent = [setName.get(d.code) ? `${setName.get(d.code)} (${d.code})` : d.code,
      d.releaseDate.slice(0, 4), type === "*" ? d.type : null].filter(Boolean).join(" · ");
    btn.append(name, meta);
    btn.addEventListener("click", () => {
      preconChoice = d.fileName;
      for (const b of list.querySelectorAll(".precon-item")) b.setAttribute("aria-selected", b === btn);
      updateOptionalControls();
      refreshDeckBoards();
    });
    li.append(btn);
    return li;
  });
  if (!matches.length) items.push(note(t("precon.none")));
  list.replaceChildren(...items);
}

// Which of the optional controls are relevant right now:
// - the translator and the version preference only matter when the cards are
//   not kept in English (in English the deck page's own printing is used, so
//   there is no version to prefer and nothing to translate),
// - "As on the deck page" (preferred versions' fallback) needs a source that gives the
//   printing of each card (Archidekt, CubeCobra, a precon, or a pasted
//   Moxfield / Arena export) and a card language other than English (in
//   English it is the default choice),
// - the sideboard and "Considering" filters are only offered once the deck
//   entered is known to have that board, so with nothing (or nothing
//   readable) entered only the tokens filter is left.
// The tokens filter is always shown: tokens are not a board, they are created
// by the deck's own cards and only known once every card is resolved.
function updateOptionalControls() {
  const { url, pasted, precon } = deckInputs();
  const rich = /archidekt\.com|cubecobra\.com/i.test(url) || !!precon ||
    /[([][A-Z0-9]{2,6}[)\]]\s*\S/i.test(pasted);
  const translating = $("language").value !== "en";
  $("translator-wrap").classList.toggle("hidden", !translating);
  const sel = $("preferred-version");
  sel.querySelector('option[value="source"]').hidden = !(rich && translating);
  sel.value = fallbackPref();
  // In English every printing is an English one: both fallbacks come down to
  // the deck page's printing, else the best print, so there is nothing to pick
  sel.classList.toggle("hidden", !translating);
  showCriteriaElse();
  const boards = editMode ? loadedBoards() : deckBoards;
  $("sideboard-wrap").classList.toggle("hidden", !boards?.sideboard);
  $("maybeboard-wrap").classList.toggle("hidden", !boards?.maybeboard);
}

// Read the deck behind the current inputs to learn which boards it has. Runs
// debounced while typing, and only once the URL looks complete, so a
// half-typed address is not sent to the proxies. The fetch is the one
// "Load Cards" will reuse, so nothing is paid twice.
const DECK_URL_READY = /archidekt\.com\/decks\/\d+|mtgtop8\.com\/.*[?&]d=\d+|cubecobra\.com\/cube\/(?:deck\/[A-Za-z0-9_-]+|[a-z]+\/[^/?#]+)/i;
let boardsTimer = null;
let boardsToken = 0;

function refreshDeckBoards() {
  clearTimeout(boardsTimer);
  const token = ++boardsToken;
  const { url, pasted, precon } = deckInputs();
  if ((url && !DECK_URL_READY.test(url)) || (!url && !pasted && !precon)) {
    deckBoards = null; // nothing usable to look at yet
    updateOptionalControls();
    return;
  }
  boardsTimer = setTimeout(async () => {
    let boards = null;
    try {
      const deck = await loadDecklist();
      if (deck) {
        boards = {
          sideboard: deck.entries.some((e) => e.section === "sideboard"),
          maybeboard: deck.entries.some((e) => e.section === "maybeboard"),
        };
      }
    } catch { /* unreadable for now: keep every filter available */ }
    if (token !== boardsToken) return; // the inputs changed meanwhile
    deckBoards = boards;
    updateOptionalControls();
  }, 600);
}

// A URL from another site switches to its tab; a Moxfield one opens the
// Moxfield tab, whose steps replace it
$("deck-url").addEventListener("input", () => {
  const url = $("deck-url").value;
  if (/moxfield\.com/i.test(url)) {
    $("deck-url").value = "";
    selectSource("moxfield", true);
    return;
  }
  const site = Object.keys(SOURCES).find((k) => SOURCES[k].site?.test(url));
  if (site && site !== deckSource) selectSource(site);
  updateOptionalControls();
  refreshDeckBoards();
});
$("deck-text").addEventListener("input", () => { updateOptionalControls(); refreshDeckBoards(); });
$("precon-search").addEventListener("input", renderPrecons);
$("precon-type").addEventListener("change", renderPrecons);

// Preferred versions: criteria tried in order (see preferredPrint), then a
// fallback ("language": fewest translations, or "source": as on the deck
// page). Both are remembered in the browser, the fallback per source tab:
// Moxfield exports are copied for their printings, so that tab starts on
// "source". A stored "source" stays while that option is unavailable, and
// comes back with a deck that gives printings.
// A specific set is a criterion of its own ("set:<code>"), so sets can sit
// between other criteria. Lists stored before that ("sets" standing for a
// separate list of set codes) are converted.
const CRITERIA = ["oldframe", "fullart", "altart", "first", "recent"];
const isCriterion = (c) => CRITERIA.includes(c) || /^set:[a-z0-9]+$/.test(c);
let versionCriteria = [];
try {
  let stored = JSON.parse(localStorage.getItem("mtg-proxy-criteria") || "[]");
  if (Array.isArray(stored) && stored.includes("sets")) {
    const codes = JSON.parse(localStorage.getItem("mtg-proxy-pref-sets") || "[]");
    stored = stored.flatMap((c) => c === "sets" ? codes.map((code) => `set:${code}`) : [c]);
    localStorage.setItem("mtg-proxy-criteria", JSON.stringify(stored));
    localStorage.removeItem("mtg-proxy-pref-sets");
  }
  if (Array.isArray(stored)) versionCriteria = [...new Set(stored.filter(isCriterion))];
} catch { /* private mode or bad value */ }

const fallbackKey = () => `mtg-proxy-fallback-${deckSource}`;
function storedFallback() {
  let v = null;
  try { v = localStorage.getItem(fallbackKey()); } catch { /* private mode */ }
  return v || (deckSource === "moxfield" ? "source" : "language");
}
function fallbackPref() {
  const want = storedFallback();
  const opt = $("preferred-version").querySelector(`option[value="${want}"]`);
  return opt && !opt.hidden ? want : "language";
}
$("preferred-version").addEventListener("change", (e) => {
  try { localStorage.setItem(fallbackKey(), e.target.value); } catch { /* private mode */ }
});

function saveCriteria() {
  try { localStorage.setItem("mtg-proxy-criteria", JSON.stringify(versionCriteria)); } catch { /* private mode */ }
}

// Chips in priority order, reordered by dragging one onto another. Used for
// the criteria and for the specific sets.
function chipList(container, items, labelOf, titleOf, onChange) {
  let dragged = null;
  container.replaceChildren(...items.map((item, i) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.draggable = items.length > 1;
    chip.title = [titleOf(item), items.length > 1 ? t("chip.drag") : ""].filter(Boolean).join(" · ");
    const label = document.createElement("span");
    label.textContent = items.length > 1 ? `${i + 1}. ${labelOf(item)}` : labelOf(item);
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "✕";
    del.setAttribute("aria-label", t("prefsets.remove", { set: titleOf(item) || labelOf(item) }));
    del.addEventListener("click", () => onChange(items.filter((x) => x !== item)));
    chip.addEventListener("dragstart", (e) => {
      dragged = item;
      e.dataTransfer.effectAllowed = "move";
      chip.classList.add("dragging");
    });
    chip.addEventListener("dragend", () => chip.classList.remove("dragging"));
    chip.addEventListener("dragover", (e) => { if (dragged !== null) e.preventDefault(); });
    chip.addEventListener("drop", (e) => {
      e.preventDefault();
      if (dragged === null || dragged === item) return;
      const next = items.filter((x) => x !== dragged);
      next.splice(next.indexOf(item) + (items.indexOf(dragged) < i ? 1 : 0), 0, dragged);
      dragged = null;
      onChange(next);
    });
    chip.append(label, del);
    return chip;
  }));
}

function renderCriteria() {
  const name = (c) => c.startsWith("set:")
    ? setLabel(c.slice(4))
    : t(`opt.version.${c}`).replace(/…$/, "");
  chipList($("criteria-chips"), versionCriteria, name, () => "", (next) => {
    versionCriteria = next;
    saveCriteria();
    renderCriteria();
  });
  // "A specific set…" can be added again and again, one set each time
  const add = $("criteria-add");
  for (const opt of add.options) {
    if (opt.value && opt.value !== "sets") opt.hidden = versionCriteria.includes(opt.value);
  }
  add.value = "";
  showCriteriaElse();
}

// "otherwise", between the criteria and the fallback list, when both show
function showCriteriaElse() {
  $("criteria-else").classList.toggle("hidden",
    !versionCriteria.length || $("language").value === "en");
}
$("criteria-add").addEventListener("change", async (e) => {
  const c = e.target.value;
  e.target.value = "";
  if (!c) return;
  const crit = c === "sets" ? await pickSet() : c;
  if (!crit || versionCriteria.includes(crit)) return;
  versionCriteria = [...versionCriteria, crit];
  saveCriteria();
  renderCriteria();
});

// Set names for the chips ("Magic 2010 (M10)"), once Scryfall's set list is
// in; until then the code alone.
let setsByCode = new Map();
const setLabel = (code) => setsByCode.has(code)
  ? `${setsByCode.get(code).name} (${code.toUpperCase()})` : code.toUpperCase();
async function loadSetNames() {
  if (setsByCode.size) return;
  try {
    setsByCode = new Map((await scryfallSets()).map((st) => [st.code, st]));
    renderCriteria();
  } catch { /* chips keep their codes */ }
}

// Popup listing every paper set, newest first, filtered by every word typed
// (name or code). Resolves to "set:<code>", or null when closed.
function pickSet() {
  const dlg = $("set-dialog");
  const search = $("set-search");
  const list = $("set-results");
  const note = (text) => {
    const li = document.createElement("li");
    li.className = "precon-note";
    li.textContent = text;
    return li;
  };
  let sets = null;
  const render = () => {
    if (!sets) return;
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = sets.filter((st) => !versionCriteria.includes(`set:${st.code}`) &&
      words.every((w) => `${st.name} ${st.code}`.toLowerCase().includes(w)));
    list.replaceChildren(...shown.map((st) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "set-item";
      btn.setAttribute("role", "option");
      const icon = document.createElement("img");
      icon.src = st.icon_svg_uri;
      icon.alt = "";
      icon.loading = "lazy";
      const name = document.createElement("span");
      name.className = "set-name";
      name.textContent = st.name;
      const meta = document.createElement("span");
      meta.className = "set-meta";
      meta.textContent = [st.code.toUpperCase(), (st.released_at || "").slice(0, 4)].filter(Boolean).join(" · ");
      btn.append(icon, name, meta);
      btn.addEventListener("click", () => dlg.close(`set:${st.code}`));
      li.append(btn);
      return li;
    }));
    if (!shown.length) list.append(note(t("setdlg.none")));
  };
  search.value = "";
  search.oninput = render;
  // Enter picks the first match
  search.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    list.querySelector(".set-item")?.click();
  };
  list.replaceChildren(note(t("setdlg.loading")));
  scryfallSets().then((all) => {
    sets = all.filter((st) => !st.digital && st.card_count > 0);
    if (!setsByCode.size) setsByCode = new Map(all.map((st) => [st.code, st]));
    render();
  }, (err) => list.replaceChildren(note(t("precon.fail", { msg: err.message }))));
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => {
      const v = dlg.returnValue;
      resolve(v.startsWith("set:") ? v : null);
    }, { once: true });
    dlg.returnValue = "";
    dlg.showModal();
    search.focus();
  });
}
renderCriteria();
if (versionCriteria.some((c) => c.startsWith("set:"))) loadSetNames();

// Source tabs: click, or arrow keys between tabs (one tab stop for the group)
const sourceTabs = [...document.querySelectorAll(".source-tab")];
for (const tab of sourceTabs) {
  tab.addEventListener("click", () => selectSource(tab.dataset.source, true));
  tab.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = sourceTabs[(sourceTabs.indexOf(tab) + step + sourceTabs.length) % sourceTabs.length];
    selectSource(next.dataset.source);
    next.focus();
  });
}
try {
  const stored = localStorage.getItem("mtg-proxy-source");
  if (stored in SOURCES) deckSource = stored;
} catch { /* private mode */ }
showSource();
$("language").addEventListener("change", updateOptionalControls);

// The card language defaults to the interface language, and keeps following
// it until the user picks a card language explicitly.
let cardLangPinned = false;
$("language").addEventListener("change", () => { cardLangPinned = true; });
const syncCardLang = () => {
  if (!cardLangPinned) $("language").value = uiLang;
  updateOptionalControls();
};
syncCardLang();

// Switching the interface language (flag picker in the top-right corner):
// i18n.js retranslates the static markup, the grid is rebuilt here because
// its tiles, section labels and tooltips are created in JS.
document.addEventListener("uilangchange", () => {
  showSource();
  renderCriteria();
  syncCardLang();
  if (cards.length || emptyDeck) renderGrid();
});

// Nothing is persisted (no backend, no storage): warn before leaving once a
// deck has been loaded, so a built-up list isn't lost by accident.
window.addEventListener("beforeunload", (e) => {
  if (cards.length === 0 && !emptyDeck) return;
  e.preventDefault();
  e.returnValue = ""; // required for the native prompt in some browsers
});
