/*!
 * Books Card — a Home Assistant Lovelace card for ebooks and audiobooks,
 * backed by Chaptarr (search/download) and Audiobookshelf (library, reader,
 * player).
 *
 * Requires the companion "Books" integration
 * (https://github.com/hypersonic30/ha-books-integration): it proxies every
 * request, so no Chaptarr API key or Audiobookshelf token ever reaches the
 * browser. Built phone-first for the Home Assistant companion app.
 *
 * License: MIT
 */
"use strict";

// ─────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────

const CARD_VERSION = "0.11.0";
const CARD_TAG = "books-card";
const EDITOR_TAG = "books-card-editor";

const DEFAULT_CONFIG = {
  title: "Bücher",
  default_tab: "library",
  show_search: true,
  show_downloads: true,
  poll_seconds: 10,
  // Order of the Audiobookshelf library chips; the first one opens by default.
  // Matched case-insensitively against library names; unlisted libraries follow.
  library_order: "eBooks, Hörbücher, Hörspiele",
};

const TABS = [
  { key: "library", label: "Bibliothek", icon: "mdi:bookshelf" },
  { key: "search", label: "Suchen", icon: "mdi:magnify", configKey: "show_search" },
  { key: "downloads", label: "Downloads", icon: "mdi:download", configKey: "show_downloads" },
];

// epub.js renders EPUBs into an iframe; JSZip unpacks the EPUB container.
const EPUBJS_URL = "https://cdn.jsdelivr.net/npm/epubjs@0.3.93/dist/epub.min.js";
const JSZIP_URL = "https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js";

const PLAYER_SPEEDS = [0.8, 1, 1.1, 1.25, 1.5, 1.75, 2];
const SYNC_INTERVAL_MS = 15000;
const SIGN_EXPIRY_SECONDS = 24 * 3600;

const READER_THEMES = {
  hell: { body: { background: "#ffffff", color: "#1c1c1e" } },
  sepia: { body: { background: "#f4ecd8", color: "#433422" } },
  dunkel: { body: { background: "#121212", color: "#d7d7d7" } },
};

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

const PERSON_KEY = "bc-person"; // the chosen person chip (browser only; the card works without storage)

function storedGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch (_) {
    return null;
  }
}

function storedSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch (_) {
    /* private window or blocked storage: the choice just is not remembered */
  }
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function qs(params) {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  return parts.length ? `?${parts.join("&")}` : "";
}

function fmtBytes(n) {
  if (!n && n !== 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

function fmtHours(seconds) {
  if (!seconds) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h ? `${h} Std. ${m} Min.` : `${m} Min.`;
}

const NO_PERSON_TEXT = "Für dein Konto ist keine Person angelegt. Bitte den Verwalter, dich in der Books-Integration hinzuzufügen (Einstellungen → Geräte & Dienste → Books → Person hinzufügen).";

function errMessage(err) {
  if (!err) return "Unbekannter Fehler";
  if (typeof err === "string") return err;
  const body = err.body || {};
  if (body.code === "no_person") return NO_PERSON_TEXT; // the integration needs a person for every user of the card
  return body.error || body.message || err.message || err.error || `Fehler ${err.status || ""}`.trim();
}

// tolino-bridge / integration error codes → what the user can do about it
const TOLINO_ERRORS = {
  bad_type: "Die tolino Cloud nimmt nur EPUB und PDF an (MOBI/AZW3 wandelt die Bridge um, dieses Format nicht).",
  no_converter: "Dieses Buch ist kein EPUB. Die Bridge hat keine Umwandlung (Calibre), deshalb lässt es sich nicht senden.",
  convert_failed: "Die Umwandlung nach EPUB ist fehlgeschlagen (bei Kindle-Büchern oft wegen Kopierschutz/DRM).",
  no_ebook: "Zu diesem Titel gibt es keine E-Book-Datei.",
  too_large: "Die Datei ist größer als 100 MB.",
  captcha: "Thalia hat die Anmeldung der Bridge blockiert (Bot-Schutz). Die Bridge versucht es später automatisch erneut.",
  login_backoff: "Die Anmeldung bei Thalia ist gerade pausiert, weil der letzte Versuch scheiterte. Bitte später noch einmal versuchen.",
  rejected: "Thalia hat E-Mail oder Passwort der Bridge abgelehnt.",
  "2fa": "Thalia verlangt einen Bestätigungscode – das kann die Bridge nicht.",
  no_credentials: "In der Bridge sind keine Thalia-Zugangsdaten hinterlegt.",
  no_device: "Im tolino-Konto fehlt das Web-Reader-Gerät. Einmal auf webreader.mytolino.com anmelden.",
  unreachable: "Die tolino-Bridge ist nicht erreichbar.",
  bridge_auth: "Die tolino-Bridge hat den Token der Integration abgelehnt.",
  not_configured: "Die tolino-Bridge ist in der Integration nicht eingerichtet.",
};

// Toniebox: error codes of the integration → what happened
const TONIE_ERRORS = {
  unreachable: "teddyCloud antwortet gerade nicht. Ist der Server an?",
  not_configured: "In Home Assistant ist kein teddyCloud-Server eingerichtet.",
  unknown_figure: "teddyCloud kennt diese Figur nicht mehr.",
  busy: "Zu dieser Figur ist schon ein Hörbuch unterwegs.",
  running: "Die Umwandlung läuft gerade und lässt sich nicht anhalten.",
  no_audio: "Zu diesem Titel gibt es keine Audiodateien.",
  too_long: "Das Hörbuch ist zu lang für eine Figur (höchstens 45 Stunden).",
  no_space: "In Home Assistant ist nicht genug Speicherplatz frei, um das Hörbuch zwischenzulagern.",
  abs_error: "Das Hörbuch ließ sich nicht vollständig aus Audiobookshelf holen.",
  split_failed: "Das Hörbuch ließ sich nicht in seine Kapitel teilen.",
  encode_failed: "teddyCloud konnte die Audiodateien nicht umwandeln.",
  not_playable: "teddyCloud findet das umgewandelte Hörbuch nicht.",
};
const TONIE_MAX_CHAPTERS = 99;

// epub.js navigation tree → flat list with depth, for the reader's chapter list
function flattenToc(items, depth = 0, out = []) {
  for (const item of items || []) {
    const label = String(item.label || "").replace(/\s+/g, " ").trim();
    if (label && item.href) out.push({ label, href: item.href, depth: Math.min(depth, 3) });
    flattenToc(item.subitems, depth + 1, out);
  }
  return out;
}

// toc hrefs are relative to the nav document, the reader's location href to the package root
function sameSection(a, b) {
  const norm = (h) => String(h || "").split("#")[0].replace(/^\.?\//, "");
  const x = norm(a);
  const y = norm(b);
  return !!x && !!y && (x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`));
}

function fmtDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" });
}

// Problems with the bridge / Thalia (not with the book): sending won't work right now, so offer the file instead.
const TOLINO_BRIDGE_PROBLEMS = new Set(["unreachable", "captcha", "login_backoff", "rejected", "2fa", "no_credentials", "no_device", "bridge_auth"]);

function debounce(fn, wait) {
  let t = null;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
  wrapped.flush = (...args) => {
    clearTimeout(t);
    fn(...args);
  };
  return wrapped;
}

const _scriptPromises = {};
function loadScript(url) {
  if (!_scriptPromises[url]) {
    _scriptPromises[url] = new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = url;
      el.async = true;
      el.onload = () => resolve();
      el.onerror = () => {
        delete _scriptPromises[url];
        reject(new Error(`Konnte ${url} nicht laden`));
      };
      document.head.appendChild(el);
    });
  }
  return _scriptPromises[url];
}

// Chaptarr covers are either remote CDN URLs (Hardcover/Goodreads) or
// Chaptarr-local /MediaCover(Proxy) paths, which go through the integration.
function chaptarrCover(book) {
  if (!book) return "";
  // Prefer the provider's original URL: Chaptarr's /MediaCoverProxy paths sit
  // behind its web-UI login and refuse API-key access.
  const img = (book.images || []).find((i) => i.coverType === "cover") || (book.images || [])[0];
  // Hardcover results: book.images only points at the proxy, the real URL sits on the edition.
  const editionUrls = (book.editions || []).map((e) => ((e.images || []).find((i) => i.coverType === "cover") || (e.images || [])[0])?.url);
  const candidates = [img?.remoteUrl, book.remoteCover, ...editionUrls, img?.url].filter(Boolean);
  return candidates.find((u) => /^https?:\/\//.test(u)) || candidates[0] || "";
}

function chaptarrCoverImg(book, lazy = true) {
  const url = chaptarrCover(book);
  if (!url) return "";
  const load = lazy ? ' loading="lazy"' : "";
  if (/^https?:\/\//.test(url)) return `<img src="${esc(url)}" alt=""${load} onerror="this.remove()">`;
  const path = `/api/books/chaptarr-media/${url.replace(/^\/+/, "")}`;
  return `<img data-cover="${esc(path)}" alt=""${load} onerror="this.remove()">`;
}

/** "heute", "morgen", "in 5 Tagen", "vor 3 Tagen", otherwise the date. `iso` is a plain day (2027-06-30), no time zone involved. */
function relativeDay(iso, now = new Date()) {
  const [y, m, d] = String(iso).split("-").map(Number);
  const days = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
  if (Number.isNaN(days)) return "";
  if (days === 0) return "heute";
  if (days === 1) return "morgen";
  if (days === -1) return "gestern";
  if (days > 1 && days <= 14) return `in ${days} Tagen`;
  if (days < -1 && days >= -14) return `vor ${-days} Tagen`;
  return `${days > 0 ? "ab " : ""}${new Date(y, m - 1, d).toLocaleDateString("de-DE", { day: "numeric", month: "long", ...(y === now.getFullYear() ? {} : { year: "numeric" }) })}`;
}

function authorOf(book) {
  return book?.author?.authorName || book?.authorTitle || "";
}

const normKey = (value) =>
  String(value || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Same book from both sources: Goodreads calls it "Nevernight (The Nevernight Chronicle, #1)", Hardcover "Nevernight".
function bookKey(book) {
  const title = String(book?.title || "").replace(/\s*\([^()]*#\s*\d+[^()]*\)\s*$/, "");
  return `${normKey(title)}|${normKey(authorOf(book))}`;
}

/**
 * Chaptarr's book/lookup (Goodreads) and search (Hardcover) each return only a partial list, and different ones
 * (Hazelwood: 5 vs 10 books, 6 titles only in search). Show the union, lookup's version first (German editions).
 * search also carries series and author entries - neither contains books, so they become "search for this" chips.
 */
function mergeSearch(lookupBooks, searchItems) {
  const seen = new Set();
  const books = [];
  for (const book of [...lookupBooks, ...searchItems.filter((i) => i.book).map((i) => i.book)]) {
    if (!book?.title) continue;
    const key = bookKey(book);
    if (seen.has(key)) continue;
    seen.add(key);
    books.push({ book });
  }
  const uniq = (list) => {
    const out = new Map();
    for (const entry of list) if (entry.label && !out.has(normKey(entry.label))) out.set(normKey(entry.label), entry);
    return [...out.values()];
  };
  const series = uniq(searchItems.filter((i) => i.series?.title).map((i) => ({ label: i.series.title, count: i.series.workCount })));
  const authors = uniq(searchItems.filter((i) => i.author?.authorName && !i.book).map((i) => ({ label: i.author.authorName })));
  return { books, series, authors };
}

function queueProgress(item) {
  if (!item.size) return 0;
  return Math.max(0, Math.min(100, Math.round(100 * (1 - (item.sizeleft || 0) / item.size))));
}

// ─────────────────────────────────────────────────────────────────────────
// Styles — same glass language as the Questarr card, phone-first sizing
// ─────────────────────────────────────────────────────────────────────────

const STYLE = `
<style>
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  :host {
    display: block;
    --bc-radius-lg: 26px;
    --bc-radius-md: 16px;
    --bc-radius-sm: 10px;
    --bc-blur: 26px;
    --bc-accent-rgb: 10, 132, 255;
    --bc-accent: var(--primary-color, rgb(var(--bc-accent-rgb)));
    --bc-soft: rgba(128, 128, 128, 0.10);
    --bc-line: rgba(128, 128, 128, 0.18);
    font-family: var(--paper-font-body1_-_font-family, -apple-system, "SF Pro Text", "Segoe UI", system-ui, sans-serif);
  }
  ha-card {
    position: relative; overflow: hidden; border-radius: var(--bc-radius-lg);
    background: rgba(128, 128, 128, 0.14);
    background: color-mix(in srgb, var(--card-background-color, #1c1c1e) 55%, transparent);
    backdrop-filter: blur(var(--bc-blur)) saturate(160%);
    -webkit-backdrop-filter: blur(var(--bc-blur)) saturate(160%);
    border: 1px solid color-mix(in srgb, var(--divider-color, #8e8e93) 55%, transparent);
    box-shadow: 0 20px 45px rgba(0, 0, 0, 0.16), inset 0 1px 1px rgba(255, 255, 255, 0.12);
  }
  ha-card::before {
    content: ""; position: absolute; inset: 0; pointer-events: none; opacity: 0.6;
    background: linear-gradient(120deg, rgba(255,255,255,0.30), rgba(255,255,255,0.05) 35%, transparent 60%);
  }
  .bc-root { position: relative; z-index: 1; display: flex; flex-direction: column; }
  .bc-header { display: flex; align-items: center; gap: 10px; padding: 18px 18px 6px; }
  .bc-title { flex: 1; font-size: 1.35em; font-weight: 700; letter-spacing: -0.01em; color: var(--primary-text-color); }
  .bc-error {
    display: flex; align-items: center; gap: 8px; margin: 10px 16px 0; padding: 10px 14px;
    border-radius: var(--bc-radius-sm); color: white; font-size: 0.9em;
    background: color-mix(in srgb, var(--error-color, #db4437) 85%, transparent);
  }
  .bc-error button, .bc-toast button { margin-left: auto; background: none; border: none; color: inherit; font-size: 1.1em; cursor: pointer; }
  .bc-toast {
    display: flex; align-items: center; gap: 8px; margin: 10px 16px 0; padding: 10px 14px;
    border-radius: var(--bc-radius-sm); font-size: 0.9em; color: var(--primary-text-color);
    background: color-mix(in srgb, var(--success-color, #43a047) 25%, transparent);
    border: 1px solid color-mix(in srgb, var(--success-color, #43a047) 45%, transparent);
  }

  .bc-toast.err {
    background: color-mix(in srgb, var(--error-color, #db4437) 20%, transparent);
    border-color: color-mix(in srgb, var(--error-color, #db4437) 45%, transparent);
  }

  .bc-chip { border: none; cursor: pointer; font: inherit; font-size: 0.85em; }
  .bc-chip ha-icon { --mdc-icon-size: 16px; margin-right: 4px; }

  /* Segmented nav, large enough for thumbs */
  .bc-nav { display: flex; gap: 4px; margin: 8px 16px 0; padding: 4px; border-radius: 999px;
    background: color-mix(in srgb, var(--primary-text-color) 6%, transparent); }
  .bc-nav-btn { flex: 1; display: flex; align-items: center; justify-content: center; gap: 6px;
    min-height: 40px; border: none; border-radius: 999px; background: none; cursor: pointer;
    font-size: 0.9em; font-weight: 600; color: var(--secondary-text-color); }
  .bc-nav-btn ha-icon { --mdc-icon-size: 18px; }
  .bc-nav-btn.active { color: white; background: color-mix(in srgb, var(--bc-accent) 92%, transparent);
    box-shadow: 0 2px 8px rgba(var(--bc-accent-rgb), 0.4); }
  .bc-nav-badge { background: var(--error-color, #db4437); color: white; border-radius: 999px;
    font-size: 0.72em; padding: 1px 6px; }

  .bc-panel { padding: 14px 16px 18px; }
  .bc-section-title { font-size: 0.78em; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase;
    color: var(--secondary-text-color); margin: 16px 2px 8px; }
  .bc-section-title:first-child { margin-top: 2px; }
  .bc-empty, .bc-loading { padding: 26px 8px; text-align: center; color: var(--secondary-text-color); font-size: 0.92em; line-height: 1.5; }

  .bc-chips { display: flex; gap: 6px; overflow-x: auto; padding-bottom: 2px; scrollbar-width: none; }
  .bc-chip { flex: 0 0 auto; min-height: 36px; padding: 6px 14px; border-radius: 999px; cursor: pointer;
    border: 1px solid var(--bc-line); background: var(--bc-soft); color: var(--primary-text-color);
    font-size: 0.88em; font-weight: 600; }
  .bc-chip.active { background: color-mix(in srgb, var(--bc-accent) 90%, transparent); color: white; border-color: transparent; }

  .bc-searchbar { display: flex; gap: 8px; margin: 12px 0 4px; }
  .bc-searchbar input { flex: 1; min-width: 0; min-height: 44px; padding: 10px 16px; border-radius: 999px;
    font-size: 16px; /* ≥16px stops iOS zooming into the field */
    color: var(--primary-text-color); background: var(--bc-soft); border: 1px solid var(--bc-line); }
  .bc-searchbar input:focus { outline: 2px solid color-mix(in srgb, var(--bc-accent) 60%, transparent); }

  .bc-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px;
    padding: 10px 18px; border: none; border-radius: 999px; cursor: pointer; font-size: 0.95em; font-weight: 600;
    color: white; background: color-mix(in srgb, var(--bc-accent) 92%, transparent);
    box-shadow: 0 2px 8px rgba(var(--bc-accent-rgb), 0.35); transition: transform 0.1s ease; }
  .bc-btn:active { transform: scale(0.96); }
  .bc-btn:disabled { opacity: 0.5; transform: none; box-shadow: none; cursor: default; }
  .bc-btn.secondary { color: var(--primary-text-color); background: var(--bc-soft); border: 1px solid var(--bc-line); box-shadow: none; }
  .bc-btn.round { width: 48px; min-width: 48px; padding: 0; }
  .bc-confirm { margin-top: 8px; padding: 10px 12px; border: 1px solid var(--bc-line); border-radius: 12px; background: var(--bc-soft); }
  .bc-confirm label { display: flex; gap: 8px; align-items: flex-start; margin: 6px 0; font-size: 0.9em; cursor: pointer; }
  .bc-confirm input[type=checkbox] { margin-top: 2px; flex: 0 0 auto; }
  .bc-confirm .bc-actions-row { display: flex; gap: 8px; margin-top: 8px; }
  .bc-btn.big { width: 64px; height: 64px; min-width: 64px; }
  .bc-btn ha-icon { --mdc-icon-size: 22px; }
  .bc-btn.big ha-icon { --mdc-icon-size: 34px; }
  .bc-btn.block { width: 100%; }

  /* Cover grid */
  .bc-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); gap: 14px 12px; }
  .bc-tile { cursor: pointer; min-width: 0; -webkit-tap-highlight-color: transparent; }
  .bc-cover { position: relative; aspect-ratio: 2 / 3; border-radius: var(--bc-radius-sm); overflow: hidden;
    background: var(--bc-soft); box-shadow: 0 6px 16px rgba(0,0,0,0.22); }
  .bc-cover.square { aspect-ratio: 1 / 1; }
  .bc-cover img { position: absolute; inset: 0; z-index: 1; width: 100%; height: 100%; object-fit: cover; display: block; }
  .bc-cover .bc-cover-fallback { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    padding: 8px; text-align: center; font-size: 0.75em; color: var(--secondary-text-color); }
  .bc-progressbar { position: absolute; left: 0; right: 0; bottom: 0; height: 4px; background: rgba(0,0,0,0.35); }
  .bc-progressbar > div { height: 100%; background: var(--bc-accent); }
  .bc-tile-title { margin-top: 6px; font-size: 0.82em; font-weight: 600; line-height: 1.25; color: var(--primary-text-color);
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .bc-tile-sub { font-size: 0.74em; color: var(--secondary-text-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bc-row-scroll { display: grid; grid-auto-flow: column; grid-auto-columns: 104px; gap: 12px; overflow-x: auto; padding-bottom: 4px; scrollbar-width: none; }

  /* Lists */
  .bc-list { display: flex; flex-direction: column; gap: 10px; }
  .bc-item { display: flex; gap: 12px; align-items: center; padding: 10px; border-radius: var(--bc-radius-md);
    background: var(--bc-soft); border: 1px solid var(--bc-line); cursor: pointer; }
  .bc-item .bc-cover { width: 52px; flex: 0 0 52px; box-shadow: 0 3px 8px rgba(0,0,0,0.2); }
  .bc-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .bc-item-title { font-weight: 600; font-size: 0.95em; color: var(--primary-text-color); line-height: 1.25;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .bc-item-sub { font-size: 0.8em; color: var(--secondary-text-color); }
  .bc-pills { display: flex; gap: 5px; flex-wrap: wrap; }
  .bc-pill { font-size: 0.7em; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: color-mix(in srgb, var(--primary-text-color) 12%, transparent); color: var(--primary-text-color); }
  .bc-pill.ok { background: rgba(67,160,71,0.25); color: #2e8b32; }
  .bc-pill.info { background: rgba(30,136,229,0.22); color: #1467b3; }
  .bc-pill.warn { background: rgba(251,140,0,0.25); color: #b36200; }
  .bc-meter { height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--primary-text-color) 12%, transparent); overflow: hidden; }
  .bc-meter > div { height: 100%; border-radius: 999px; background: var(--bc-accent); transition: width 0.4s ease; }

  /* Mini player (lives in the card while audio plays) */
  .bc-mini { display: flex; align-items: center; gap: 10px; margin: 12px 16px 0; padding: 8px 10px 8px 8px;
    border-radius: var(--bc-radius-md); cursor: pointer;
    background: color-mix(in srgb, var(--bc-accent) 16%, transparent); border: 1px solid color-mix(in srgb, var(--bc-accent) 35%, transparent); }
  .bc-mini .bc-cover { width: 42px; flex: 0 0 42px; }
  .bc-mini-main { flex: 1; min-width: 0; }
  .bc-mini-title { font-weight: 600; font-size: 0.88em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--primary-text-color); }
  .bc-mini-sub { font-size: 0.75em; color: var(--secondary-text-color); }

  /* Dialogs: native <dialog> + showModal() → top layer, immune to ancestor
     transforms (HA sections view, iOS companion-app WebView). */
  .bc-dialog { padding: 0; border: none; background: transparent; max-width: 100vw; max-height: 100dvh; color: var(--primary-text-color); }
  .bc-dialog::backdrop { background: rgba(0,0,0,0.55); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); }
  .bc-sheet { position: relative; width: min(560px, 100vw); max-height: 92dvh; overflow: hidden; display: flex; flex-direction: column;
    border-radius: var(--bc-radius-lg); background: color-mix(in srgb, var(--card-background-color, #1c1c1e) 94%, transparent);
    box-shadow: 0 30px 60px rgba(0,0,0,0.45); }
  .bc-sheet-scroll { overflow-y: auto; padding: 18px 18px calc(18px + env(safe-area-inset-bottom)); }
  .bc-sheet-close { position: absolute; top: 10px; right: 10px; z-index: 3; }
  .bc-banner { position: absolute; left: 0; right: 0; top: 0; height: 240px; background-size: cover; background-position: center;
    filter: blur(28px) saturate(140%); opacity: 0.5; transform: scale(1.2);
    mask-image: linear-gradient(to bottom, black, transparent); -webkit-mask-image: linear-gradient(to bottom, black, transparent); }
  .bc-detail-top { position: relative; z-index: 1; display: flex; gap: 16px; align-items: flex-end; }
  .bc-detail-top .bc-cover { width: 120px; flex: 0 0 120px; }
  .bc-detail-top > div:last-child { min-width: 0; padding-right: 44px; }
  .bc-detail-title { font-size: 1.25em; font-weight: 700; line-height: 1.2;
    display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
  .bc-detail-sub { color: var(--secondary-text-color); font-size: 0.9em; margin-top: 4px; }
  .bc-actions { position: relative; z-index: 1; display: flex; flex-direction: column; gap: 10px; margin-top: 18px; }
  .bc-actions-row { display: flex; gap: 10px; }
  .tb { position: relative; z-index: 1; margin-top: 14px; }
  .tb-panel { border: 1px solid var(--bc-line); background: var(--bc-soft); border-radius: var(--bc-radius-md, 16px); padding: 14px; }
  .tb-head { display: flex; align-items: center; gap: 8px; font-weight: 700; margin-bottom: 10px; }
  .tb-head span { flex: 1; }
  .tb-x { background: none; border: 0; color: var(--secondary-text-color); cursor: pointer; min-width: 44px; min-height: 44px; margin: -12px -12px -12px 0; }
  .tb-figs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  .tb-fig { display: flex; flex-direction: column; align-items: center; font: inherit; color: inherit; cursor: pointer; text-align: center; padding: 10px 4px; border-radius: 14px; min-width: 0;
    border: 1px solid var(--bc-line); background: color-mix(in srgb, var(--card-background-color) 60%, transparent); }
  .tb-fig:hover, .tb-fig:focus-visible { border-color: var(--bc-accent); }
  .tb-fig:disabled { opacity: 0.5; cursor: default; }
  .tb-fig.last { border-color: var(--bc-accent); }
  .tb-pic { display: inline-grid; place-items: center; width: 52px; height: 52px; border-radius: 50%; overflow: hidden; color: #fff;
    background: hsl(var(--h, 210) 45% 46%); flex: 0 0 auto; }
  .tb-pic img { width: 100%; height: 100%; object-fit: contain; background: #fff; }
  .tb-pic ha-icon { --mdc-icon-size: 28px; }
  .tb-pic.big { width: 60px; height: 60px; }
  .tb-pic.new { background: none; color: inherit; border: 2px dashed var(--bc-line); box-sizing: border-box; }
  .tb-name { display: block; max-width: 100%; font-weight: 600; font-size: 0.88em; margin-top: 6px; overflow: hidden; text-overflow: ellipsis; }
  .tb-now { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-size: 0.72em; line-height: 1.3;
    color: var(--secondary-text-color); padding: 0 2px; }
  .tb-line { display: flex; gap: 12px; align-items: center; }
  .tb-line + .tb-line { margin-top: 12px; }
  .tb-line > div { min-width: 0; flex: 1; }
  .tb-line .bc-btn { flex: 0 0 auto; }
  .tb-sub { font-size: 0.84em; color: var(--secondary-text-color); line-height: 1.45; }
  .tb-warn { color: var(--error-color, #db4437); }
  .tb-bar { height: 6px; border-radius: 3px; background: var(--bc-line); overflow: hidden; margin-top: 12px; }
  .tb-bar i { display: block; height: 100%; background: var(--bc-accent); transition: width 0.3s linear; }
  .tb-input { width: 100%; box-sizing: border-box; margin-top: 10px; min-height: 44px; padding: 8px 12px; font: inherit; font-size: 16px; color: inherit;
    border-radius: 12px; border: 1px solid var(--bc-line); background: var(--card-background-color); }
  .bc-actions-row .bc-btn { flex: 1; }
  .bc-desc { position: relative; z-index: 1; margin-top: 16px; font-size: 0.9em; line-height: 1.55; color: var(--secondary-text-color); }
  .bc-hint { font-size: 0.8em; color: var(--secondary-text-color); line-height: 1.45; margin-top: 8px; }

  /* Full-screen reader & player */
  .bc-full { width: 100vw; height: 100dvh; max-height: 100dvh; border-radius: 0; }
  /* Full-screen sheets: keep the close button clear of the status bar / notch. */
  .bc-full .bc-sheet-close { top: calc(10px + env(safe-area-inset-top)); right: calc(10px + env(safe-area-inset-right)); }
  .bc-reader { display: flex; flex-direction: column; height: 100%; }
  .bc-reader-bar { display: flex; align-items: center; gap: 8px; padding: calc(8px + env(safe-area-inset-top)) 10px 8px;
    background: color-mix(in srgb, var(--card-background-color, #1c1c1e) 96%, transparent); border-bottom: 1px solid var(--bc-line); }
  .bc-reader-title { flex: 1; min-width: 0; font-weight: 600; font-size: 0.9em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bc-reader-view { position: relative; flex: 1; min-height: 0; }
  .bc-reader-view > .bc-epub { position: absolute; inset: 0; }
  .bc-reader-toc { position: absolute; inset: 0; z-index: 5; overflow-y: auto; padding: 10px 12px 16px;
    display: flex; flex-direction: column; gap: 4px; background: var(--card-background-color, #1c1c1e); }
  .bc-toc-item { padding: 11px 12px; border-radius: var(--bc-radius-sm); cursor: pointer; font-size: 0.92em; background: var(--bc-soft); }
  .bc-toc-item.current { background: color-mix(in srgb, var(--bc-accent) 22%, transparent); font-weight: 600; }
  .bc-tapzone { position: absolute; top: 0; bottom: 0; width: 22%; z-index: 2; }
  .bc-tapzone.left { left: 0; } .bc-tapzone.right { right: 0; }
  .bc-reader-foot { display: flex; align-items: center; gap: 10px; padding: 8px 12px calc(8px + env(safe-area-inset-bottom));
    font-size: 0.8em; color: var(--secondary-text-color); border-top: 1px solid var(--bc-line);
    background: color-mix(in srgb, var(--card-background-color, #1c1c1e) 96%, transparent); }
  .bc-reader-foot .bc-meter { flex: 1; }
  .bc-reader-menu { display: flex; gap: 8px; flex-wrap: wrap; padding: 10px 12px; border-bottom: 1px solid var(--bc-line); }

  .bc-player { display: flex; flex-direction: column; align-items: center; gap: 16px; padding: calc(64px + env(safe-area-inset-top)) 22px calc(24px + env(safe-area-inset-bottom)); height: 100%; overflow-y: auto; }
  /* Never let the flex column squash the cover when the chapter list opens. */
  .bc-player > * { flex-shrink: 0; }
  .bc-player.chapters-open .bc-cover { width: min(40vw, 160px); }
  .bc-player .bc-cover { width: min(70vw, 300px); aspect-ratio: 1 / 1; border-radius: var(--bc-radius-md); box-shadow: 0 20px 40px rgba(0,0,0,0.45); }
  .bc-player-title { text-align: center; font-size: 1.15em; font-weight: 700; }
  .bc-player-sub { text-align: center; color: var(--secondary-text-color); font-size: 0.88em; margin-top: -10px; }
  .bc-player-chapter { text-align: center; font-size: 0.85em; color: var(--secondary-text-color); }
  .bc-seek { width: 100%; }
  .bc-seek input[type=range] { width: 100%; accent-color: var(--bc-accent); height: 28px; }
  .bc-seek-times { display: flex; justify-content: space-between; font-size: 0.78em; color: var(--secondary-text-color); font-variant-numeric: tabular-nums; }
  .bc-controls { display: flex; align-items: center; justify-content: center; gap: 18px; }
  .bc-player-extra { display: flex; gap: 10px; flex-wrap: wrap; justify-content: center; }
  .bc-chapters { width: 100%; display: flex; flex-direction: column; gap: 4px; max-height: 40vh; overflow-y: auto; }
  .bc-chapter { display: flex; gap: 10px; padding: 10px 12px; border-radius: var(--bc-radius-sm); cursor: pointer; font-size: 0.88em; background: var(--bc-soft); }
  .bc-chapter.current { background: color-mix(in srgb, var(--bc-accent) 22%, transparent); font-weight: 600; }
  .bc-chapter span:last-child { margin-left: auto; color: var(--secondary-text-color); font-variant-numeric: tabular-nums; }
</style>
`;

// ─────────────────────────────────────────────────────────────────────────
// Card
// ─────────────────────────────────────────────────────────────────────────

class BooksCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = { ...DEFAULT_CONFIG };
    this._hass = null;
    this._connected = false;
    this._skeletonReady = false;
    this._activeTab = DEFAULT_CONFIG.default_tab;
    this._error = null;
    this._toast = null;
    this._pollTimer = null;
    this._signed = new Map(); // path -> Promise<signed path>
    this._busy = new Set();

    // Library (Audiobookshelf)
    this._libraries = [];
    this._libraryId = null;
    this._libraryItems = {}; // libraryId -> items
    this._libraryLoading = false;
    this._libraryFilter = "";
    this._inProgress = [];
    this._progress = {}; // libraryItemId -> mediaProgress
    this._canTag = false; // from /api/books/people: people who are not locked may release books for others
    this._sharedTag = "für alle"; // the "for everybody" tag
    this._restricted = false; // child protection: search, requests and downloads are closed server-side for this person
    this._people = []; // [{name, tag, me}] from /api/books/people; chips per person show when there are two or more
    this._personFilter = storedGet(PERSON_KEY) || "all"; // all | mine | <tag of one person>
    this._detailItemId = null;
    this._detail = null;
    this._tolino = null; // bridge status from /api/books/tolino, refreshed when a detail sheet opens
    this._tolinoCheckedAt = 0;
    this._tb = null; // Toniebox block of the open detail sheet, see _refreshTonie()

    // Search (Chaptarr)
    this._searchDraft = "";
    this._searchQuery = "";
    this._releases = null; // new and announced books by the library's authors (null = not loaded)
    this._releasesAll = false;
    this._searchResults = null;
    this._searchSeries = [];
    this._searchAuthors = [];
    this._searchLoading = false;
    this._searchNotice = null;
    this._addBook = null;

    // Downloads (Chaptarr queue + wanted)
    this._queue = [];
    this._wanted = [];
    this._rescue = { in_progress: [], events: [] };
    this._removeAsk = null; // the trash button of a download was tapped: {kind: "queue"|"wanted", id, title, author, opts: {blocklist, book, author}}
    this._downloadsLoaded = false;

    // Reader
    this._readerItem = null;
    this._readerBook = null;
    this._rendition = null;
    this._readerState = { loading: false, percent: 0, menu: false, fontSize: 110, theme: "hell", error: null };
    this._saveReaderProgress = debounce((cfi, pct) => this._persistReaderProgress(cfi, pct), 2500);

    // Player
    this._player = null; // { item, session, tracks, trackIndex, chapters }
    this._playerOpen = false;
    this._chaptersOpen = false;
    this._lastSyncAt = 0;
    this._listenedSinceSync = 0;
    this._lastTick = null;
  }

  // ── HA lifecycle ────────────────────────────────────────────────────

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first && this._connected) this._initialLoad();
  }

  get hass() {
    return this._hass;
  }

  setConfig(config) {
    if (!config) throw new Error("Invalid configuration");
    const orderChanged = this._config.library_order !== config.library_order;
    this._config = { ...DEFAULT_CONFIG, ...config };
    if (orderChanged && this._libraries.length) {
      this._libraries = this._sortLibraries(this._libraries);
      this._libraryId = this._libraries[0]?.id || null;
      this._loadLibraryItems(this._libraryId);
    }
    if (!this._visibleTabs().find((t) => t.key === this._activeTab)) {
      this._activeTab = this._config.default_tab;
      if (!this._visibleTabs().find((t) => t.key === this._activeTab)) this._activeTab = "library";
    }
    if (this._connected) this._render();
  }

  _eventRoots() {
    return [this.shadowRoot, this._overlayRoot].filter(Boolean);
  }

  connectedCallback() {
    this._connected = true;
    clearTimeout(this._overlayCleanupTimer);
    this._ensureSkeleton();
    if (!this._overlay.isConnected) document.body.appendChild(this._overlay);
    for (const root of this._eventRoots()) {
      root.addEventListener("click", this._handleClick);
      root.addEventListener("input", this._handleInput);
      root.addEventListener("change", this._handleChange);
      root.addEventListener("submit", this._handleSubmit);
    }
    this._render();
    if (this._hass) {
      this._initialLoad();
      this._startPolling();
    }
  }

  disconnectedCallback() {
    this._connected = false;
    clearInterval(this._pollTimer);
    this._pollTimer = null;
    for (const root of this._eventRoots()) {
      root.removeEventListener("click", this._handleClick);
      root.removeEventListener("input", this._handleInput);
      root.removeEventListener("change", this._handleChange);
      root.removeEventListener("submit", this._handleSubmit);
    }
    // A re-insert comes back within the same frame; only a card that is really
    // gone releases its overlay — and never while an audiobook plays or the
    // reader/player is open.
    clearTimeout(this._overlayCleanupTimer);
    this._overlayCleanupTimer = setTimeout(() => {
      const busy = (this._audio && !this._audio.paused) || this._readerDialog?.open || this._playerDialog?.open;
      if (!this._connected && !busy) this._overlay?.remove();
    }, 30000);
  }

  getCardSize() {
    return 8;
  }

  static getConfigElement() {
    return document.createElement(EDITOR_TAG);
  }

  static getStubConfig() {
    return { ...DEFAULT_CONFIG };
  }

  _visibleTabs() {
    return TABS.filter((t) => (!t.configKey || this._config[t.configKey]) && !(this._restricted && t.key !== "library"));
  }

  _setRestricted(value) {
    if (this._restricted === value) return;
    this._restricted = value;
    if (value && this._activeTab !== "library") this._activeTab = "library";
    this._render();
  }

  _initialLoad() {
    if (this._initialLoaded) return;
    this._initialLoaded = true;
    this._loadLibraries();
    this._loadPeople();
    this._loadDownloads();
    this._startPolling();
  }

  _startPolling() {
    clearInterval(this._pollTimer);
    this._pollTimer = setInterval(() => this._poll(), Math.max(5, this._config.poll_seconds) * 1000);
  }

  _poll() {
    if (document.hidden) return;
    // Downloads are cheap and are what people watch while waiting; the
    // library refreshes less often and only while it's visible.
    if (!this._restricted) this._loadDownloads(true);
    this._pollCount = (this._pollCount || 0) + 1;
    if (this._activeTab === "library" && this._pollCount % 6 === 0) this._loadLibraryItems(this._libraryId, true);
  }

  // ── Networking ──────────────────────────────────────────────────────

  async _api(method, path, body) {
    try {
      return await this._hass.callApi(method, path, body);
    } catch (err) {
      if (err?.status === 401 && this._hass?.connection?.refreshAccessToken) {
        try {
          await this._hass.connection.refreshAccessToken();
        } catch (_) {
          /* retry with whatever token we have */
        }
        return this._hass.callApi(method, path, body);
      }
      throw err;
    }
  }

  _chaptarr(method, path, body) {
    return this._api(method, `books/chaptarr/${path}`, body);
  }

  _abs(method, path, body) {
    return this._api(method, `books/abs/${path}`, body);
  }

  // <img>/<audio> can't send a bearer header, so they get HA signed paths.
  _sign(path) {
    if (!this._signed.has(path)) {
      const p = this._hass
        .callWS({ type: "auth/sign_path", path, expires: SIGN_EXPIRY_SECONDS })
        .then((r) => r.path)
        .catch((err) => {
          this._signed.delete(path);
          throw err;
        });
      this._signed.set(path, p);
    }
    return this._signed.get(path);
  }

  _absCoverPath(itemId, width = 300) {
    return `/api/books/abs/items/${itemId}/cover?width=${width}&format=webp`;
  }

  // Covers are rendered with data-cover and filled in after signing, so a
  // re-render never waits on the websocket.
  _hydrateCovers(root) {
    root.querySelectorAll("img[data-cover]").forEach((img) => {
      const path = img.dataset.cover;
      const cached = this._signedCache?.get(path);
      if (cached) {
        if (img.getAttribute("src") !== cached) img.setAttribute("src", cached);
        return;
      }
      this._sign(path)
        .then((signed) => {
          this._signedCache = this._signedCache || new Map();
          this._signedCache.set(path, signed);
          img.setAttribute("src", signed);
        })
        .catch(() => img.remove());
    });
  }

  _setError(err, context) {
    const message = errMessage(err);
    this._error = context ? `${context}: ${message}` : message;
    console.error("[books-card]", context || "", err); // eslint-disable-line no-console
    this._render();
  }

  _showToast(text) {
    this._toast = text;
    this._render();
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this._toast = null;
      this._render();
    }, 6000);
  }

  // ── Delegated events (data-action="x" → _onAction_x) ────────────────

  _handleClick = (ev) => {
    const el = ev.target.closest("[data-action]");
    if (!el) return;
    const handler = this[`_onAction_${el.dataset.action}`];
    if (typeof handler === "function") {
      ev.preventDefault();
      handler.call(this, el, ev);
    }
  };

  _handleInput = (ev) => {
    const el = ev.target.closest("[data-input]");
    if (!el) return;
    const handler = this[`_onInput_${el.dataset.input}`];
    if (typeof handler === "function") handler.call(this, el, ev);
  };

  _handleChange = (ev) => {
    const el = ev.target.closest("[data-change]");
    if (!el) return;
    const handler = this[`_onChange_${el.dataset.change}`];
    if (typeof handler === "function") handler.call(this, el, ev);
  };

  _handleSubmit = (ev) => {
    const el = ev.target.closest("[data-submit]");
    if (!el) return;
    ev.preventDefault();
    const handler = this[`_onSubmit_${el.dataset.submit}`];
    if (typeof handler === "function") handler.call(this, el, ev);
  };

  _onAction_dismissError() {
    this._error = null;
    this._render();
  }

  _onAction_dismissToast() {
    this._toast = null;
    this._render();
  }

  _onAction_switchTab(el) {
    this._activeTab = el.dataset.tab;
    this._render();
    if (this._activeTab === "downloads") this._loadDownloads();
    if (this._activeTab === "search") this._loadReleases();
  }

  // ── Skeleton & rendering ────────────────────────────────────────────
  // The shell is re-rendered via innerHTML; the dialogs and the <audio>
  // element are created once and never torn down, so playback and open
  // popups survive every background refresh.

  _ensureSkeleton() {
    if (this._skeletonReady) return;
    this._skeletonReady = true;
    this.shadowRoot.innerHTML = `${STYLE}<ha-card><div class="bc-root" id="bc-shell"></div></ha-card>`;
    this._shellEl = this.shadowRoot.getElementById("bc-shell");

    // Dialogs and <audio> live in an overlay attached to <body>, not inside the
    // card: HA's dashboard layouts detach and re-insert card elements (resize,
    // rotation, returning to the iOS app), and a modal <dialog> that is moved
    // like that silently drops out of the top layer — the reader looked
    // "closed". The overlay never moves, so reader and player survive it.
    this._overlay = document.createElement("div");
    this._overlay.className = "books-card-overlay";
    const overlayRoot = this._overlay.attachShadow({ mode: "open" });
    overlayRoot.innerHTML = `
      ${STYLE}
      <dialog class="bc-dialog" id="bc-detail"></dialog>
      <dialog class="bc-dialog" id="bc-add"></dialog>
      <dialog class="bc-dialog" id="bc-reader"></dialog>
      <dialog class="bc-dialog" id="bc-player"></dialog>
      <audio id="bc-audio" preload="metadata" playsinline></audio>
    `;
    this._overlayRoot = overlayRoot;
    document.body.appendChild(this._overlay);
    const $ = (id) => overlayRoot.getElementById(id);
    this._detailDialog = $("bc-detail");
    this._addDialog = $("bc-add");
    this._readerDialog = $("bc-reader");
    this._playerDialog = $("bc-player");
    this._audio = $("bc-audio");

    this._wireDialog(this._detailDialog, () => {
      this._detailItemId = null;
      this._detail = null;
      this._tolinoNotice = null;
    });
    this._wireDialog(this._addDialog, () => {
      this._addBook = null;
    });
    this._wireDialog(this._readerDialog, () => this._closeReader(), false);
    this._wireDialog(this._playerDialog, () => {
      this._playerOpen = false;
    });
    this._wireAudio();
  }

  _wireDialog(dialog, onClose, lightDismiss = true) {
    if (lightDismiss) {
      dialog.addEventListener("click", (ev) => {
        if (ev.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
        if (!inside) dialog.close();
      });
    }
    dialog.addEventListener("close", () => {
      onClose();
      this._render();
    });
  }

  _render() {
    if (!this._skeletonReady) return;
    const root = this.shadowRoot;
    const active = root.activeElement;
    const focusId = active?.dataset?.focusId;
    const selStart = active?.selectionStart;
    const selEnd = active?.selectionEnd;

    // Skip identical re-renders (background polls): keeps scroll positions
    // and loaded cover images instead of rebuilding the DOM every 10 s.
    const shellHtml = this._renderShell();
    if (shellHtml !== this._shellHtml) {
      this._shellHtml = shellHtml;
      this._shellEl.innerHTML = shellHtml;
    }
    this._syncDialog(this._detailDialog, this._detailItemId, () => this._renderDetail());
    this._syncDialog(this._addDialog, this._addBook, () => this._renderAdd());
    this._syncDialog(this._playerDialog, this._playerOpen && this._player, () => this._renderPlayer(), true);
    this._hydrateCovers(root);
    if (this._overlayRoot) this._hydrateCovers(this._overlayRoot);

    if (focusId) {
      const el = root.querySelector(`[data-focus-id="${focusId}"]`);
      if (el) {
        el.focus();
        try {
          if (typeof selStart === "number") el.setSelectionRange(selStart, selEnd);
        } catch (_) {
          /* not all inputs support selection */
        }
      }
    }
  }

  // patchOnly: the player dialog updates in place (seek bar/time) instead of
  // being rebuilt, so a drag on the range input isn't interrupted.
  _syncDialog(dialog, open, render, patchOnly = false) {
    if (open) {
      if (!patchOnly || !dialog.open || !dialog.firstElementChild) {
        const html = render();
        if (html !== dialog._html || !dialog.firstElementChild) {
          dialog._html = html;
          dialog.innerHTML = html;
        }
      }
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }

  // Rebuilding a dialog's markup drops the signed src of every <img data-cover>; load them again.
  _setDialogHtml(dialog, html) {
    dialog.innerHTML = html;
    this._hydrateCovers(dialog);
  }

  _renderShell() {
    const tabs = this._visibleTabs();
    const activeDownloads = this._queue.length;
    const nav =
      tabs.length > 1
        ? `<div class="bc-nav">${tabs
            .map(
              (t) => `<button class="bc-nav-btn ${t.key === this._activeTab ? "active" : ""}" data-action="switchTab" data-tab="${t.key}">
                <ha-icon icon="${t.icon}"></ha-icon><span>${t.label}</span>
                ${t.key === "downloads" && activeDownloads ? `<span class="bc-nav-badge">${activeDownloads}</span>` : ""}
              </button>`
            )
            .join("")}</div>`
        : "";
    return `
      <div class="bc-header"><div class="bc-title">${esc(this._config.title)}</div></div>
      ${this._error ? `<div class="bc-error"><ha-icon icon="mdi:alert-circle"></ha-icon><span>${esc(this._error)}</span><button data-action="dismissError">✕</button></div>` : ""}
      ${this._toast ? `<div class="bc-toast"><ha-icon icon="mdi:check-circle"></ha-icon><span>${esc(this._toast)}</span><button data-action="dismissToast">✕</button></div>` : ""}
      ${this._renderMiniPlayer()}
      ${nav}
      <div class="bc-panel">${this._renderPanel()}</div>
    `;
  }

  _renderPanel() {
    if (this._activeTab === "search") return this._renderSearch();
    if (this._activeTab === "downloads") return this._renderDownloads();
    return this._renderLibrary();
  }

  _coverHtml(itemId, { title = "", square = false, progress = null } = {}) {
    return `<div class="bc-cover ${square ? "square" : ""}">
      <div class="bc-cover-fallback">${esc(title)}</div>
      ${itemId ? `<img data-cover="${esc(this._absCoverPath(itemId))}" alt="" loading="lazy" onerror="this.remove()">` : ""}
      ${progress ? `<div class="bc-progressbar"><div style="width:${Math.round(progress * 100)}%"></div></div>` : ""}
    </div>`;
  }

  // ── Library (Audiobookshelf) ────────────────────────────────────────

  async _loadLibraries() {
    try {
      const data = await this._abs("GET", "libraries");
      this._libraries = this._sortLibraries((data.libraries || []).filter((l) => l.mediaType === "book"));
      if (!this._libraries.find((l) => l.id === this._libraryId)) this._libraryId = this._libraries[0]?.id || null;
      this._render();
      await Promise.all([this._loadLibraryItems(this._libraryId), this._loadProgress()]);
    } catch (err) {
      this._setError(err, "Audiobookshelf");
    }
  }

  async _loadPeople() {
    try {
      const body = await this._api("GET", "books/people");
      this._people = body.people || [];
      this._canTag = !!body.can_tag;
      if (body.shared_tag) this._sharedTag = body.shared_tag;
      if (body.restricted) this._setRestricted(true);
    } catch (_) {
      this._people = []; // older integration without the endpoint → no person chips
    }
    this._render();
  }

  // One library for everybody; a book "für Anna" carries that tag. Books without any person tag (the old stock) are for everybody.
  _personTags() {
    return new Set(this._people.map((p) => p.tag));
  }

  // "Für wen?": release a book for a person or for everybody (the tags a limited Audiobookshelf user is allowed to see).
  _renderTagBlock(item) {
    if (!this._canTag || !this._people.length) return "";
    const have = new Set(item.media?.tags || []);
    const chip = (tag, label) =>
      `<button class="bc-chip ${have.has(tag) ? "active" : ""}" data-action="toggleTag" data-id="${esc(item.id)}" data-tag="${esc(tag)}" ${
        this._busy.has(`tag-${item.id}-${tag}`) ? "disabled" : ""}>${esc(label)}</button>`;
    return `<div class="bc-section-title" style="margin-top:14px">Für wen?</div>
      <div class="bc-chips bc-tagchips">${this._people.map((p) => chip(p.tag, p.name)).join("")}${chip(this._sharedTag, "Alle")}</div>
      <div class="bc-hint">Gesperrte Personen sehen nur Bücher mit ihrem Namen oder „Alle“.</div>`;
  }

  async _onAction_toggleTag(el) {
    const { id, tag } = el.dataset;
    const key = `tag-${id}-${tag}`;
    if (this._busy.has(key) || !this._detail || this._detail.id !== id) return;
    const on = !(this._detail.media?.tags || []).includes(tag);
    this._busy.add(key);
    this._render();
    try {
      const res = await this._api("POST", "books/tags", { item_id: id, tag, tagged: on });
      const relevant = new Set([...this._people.map((p) => p.tag), this._sharedTag]);
      const merge = (media) => {
        if (media) media.tags = [...(media.tags || []).filter((t) => !relevant.has(t)), ...(res.tags || [])];
      };
      merge(this._detail.media);
      for (const list of Object.values(this._libraryItems)) list.filter((i) => i.id === id).forEach((i) => merge(i.media));
    } catch (err) {
      this._setError(err, "Freigabe");
    } finally {
      this._busy.delete(key);
      this._render();
    }
  }

  _byPerson(items) {
    if (this._people.length < 2) return items;
    const all = this._personTags();
    const mine = this._people.find((p) => p.me)?.tag;
    const f = this._personFilter;
    const tagsOf = (i) => (i.media?.tags || []).filter((t) => all.has(t));
    if (f === "mine") return items.filter((i) => !tagsOf(i).length || tagsOf(i).includes(mine));
    if (all.has(f)) return items.filter((i) => tagsOf(i).includes(f));
    return items;
  }

  _personChips() {
    if (this._people.length < 2) return "";
    const f = this._personFilter === "mine" || this._personTags().has(this._personFilter) ? this._personFilter : "all";
    const chip = (id, label) =>
      `<button class="bc-chip ${f === id ? "active" : ""}" data-action="selectPerson" data-id="${esc(id)}">${esc(label)}</button>`;
    return `<div class="bc-chips bc-people">${chip("all", "Alle")}${chip("mine", "Für mich")}${this._people
      .filter((p) => !p.me)
      .map((p) => chip(p.tag, p.name))
      .join("")}</div>`;
  }

  _onAction_selectPerson(el) {
    this._personFilter = el.dataset.id;
    storedSet(PERSON_KEY, this._personFilter);
    this._render();
  }

  _sortLibraries(libraries) {
    const order = String(this._config.library_order || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const rank = (lib) => {
      const i = order.indexOf((lib.name || "").trim().toLowerCase());
      return i === -1 ? order.length + (lib.displayOrder || 0) / 1000 : i;
    };
    return [...libraries].sort((a, b) => rank(a) - rank(b));
  }

  async _loadProgress() {
    try {
      const [me, inProgress] = await Promise.all([this._abs("GET", "me"), this._abs("GET", "me/items-in-progress")]);
      this._progress = {};
      (me.mediaProgress || []).forEach((p) => {
        this._progress[p.libraryItemId] = p;
      });
      this._inProgress = inProgress.libraryItems || [];
      this._render();
    } catch (err) {
      console.warn("[books-card] progress", err); // eslint-disable-line no-console
    }
  }

  async _loadLibraryItems(libraryId, quiet = false) {
    if (!libraryId) return;
    if (!quiet) {
      this._libraryLoading = !this._libraryItems[libraryId];
      this._render();
    }
    try {
      const data = await this._abs(
        "GET",
        `libraries/${libraryId}/items${qs({ limit: 500, minified: 1, sort: "addedAt", desc: 1 })}`
      );
      this._libraryItems[libraryId] = data.results || [];
    } catch (err) {
      if (!quiet) this._setError(err, "Bibliothek");
    }
    this._libraryLoading = false;
    this._render();
  }

  _isEbookItem(item) {
    const m = item.media || {};
    return !m.numAudioFiles && !m.numTracks && !m.duration;
  }

  _onAction_selectLibrary(el) {
    this._libraryId = el.dataset.id;
    this._render();
    this._loadLibraryItems(this._libraryId);
  }

  _onInput_libraryFilter(el) {
    this._libraryFilter = el.value;
    this._render();
  }

  _renderLibrary() {
    if (!this._libraries.length) {
      return `<div class="bc-loading">${this._error ? "Audiobookshelf nicht erreichbar." : "Lade Bibliothek…"}</div>`;
    }
    const chips = `<div class="bc-chips">${this._libraries
      .map(
        (l) =>
          `<button class="bc-chip ${l.id === this._libraryId ? "active" : ""}" data-action="selectLibrary" data-id="${l.id}">${esc(l.name)}</button>`
      )
      .join("")}</div>`;

    const continueItems = this._byPerson(this._inProgress.filter((i) => i.libraryId === this._libraryId));
    const continueHtml = continueItems.length
      ? `<div class="bc-section-title">Weiter</div>
         <div class="bc-row-scroll">${continueItems.map((i) => this._renderTile(i)).join("")}</div>`
      : "";

    const items = this._libraryItems[this._libraryId];
    let body;
    if (this._libraryLoading || !items) body = `<div class="bc-loading">Lade…</div>`;
    else {
      const f = this._libraryFilter.trim().toLowerCase();
      const people = this._byPerson(items);
      const shown = f
        ? people.filter((i) => {
            const m = i.media.metadata;
            return [m.title, m.authorName, m.seriesName, m.narratorName].some((v) => (v || "").toLowerCase().includes(f));
          })
        : people;
      body = shown.length
        ? `<div class="bc-grid">${shown.map((i) => this._renderTile(i)).join("")}</div>`
        : `<div class="bc-empty">${f ? "Nichts gefunden." : "Hier ist noch nichts.<br>Neue Bücher findest du unter „Suchen“."}</div>`;
    }

    return `${chips}${this._personChips()}
      <div class="bc-searchbar"><input type="search" placeholder="In der Bibliothek suchen" value="${esc(this._libraryFilter)}"
        data-input="libraryFilter" data-focus-id="libfilter" autocomplete="off"></div>
      ${continueHtml}
      <div class="bc-section-title">${items ? `${this._byPerson(items).length} Titel` : ""}</div>
      ${body}`;
  }

  _renderTile(item) {
    const m = item.media.metadata;
    const progress = this._progress[item.id];
    const pct = progress ? progress.progress || progress.ebookProgress || 0 : 0;
    return `<div class="bc-tile" data-action="openDetail" data-id="${item.id}">
      ${this._coverHtml(item.id, { title: m.title, square: !this._isEbookItem(item), progress: pct > 0 && pct < 1 ? pct : null })}
      <div class="bc-tile-title">${esc(m.title)}</div>
      <div class="bc-tile-sub">${esc(m.authorName || "")}</div>
    </div>`;
  }

  // ── Detail sheet ────────────────────────────────────────────────────

  async _onAction_openDetail(el) {
    this._detailItemId = el.dataset.id;
    this._detail = null;
    this._tb = null;
    this._render();
    this._refreshTolino();
    try {
      this._detail = await this._abs("GET", `items/${this._detailItemId}?expanded=1&include=progress`);
    } catch (err) {
      this._detailItemId = null;
      this._setError(err, "Titel laden");
      return;
    }
    this._render();
    if (this._detail?.media?.duration > 0) this._refreshTonie();
  }

  _onAction_closeDialog(el) {
    el.closest("dialog")?.close();
  }

  _renderDetail() {
    const close = `<button class="bc-btn secondary round bc-sheet-close" data-action="closeDialog" aria-label="Schließen"><ha-icon icon="mdi:close"></ha-icon></button>`;
    const item = this._detail;
    if (!item) return `<div class="bc-sheet">${close}<div class="bc-sheet-scroll"><div class="bc-loading">Lade…</div></div></div>`;
    const media = item.media || {};
    const m = media.metadata || {};
    const isAudio = (media.tracks || []).length > 0 || media.duration > 0;
    const hasEbook = !!media.ebookFile;
    // The in-card reader (epub.js) only opens EPUB; MOBI/AZW3 (Chaptarr's fallback formats) can still go to tolino.
    const ebookFormat = String(media.ebookFile?.ebookFormat || media.ebookFormat || "epub").toLowerCase();
    const readable = ebookFormat === "epub";
    const progress = this._progress[item.id] || item.userMediaProgress;
    const series = (m.series || []).map((s) => `${s.name}${s.sequence ? ` #${s.sequence}` : ""}`).join(", ");
    const narrators = (m.narrators || []).join(", ");
    const facts = [
      series && `<span class="bc-pill info">${esc(series)}</span>`,
      isAudio && media.duration ? `<span class="bc-pill">${esc(fmtHours(media.duration))}</span>` : "",
      m.publishedYear ? `<span class="bc-pill">${esc(m.publishedYear)}</span>` : "",
      progress?.isFinished ? `<span class="bc-pill ok">Beendet</span>` : "",
      progress && !progress.isFinished && (progress.progress || progress.ebookProgress)
        ? `<span class="bc-pill info">${Math.round(100 * (progress.progress || progress.ebookProgress))} %</span>`
        : "",
    ].join("");
    const coverPath = this._absCoverPath(item.id, 600);
    const cachedCover = this._signedCache?.get(coverPath);

    const actions = [];
    if (isAudio) {
      const resume = progress?.currentTime > 30 && !progress?.isFinished;
      actions.push(`<button class="bc-btn block" data-action="startPlayback" data-id="${item.id}">
        <ha-icon icon="mdi:play"></ha-icon>${resume ? `Weiterhören (${esc(fmtDuration(progress.currentTime))})` : "Anhören"}</button>`);
    }
    if (hasEbook) {
      const resume = progress?.ebookLocation && !progress?.isFinished;
      actions.push(readable
        ? `<button class="bc-btn block" data-action="openReader" data-id="${item.id}">
        <ha-icon icon="mdi:book-open-page-variant"></ha-icon>${resume ? "Weiterlesen" : "Lesen"}</button>`
        : `<div class="bc-hint" style="margin:0 0 8px">Dieses Buch liegt als ${esc(ebookFormat.toUpperCase())} vor und lässt sich hier nicht lesen. Über „An tolino“ kommt es als EPUB auf den Reader${this._tolino?.enabled ? " (wird dabei umgewandelt)" : ""}.</div>`);
      const cloud = !!this._tolino?.enabled;
      const sentAt = cloud ? this._tolino.sent?.[item.id]?.at : null;
      const notice = this._tolinoNotice?.id === item.id ? this._tolinoNotice : null;
      actions.push(`<div class="bc-actions-row">
        <button class="bc-btn secondary" data-action="sendToTolino" data-id="${item.id}" ${this._busy.has(`tolino-${item.id}`) ? "disabled" : ""}>
          <ha-icon icon="${cloud ? "mdi:cloud-upload-outline" : "mdi:export-variant"}"></ha-icon>${this._busy.has(`tolino-${item.id}`) && cloud ? "Wird gesendet…" : sentAt ? "Erneut an tolino" : "An tolino"}</button>
      </div>
      ${notice
        ? `<div class="bc-toast${notice.error ? " err" : ""}" style="margin:4px 0 0"><ha-icon icon="${notice.error ? "mdi:alert-circle-outline" : cloud ? "mdi:cloud-check-outline" : "mdi:download"}"></ha-icon><span>${esc(notice.text)}</span></div>${notice.fallback ? `<button class="bc-btn secondary" style="margin-top:6px" data-action="sendToTolinoFile" data-id="${item.id}"><ha-icon icon="mdi:download"></ha-icon>Stattdessen als Datei laden</button>` : ""}`
        : cloud
          ? `<div class="bc-hint">${sentAt ? `Schon in deiner tolino Cloud (gesendet am ${esc(fmtDate(sentAt))}). „Erneut“ ersetzt die Kopie dort.` : "„An tolino“ lädt das Buch in deine tolino Cloud. In der tolino-App dann Menü → Synchronisieren."}${this._tolino.reachable === false ? " Die Bridge ist gerade nicht erreichbar." : this._tolino.logged_in === false ? " Die Bridge ist noch nicht bei Thalia angemeldet – sie versucht es beim Senden selbst." : ""}</div>`
          : `<div class="bc-hint">„An tolino“ lädt das Buch herunter bzw. öffnet das Teilen-Menü. In der tolino-App dann auf Hochladen tippen, damit es auf den Reader kommt.</div>`}`);
    }

    return `<div class="bc-sheet">
      ${close}
      <div class="bc-banner" style="${cachedCover ? `background-image:url('${esc(cachedCover)}')` : ""}"></div>
      <div class="bc-sheet-scroll">
        <div class="bc-detail-top">
          ${this._coverHtml(item.id, { title: m.title, square: isAudio })}
          <div>
            <div class="bc-detail-title">${esc(m.title)}</div>
            <div class="bc-detail-sub">${esc((m.authors || []).map((a) => a.name).join(", ") || m.authorName || "")}</div>
            ${narrators ? `<div class="bc-detail-sub">gelesen von ${esc(narrators)}</div>` : ""}
          </div>
        </div>
        <div class="bc-pills" style="position:relative;z-index:1;margin-top:12px">${facts}</div>
        <div class="bc-actions">${actions.join("") || `<div class="bc-empty">Keine lesbare oder hörbare Datei gefunden.</div>`}</div>
        ${this._renderTonieBlock(item)}
        ${this._renderTagBlock(item)}
        ${m.description ? `<div class="bc-desc">${esc(m.description.replace(/<[^>]+>/g, " "))}</div>` : ""}
      </div>
    </div>`;
  }

  // ── Toniebox: an audiobook on a figure (teddyCloud, through the integration) ──
  //
  // this._tb = {id, jobs, figures (this book is on them), step: null|"pick"|"confirm", all (every figure), fig, name, learn, error, sending}
  // Hidden unless the integration says `enabled`.

  async _refreshTonie() {
    const id = this._detailItemId;
    clearTimeout(this._tbTimer);
    if (!id) return;
    const picking = this._tb?.step === "pick";
    try {
      const [status, list] = await Promise.all([
        this._api("GET", `books/toniebox?item_id=${encodeURIComponent(id)}`),
        picking ? this._api("GET", "books/toniebox?figures=1") : null,
      ]);
      if (this._detailItemId !== id) return;
      if (!status?.enabled) return;
      this._tb = { step: null, ...this._tb, id, jobs: status.jobs || [], figures: status.figures || [] };
      if (list) this._tb = { ...this._tb, all: list.figures || [], error: null };
    } catch (err) {
      if (this._detailItemId !== id || !this._tb) return; // an integration without this endpoint: nothing to show
      if (picking) this._tb = { ...this._tb, error: this._tonieError(err) };
    }
    clearTimeout(this._tbTimer);
    const busy = this._tb.jobs.some((j) => j.state !== "failed");
    if (busy || this._tb.step === "pick") this._tbTimer = setTimeout(() => this._tonieTick(), 3000);
    this._render();
  }

  _tonieTick() {
    if (!this._detailDialog?.open || !this._connected) return; // opening the sheet starts it again
    if (document.hidden) this._tbTimer = setTimeout(() => this._tonieTick(), 3000);
    else this._refreshTonie();
  }

  _tonieError(err) {
    return TONIE_ERRORS[err?.body?.code] || errMessage(err);
  }

  _toniePic(fig, big) {
    const hue = [...String(fig.id)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
    return `<span class="tb-pic${big ? " big" : ""}" style="--h:${hue}">${
      fig.picture ? `<img src="${esc(fig.picture)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<ha-icon icon="mdi:chess-pawn"></ha-icon>`}</span>`;
  }

  _tonieName(fig) {
    return fig.name || `Figur …${fig.short}`;
  }

  _renderTonieBlock(item) {
    const tb = this._tb;
    if (!tb || tb.id !== item.id) return "";
    return `<div class="tb">${tb.step === "pick" ? this._renderToniePick(tb) : tb.step === "confirm" ? this._renderTonieConfirm(tb, item) : this._renderTonieState(tb, item)}</div>`;
  }

  _renderTonieState(tb, item) {
    const btn = (action, icon, label, attrs = "", cls = "secondary") =>
      `<button class="bc-btn ${cls}" data-action="${action}" ${attrs} ${tb.sending ? "disabled" : ""}><ha-icon icon="${icon}"></ha-icon>${label}</button>`;
    const error = tb.error ? `<div class="bc-toast err" style="margin:10px 0 0"><ha-icon icon="mdi:alert-circle-outline"></ha-icon><span>${esc(tb.error)}</span></div>` : "";
    const jobs = tb.jobs.map((job) => {
      if (job.state === "failed")
        return `<div class="tb-line"><div><b class="tb-warn">Hat nicht geklappt: ${esc(job.figure_name)}</b><div class="tb-sub">${esc(TONIE_ERRORS[job.code] || "Unerwarteter Fehler. Einzelheiten stehen im Protokoll von Home Assistant.")}</div></div></div>
          <div class="bc-actions-row" style="margin-top:12px">${btn("tbDismiss", "mdi:close", "Verwerfen", `data-job="${esc(job.id)}"`)}${btn("tbPick", "mdi:refresh", "Nochmal")}</div>`;
      if (job.state === "waiting")
        return `<div class="tb-line"><div><b>Wartet: ${esc(job.figure_name)}</b><div class="tb-sub">${job.ahead ? `Vorher ${job.ahead === 1 ? "ist noch ein Hörbuch" : `sind noch ${job.ahead} Hörbücher`} dran.` : "Geht gleich los."}</div></div>
          <button class="bc-btn secondary round" data-action="tbDismiss" data-job="${esc(job.id)}" aria-label="Abbrechen" ${tb.sending ? "disabled" : ""}><ha-icon icon="mdi:close"></ha-icon></button></div>`;
      const what = { fetch: "Hörbuch wird geholt", upload: "Wird an teddyCloud übergeben", assign: "Wird auf die Figur gelegt" }[job.step]
        || (job.step === "convert" ? `Wird umgewandelt, Kapitel ${Number(job.chapter) || 1} von ${Number(job.chapters) || 1}` : "Geht gleich los");
      const left = job.left_s >= 90 ? `Noch etwa ${job.left_s >= 5400 ? `${(job.left_s / 3600).toFixed(1).replace(".", ",")} Stunden` : `${Math.round(job.left_s / 60)} Minuten`}. ` : job.left_s ? "Gleich fertig. " : "";
      return `<div class="tb-line"><div><b>${esc(what)}</b><div class="tb-sub">${esc(job.figure_name)}. ${left}Du kannst die Karte schließen.</div></div></div>
        <div class="tb-bar" role="progressbar" aria-valuenow="${Number(job.percent) || 0}" aria-valuemin="0" aria-valuemax="100"><i style="width:${Number(job.percent) || 0}%"></i></div>`;
    }).join("");
    const on = tb.figures.map((f) => `<div class="tb-line"><div><b>Liegt auf: ${esc(f.name)}</b></div>${btn("tbOff", "mdi:undo", "Lösen", `data-fig="${esc(f.id)}"`)}</div>`).join("");
    const busy = tb.jobs.some((j) => j.state !== "failed");
    if (jobs || on)
      return `<div class="tb-panel">${jobs}${jobs && on ? `<div style="height:14px"></div>` : ""}${on}
        ${on ? `<div class="bc-hint">Spielt die Box noch etwas anderes, halte ein Ohr etwa drei Sekunden gedrückt, bis ein Ton kommt. Dann fragt sie nach Neuem.</div>` : ""}
        ${!busy && on ? `<div class="bc-actions-row" style="margin-top:12px">${btn("tbPick", "mdi:plus", "Auf eine weitere Figur")}</div>` : ""}</div>${error}`;
    const n = (item.media.chapters || []).length || (item.media.tracks || []).length;
    return `<div class="bc-actions-row">${btn("tbPick", "mdi:cube-send", "Auf die Toniebox")}</div>
      <div class="bc-hint">Legt das Hörbuch auf eine Figur.${n > TONIE_MAX_CHAPTERS ? ` Aus den ${n} Kapiteln werden ${TONIE_MAX_CHAPTERS}, mehr kann die Box nicht.` : n > 1 ? ` Die ${n} Kapitel bleiben erhalten.` : ""}</div>${error}`;
  }

  _tonieHead(title) {
    return `<div class="tb-head"><span>${title}</span><button class="tb-x" data-action="tbClose" aria-label="Abbrechen"><ha-icon icon="mdi:close"></ha-icon></button></div>`;
  }

  _renderToniePick(tb) {
    const figs = (tb.all || []).map((f) => `<button class="tb-fig${f.last ? " last" : ""}" data-action="tbFig" data-fig="${esc(f.id)}" ${f.busy ? "disabled" : ""}>
      ${this._toniePic(f)}<span class="tb-name">${esc(this._tonieName(f))}</span><span class="tb-now">${
        f.busy ? "ist gerade dran" : f.last && f.kind === "blank" ? "zuletzt aufgestellt, frei" : esc(f.content || (f.kind === "original" ? "Original" : f.kind === "blank" ? "frei" : "eigener Inhalt"))}</span></button>`).join("");
    return `<div class="tb-panel">${this._tonieHead("Auf welche Figur?")}
      ${tb.error ? `<div class="tb-sub tb-warn" style="margin-bottom:10px">${esc(tb.error)}</div>` : ""}
      ${tb.all ? `<div class="tb-figs">${figs}<button class="tb-fig" data-action="tbLearn"><span class="tb-pic new"><ha-icon icon="mdi:plus"></ha-icon></span><span class="tb-name">Neue Figur</span><span class="tb-now">anlernen</span></button></div>`
        : tb.error ? "" : `<div class="bc-loading">Figuren werden gelesen…</div>`}
      ${tb.learn || (tb.all && !tb.all.length) ? `<div class="bc-hint">Stell die neue Figur einmal auf die Box und warte ein paar Sekunden. Sie erscheint dann hier an erster Stelle.</div>` : ""}</div>`;
  }

  _renderTonieConfirm(tb, item) {
    const f = tb.fig;
    const lost = f.kind === "original" && f.original_safe === false;
    const title = item.media?.metadata?.title || "Hörbuch";
    const before = f.content ? `Bisher: ${f.content}` : f.kind === "original" ? "Bisher: Originalinhalt" : f.kind === "blank" ? "Ist noch frei" : "Hat schon eigenen Inhalt";
    const hint = lost
      ? `<div class="tb-sub tb-warn" style="margin-top:10px">Vorsicht: teddyCloud hat den Originalinhalt dieser Figur nicht gespeichert. Er lässt sich danach vielleicht nicht zurückholen.</div>`
      : `<div class="bc-hint">${f.kind === "original" ? "Die Figur spielt danach dieses Hörbuch. Mit „Lösen“ kommt der Originalinhalt zurück." : f.kind === "blank" ? "" : "Mit „Lösen“ spielt die Figur wieder, was sie vorher gespielt hat. "}Die Umwandlung läuft im Hintergrund, bei langen Büchern dauert sie eine Weile.</div>`;
    return `<div class="tb-panel">${this._tonieHead(`„${esc(title)}“ auf diese Figur?`)}
      <div class="tb-line">${this._toniePic(f, true)}<div><b>${esc(this._tonieName(f))}</b><div class="tb-sub">${esc(before)}</div></div></div>
      ${f.kind === "original" ? "" : `<input class="tb-input" data-input="tbName" maxlength="40" aria-label="Name der Figur" placeholder="Name der Figur, zum Beispiel Eule" value="${esc(tb.shownName || "")}">`}
      ${hint}
      ${tb.error ? `<div class="tb-sub tb-warn" style="margin-top:10px">${esc(tb.error)}</div>` : ""}
      <div class="bc-actions-row" style="margin-top:12px">
        <button class="bc-btn secondary" data-action="tbPick" ${tb.sending ? "disabled" : ""}><ha-icon icon="mdi:chevron-left"></ha-icon>Andere</button>
        <button class="bc-btn" data-action="tbGo" ${tb.sending ? "disabled" : ""}><ha-icon icon="mdi:check"></ha-icon>${lost ? "Trotzdem" : "Los geht’s"}</button></div></div>`;
  }

  _tonieStep(change) {
    if (!this._tb) return;
    this._tb = { ...this._tb, error: null, ...change };
    // The markup carries the name as of the last step, not every keystroke: background renders then find nothing changed and leave the field alone.
    this._tb.shownName = this._tb.name;
    this._render();
    this._overlayRoot?.querySelector(".tb")?.scrollIntoView({ block: "nearest" });
  }

  _onAction_tbPick() {
    this._tonieStep({ step: "pick", learn: false });
    this._refreshTonie();
  }

  _onAction_tbLearn() {
    this._tonieStep({ learn: true });
  }

  _onAction_tbClose() {
    this._tonieStep({ step: null });
  }

  _onAction_tbFig(el) {
    const fig = (this._tb?.all || []).find((f) => f.id === el.dataset.fig);
    if (fig) this._tonieStep({ step: "confirm", fig, name: fig.kind === "original" ? "" : fig.name });
  }

  _onInput_tbName(el) {
    this._tb.name = el.value; // no render: it would take the focus away
  }

  async _tonieSend(body, done = {}) {
    const id = this._tb?.id;
    if (!id || this._tb.sending) return;
    this._tonieStep({ sending: true });
    let error = null;
    try {
      for (const b of body) await this._api("POST", "books/toniebox", b);
    } catch (err) {
      error = this._tonieError(err);
    }
    if (this._tb?.id !== id) return;
    this._tonieStep({ sending: false, error, ...(error ? {} : done) });
    if (!error) await this._refreshTonie();
  }

  _onAction_tbGo() {
    const { id, fig, name } = this._tb;
    const start = { action: "start", item_id: id, figure: fig.id };
    if (fig.kind === "original" && fig.original_safe === false) start.accept_loss = true; // the warning was on screen
    const rename = fig.kind !== "original" && (name || "").trim() !== fig.name ? [{ action: "name", figure: fig.id, name: (name || "").trim() }] : [];
    return this._tonieSend([...rename, start], { step: null });
  }

  _onAction_tbDismiss(el) {
    return this._tonieSend([{ action: "dismiss", job: el.dataset.job }]);
  }

  _onAction_tbOff(el) {
    const name = this._tb.figures.find((f) => f.id === el.dataset.fig)?.name || "Die Figur";
    if (!window.confirm(`${name} von diesem Hörbuch lösen?\n\nSie spielt danach wieder, was sie vorher gespielt hat. Das umgewandelte Hörbuch bleibt in teddyCloud gespeichert.`)) return undefined;
    return this._tonieSend([{ action: "release", figure: el.dataset.fig }]);
  }

  // ── "An tolino": tolino Cloud via bridge, or the OS share sheet as fallback ──

  async _refreshTolino() {
    if (Date.now() - this._tolinoCheckedAt < 60000 && this._tolino) return;
    this._tolinoCheckedAt = Date.now();
    try {
      this._tolino = await this._api("GET", "books/tolino");
    } catch (_) {
      this._tolino = null; // older integration without the endpoint → share sheet
    }
    if (this._detailItemId) this._render();
  }

  async _onAction_sendToTolino(el) {
    const id = el.dataset.id;
    const key = `tolino-${id}`;
    if (this._busy.has(key)) return;
    this._busy.add(key);
    this._tolinoNotice = null;
    this._render();
    try {
      if (this._tolino?.enabled) await this._sendToTolinoCloud(id);
      else await this._sendToTolinoShare(id);
    } finally {
      this._busy.delete(key);
      this._render();
    }
  }

  // Escape hatch when the bridge is down: hand the EPUB over directly (share sheet / download) like before the bridge existed.
  async _onAction_sendToTolinoFile(el) {
    const id = el.dataset.id;
    const key = `tolino-${id}`;
    if (this._busy.has(key)) return;
    this._busy.add(key);
    this._tolinoNotice = null;
    this._render();
    try {
      await this._sendToTolinoShare(id);
    } finally {
      this._busy.delete(key);
      this._render();
    }
  }

  async _sendToTolinoCloud(id) {
    try {
      let res;
      try {
        res = await this._api("POST", "books/tolino", { abs_item_id: id });
      } catch (err) {
        if (err?.body?.code !== "already_sent") throw err;
        const when = fmtDate(err.body.sent_at);
        // Server confirmed the book is still in the cloud: never duplicate silently.
        const replace = window.confirm(`Dieses Buch ist schon in deiner tolino Cloud${when ? ` (gesendet am ${when})` : ""}.\n\nErsetzen? Die alte Kopie wird dabei gelöscht.`);
        if (!replace) return;
        res = await this._api("POST", "books/tolino", { abs_item_id: id, force: true });
      }
      if (this._tolino) this._tolino.sent = { ...(this._tolino.sent || {}), [id]: { at: new Date().toISOString() } };
      this._tolinoNotice = {
        id,
        text: `${res?.replaced === false ? "Gesendet, aber die alte Kopie ließ sich nicht löschen (doppelt in der Cloud). " : res?.replaced ? "Ersetzt. " : "In deiner tolino Cloud. "}Öffne die tolino-App und tippe auf Menü → Synchronisieren.`,
      };
    } catch (err) {
      const code = err?.body?.code;
      const detail = errMessage(err);
      this._tolinoNotice = { id, error: true, fallback: TOLINO_BRIDGE_PROBLEMS.has(code), text: TOLINO_ERRORS[code] || `Senden fehlgeschlagen: ${detail}` };
      console.error("[books-card] tolino", code, err); // eslint-disable-line no-console
      this._tolinoCheckedAt = 0; // status may have changed (e.g. login backoff) → recheck next time
      this._refreshTolino();
    }
  }

  async _sendToTolinoShare(id) {
    const item = this._detail;
    const title = item?.media?.metadata?.title || "Buch";
    const fileName = `${title.replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 80) || "buch"}.epub`;
    try {
      const signed = await this._sign(`/api/books/abs/items/${id}/ebook`);
      if (navigator.canShare) {
        const resp = await fetch(signed);
        if (!resp.ok) throw new Error(`Download fehlgeschlagen (${resp.status})`);
        const blob = await resp.blob();
        const file = new File([blob], fileName, { type: "application/epub+zip" });
        if (navigator.canShare({ files: [file] })) {
          try {
            await navigator.share({ files: [file], title });
          } catch (err) {
            if (err?.name !== "AbortError") throw err; // user closed the share sheet
          }
          return;
        }
      }
      // No Web Share with files (Android companion app, desktop browsers):
      // download instead — exactly like Home Assistant's own fileDownload()
      // helper (target=_blank + dispatched click), which the Android app hands
      // to its download manager.
      const a = document.createElement("a");
      a.target = "_blank";
      a.href = new URL(signed, location.origin).href;
      a.download = fileName;
      a.style.display = "none";
      document.body.appendChild(a);
      a.dispatchEvent(new MouseEvent("click"));
      document.body.removeChild(a);
      // Shown inside the open detail sheet — a card toast would sit behind it.
      this._tolinoNotice = {
        id,
        text: "Download gestartet. Öffne die Datei danach unter „Downloads“ mit der tolino-App und tippe dort auf Hochladen.",
      };
    } catch (err) {
      this._setError(err, "An tolino");
    }
  }

  // ── Reader (epub.js) ────────────────────────────────────────────────

  async _onAction_openReader(el) {
    const id = el.dataset.id;
    this._readerItem = this._detail && this._detail.id === id ? this._detail : { id, media: { metadata: {} } };
    this._detailDialog.close();
    this._readerState = { ...this._readerState, loading: true, percent: 0, menu: false, error: null, toc: [], tocOpen: false, chapter: null };
    this._readerMoved = false;
    this._readerDialog.innerHTML = this._renderReaderFrame();
    this._readerDialog.showModal();
    try {
      await loadScript(JSZIP_URL);
      await loadScript(EPUBJS_URL);
      const signed = await this._sign(`/api/books/abs/items/${id}/ebook`);
      const resp = await fetch(signed);
      if (!resp.ok) throw new Error(`EPUB konnte nicht geladen werden (${resp.status})`);
      const buffer = await resp.arrayBuffer();
      const progress = this._progress[id];
      this._readerBook = window.ePub(buffer);
      this._readerBook.loaded.navigation
        .then((nav) => {
          this._readerState.toc = flattenToc(nav?.toc);
          this._patchReaderChrome();
        })
        .catch(() => {}); // no/broken table of contents → the chapter button just stays hidden
      const container = this._readerDialog.querySelector(".bc-epub");
      this._rendition = this._readerBook.renderTo(container, {
        width: "100%",
        height: "100%",
        flow: "paginated",
        spread: "none",
        allowScriptedContent: false,
      });
      this._applyReaderLook();
      this._rendition.on("relocated", (loc) => this._onReaderRelocated(loc));
      this._rendition.on("keyup", (ev) => {
        if (ev.key === "ArrowRight") this._turnPage(1);
        if (ev.key === "ArrowLeft") this._turnPage(-1);
      });
      this._wireReaderSwipe();
      await this._rendition.display(progress?.ebookLocation || undefined);
      this._readerState.loading = false;
      this._patchReaderChrome();
      // Page-accurate percentages need a locations index; build it lazily.
      this._readerBook.ready
        .then(() => this._readerBook.locations.generate(1600))
        .then(() => {
          const loc = this._rendition?.currentLocation();
          if (loc?.start) this._onReaderRelocated(loc);
        })
        .catch(() => {});
    } catch (err) {
      this._readerState.loading = false;
      this._readerState.error = errMessage(err);
      this._patchReaderChrome();
    }
  }

  _wireReaderSwipe() {
    let startX = null;
    let startY = null;
    this._rendition.on("touchstart", (ev) => {
      const t = ev.changedTouches?.[0];
      if (t) {
        startX = t.screenX;
        startY = t.screenY;
      }
    });
    this._rendition.on("touchend", (ev) => {
      const t = ev.changedTouches?.[0];
      if (!t || startX === null) return;
      const dx = t.screenX - startX;
      const dy = t.screenY - startY;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        this._turnPage(dx < 0 ? 1 : -1);
      }
      startX = null;
    });
  }

  _applyReaderLook() {
    if (!this._rendition) return;
    // override() replaces the previous value (and is re-applied to every new section). themes.select()
    // only stacks one <style> per theme in the page, so the last-registered theme always won and you
    // could never switch back to an earlier one.
    const { background, color } = (READER_THEMES[this._readerState.theme] || READER_THEMES.hell).body;
    this._rendition.themes.override("background", background, true);
    this._rendition.themes.override("color", color, true);
    this._rendition.themes.fontSize(`${this._readerState.fontSize}%`);
  }

  _onReaderRelocated(loc) {
    const start = loc?.start;
    if (!start) return;
    // Once the locations index exists, derive the book-wide position from it;
    // epub.js' own start.percentage can lag behind or be section-relative.
    const locations = this._readerBook?.locations;
    const pct = locations?.length() ? locations.percentageFromCfi(start.cfi) : null;
    if (pct !== null) this._readerState.percent = pct;
    this._readerState.chapter = start.href;
    this._patchReaderChrome();
    // Only a real page turn moves the saved position — merely opening a book
    // (or the locations index finishing) must never overwrite it.
    if (this._readerMoved) this._saveReaderProgress(start.cfi, pct);
  }

  _turnPage(direction) {
    if (!this._rendition) return;
    this._readerMoved = true;
    if (direction > 0) this._rendition.next();
    else this._rendition.prev();
  }

  async _persistReaderProgress(cfi, pct) {
    const id = this._readerItem?.id;
    if (!id || !cfi) return;
    // pct is null while the locations index is still being built: keep the
    // stored percentage then instead of resetting it to 0.
    const body = { ebookLocation: cfi };
    if (typeof pct === "number") body.ebookProgress = pct;
    if (pct >= 0.995) body.isFinished = true;
    try {
      await this._abs("PATCH", `me/progress/${id}`, body);
      this._progress[id] = { ...(this._progress[id] || {}), libraryItemId: id, ...body };
    } catch (err) {
      console.warn("[books-card] save reading progress", err); // eslint-disable-line no-console
    }
  }

  _renderReaderFrame() {
    const m = this._readerItem?.media?.metadata || {};
    return `<div class="bc-sheet bc-full">
      <div class="bc-reader">
        <div class="bc-reader-bar">
          <button class="bc-btn secondary round" data-action="closeReader" aria-label="Schließen"><ha-icon icon="mdi:close"></ha-icon></button>
          <div class="bc-reader-title">${esc(m.title || "")}</div>
          <button class="bc-btn secondary round" id="bc-reader-toc-btn" data-action="toggleReaderToc" aria-label="Kapitel" hidden><ha-icon icon="mdi:format-list-bulleted"></ha-icon></button>
          <button class="bc-btn secondary round" data-action="toggleReaderMenu" aria-label="Darstellung"><ha-icon icon="mdi:format-size"></ha-icon></button>
        </div>
        <div class="bc-reader-menu" id="bc-reader-menu" hidden>
          <button class="bc-btn secondary" data-action="readerFont" data-delta="-10">A−</button>
          <button class="bc-btn secondary" data-action="readerFont" data-delta="10">A+</button>
          ${Object.keys(READER_THEMES)
            .map((t) => `<button class="bc-btn secondary" data-action="readerTheme" data-theme="${t}">${t[0].toUpperCase()}${t.slice(1)}</button>`)
            .join("")}
        </div>
        <div class="bc-reader-view">
          <div class="bc-epub"></div>
          <div class="bc-reader-toc" id="bc-reader-toc" hidden></div>
          <div class="bc-tapzone left" data-action="readerPrev"></div>
          <div class="bc-tapzone right" data-action="readerNext"></div>
          <div class="bc-loading" id="bc-reader-status" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;z-index:3">Buch wird geöffnet…</div>
        </div>
        <div class="bc-reader-foot">
          <span id="bc-reader-pct">0 %</span>
          <div class="bc-meter"><div id="bc-reader-meter" style="width:0%"></div></div>
        </div>
      </div>
    </div>`;
  }

  _patchReaderChrome() {
    const d = this._readerDialog;
    if (!d.open) return;
    const status = d.querySelector("#bc-reader-status");
    if (status) {
      if (this._readerState.error) {
        status.textContent = this._readerState.error;
        status.hidden = false;
      } else {
        status.hidden = !this._readerState.loading;
      }
    }
    const pct = Math.round((this._readerState.percent || 0) * 100);
    const pctEl = d.querySelector("#bc-reader-pct");
    if (pctEl) pctEl.textContent = `${pct} %`;
    const meter = d.querySelector("#bc-reader-meter");
    if (meter) meter.style.width = `${pct}%`;
    const menu = d.querySelector("#bc-reader-menu");
    if (menu) menu.hidden = !this._readerState.menu;
    const toc = this._readerState.toc || [];
    const tocBtn = d.querySelector("#bc-reader-toc-btn");
    if (tocBtn) tocBtn.hidden = toc.length < 2;
    const panel = d.querySelector("#bc-reader-toc");
    if (panel) {
      panel.hidden = !this._readerState.tocOpen || toc.length < 2;
      if (!panel.hidden) {
        let current = -1;
        toc.forEach((c, i) => {
          if (sameSection(c.href, this._readerState.chapter)) current = i;
        });
        panel.innerHTML = toc
          .map(
            (c, i) => `<div class="bc-toc-item${i === current ? " current" : ""}" data-action="readerGoto" data-index="${i}" style="padding-left:${12 + c.depth * 16}px">${esc(c.label)}</div>`
          )
          .join("");
        // Open on the current chapter instead of the top of a long list.
        panel.querySelector(".current")?.scrollIntoView({ block: "center" });
      }
    }
  }

  _onAction_readerNext() {
    this._turnPage(1);
  }

  _onAction_readerPrev() {
    this._turnPage(-1);
  }

  _onAction_toggleReaderMenu() {
    this._readerState.menu = !this._readerState.menu;
    this._readerState.tocOpen = false;
    this._patchReaderChrome();
  }

  _onAction_toggleReaderToc() {
    this._readerState.tocOpen = !this._readerState.tocOpen;
    this._readerState.menu = false;
    this._patchReaderChrome();
  }

  async _onAction_readerGoto(el) {
    const target = this._readerState.toc?.[Number(el.dataset.index)];
    if (!target || !this._rendition) return;
    this._readerState.tocOpen = false;
    this._patchReaderChrome();
    this._readerMoved = true; // a real navigation: the new position is worth saving
    try {
      await this._rendition.display(target.href);
    } catch (err) {
      console.error("[books-card] chapter jump", target.href, err); // eslint-disable-line no-console
    }
  }

  _onAction_readerFont(el) {
    this._readerState.fontSize = Math.max(70, Math.min(200, this._readerState.fontSize + Number(el.dataset.delta)));
    this._applyReaderLook();
  }

  _onAction_readerTheme(el) {
    this._readerState.theme = el.dataset.theme;
    this._applyReaderLook();
  }

  _onAction_closeReader() {
    this._readerDialog.close();
  }

  _closeReader() {
    const loc = this._rendition?.currentLocation?.();
    if (this._readerMoved && loc?.start?.cfi) {
      const locations = this._readerBook?.locations;
      const pct = locations?.length() ? locations.percentageFromCfi(loc.start.cfi) : null;
      this._saveReaderProgress.flush(loc.start.cfi, pct);
    }
    try {
      this._rendition?.destroy();
      this._readerBook?.destroy();
    } catch (_) {
      /* already gone */
    }
    this._rendition = null;
    this._readerBook = null;
    this._readerItem = null;
    this._readerDialog.innerHTML = "";
    this._loadProgress();
  }

  // ── Player (Audiobookshelf playback session) ────────────────────────

  _wireAudio() {
    const a = this._audio;
    a.addEventListener("timeupdate", () => this._onAudioTime());
    a.addEventListener("play", () => this._onPlayState());
    a.addEventListener("pause", () => {
      this._onPlayState();
      if (!this._stopping) this._syncSession();
    });
    a.addEventListener("ended", () => this._onTrackEnded());
    a.addEventListener("error", () => {
      if (this._player) this._setError(a.error?.message || "Wiedergabefehler", "Player");
    });
    window.addEventListener("pagehide", () => this._syncSession(true));
  }

  async _onAction_startPlayback(el) {
    const id = el.dataset.id;
    if (this._player?.item?.id === id) {
      this._detailDialog.close();
      this._playerOpen = true;
      if (this._audio.paused) this._audio.play().catch(() => {});
      this._render();
      return;
    }
    await this._stopPlayback();
    this._busy.add(`play-${id}`);
    try {
      const session = await this._abs("POST", `items/${id}/play`, {
        deviceInfo: { clientName: "Home Assistant Books Card", deviceId: "ha-books-card" },
        mediaPlayer: "html5",
        forceDirectPlay: true,
        supportedMimeTypes: ["audio/mp4", "audio/mpeg", "audio/aac", "audio/flac", "audio/ogg", "audio/x-m4b"],
      });
      const tracks = (session.audioTracks || []).map((t) => ({
        ...t,
        start: t.startOffset || 0,
        path: `/api/books/abs${t.contentUrl.replace(/^\/api/, "")}`,
      }));
      if (!tracks.length) throw new Error("Keine Audiospur gefunden");
      this._player = {
        item: this._detail && this._detail.id === id ? this._detail : { id, media: { metadata: {} } },
        session,
        tracks,
        trackIndex: 0,
        chapters: session.chapters || [],
        duration: session.duration || tracks.reduce((s, t) => s + (t.duration || 0), 0),
        speed: 1,
      };
      this._listenedSinceSync = 0;
      this._lastTick = null;
      await this._seekTo(session.currentTime || 0, true);
      this._setMediaSession();
      this._detailDialog.close();
      this._playerOpen = true;
      this._render();
    } catch (err) {
      this._player = null;
      this._setError(err, "Wiedergabe starten");
    } finally {
      this._busy.delete(`play-${id}`);
    }
  }

  _currentBookTime() {
    const p = this._player;
    if (!p) return 0;
    return (p.tracks[p.trackIndex]?.start || 0) + (this._audio.currentTime || 0);
  }

  async _seekTo(bookTime, autoplay = false) {
    const p = this._player;
    if (!p) return;
    const t = Math.max(0, Math.min(bookTime, p.duration - 1));
    let idx = p.tracks.findIndex((tr) => t >= tr.start && t < tr.start + (tr.duration || Infinity));
    if (idx < 0) idx = p.tracks.length - 1;
    const track = p.tracks[idx];
    const offset = t - track.start;
    const wasPlaying = !this._audio.paused || autoplay;
    if (idx !== p.trackIndex || !this._audio.src) {
      p.trackIndex = idx;
      this._audio.src = await this._sign(track.path);
      await new Promise((resolve) => {
        const done = () => {
          this._audio.removeEventListener("loadedmetadata", done);
          resolve();
        };
        this._audio.addEventListener("loadedmetadata", done);
        setTimeout(done, 8000);
      });
    }
    this._audio.currentTime = offset;
    this._audio.playbackRate = p.speed;
    if (wasPlaying) this._audio.play().catch(() => {});
    this._patchPlayer();
  }

  _onTrackEnded() {
    const p = this._player;
    if (!p) return;
    if (p.trackIndex < p.tracks.length - 1) {
      this._seekTo(p.tracks[p.trackIndex + 1].start, true);
    } else {
      this._syncSession();
      this._onPlayState();
    }
  }

  _onAudioTime() {
    const now = performance.now();
    if (!this._audio.paused && this._lastTick !== null) {
      const delta = (now - this._lastTick) / 1000;
      if (delta > 0 && delta < 5) this._listenedSinceSync += delta;
    }
    this._lastTick = now;
    this._patchPlayer();
    if (Date.now() - this._lastSyncAt > SYNC_INTERVAL_MS) this._syncSession();
  }

  _onPlayState() {
    this._lastTick = null;
    this._patchPlayer(true);
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = this._audio.paused ? "paused" : "playing";
    this._render();
  }

  async _syncSession(useBeacon = false) {
    const p = this._player;
    if (!p?.session?.id) return;
    this._lastSyncAt = Date.now();
    const body = {
      currentTime: this._currentBookTime(),
      timeListened: Math.round(this._listenedSinceSync),
      duration: p.duration,
    };
    this._listenedSinceSync = 0;
    if (useBeacon) return; // page is going away; the next sync/close catches up
    try {
      await this._abs("POST", `session/${p.session.id}/sync`, body);
      this._progress[p.item.id] = {
        ...(this._progress[p.item.id] || {}),
        libraryItemId: p.item.id,
        currentTime: body.currentTime,
        progress: body.currentTime / p.duration,
      };
    } catch (err) {
      console.warn("[books-card] sync", err); // eslint-disable-line no-console
    }
  }

  async _stopPlayback() {
    const p = this._player;
    if (!p) return;
    const closing = { currentTime: this._currentBookTime(), timeListened: Math.round(this._listenedSinceSync) };
    this._stopping = true;
    this._audio.pause();
    try {
      await this._abs("POST", `session/${p.session.id}/close`, closing);
    } catch (_) {
      /* session may already be gone */
    } finally {
      this._stopping = false;
    }
    this._audio.removeAttribute("src");
    this._audio.load();
    this._player = null;
    this._playerOpen = false;
    this._loadProgress();
  }

  _setMediaSession() {
    if (!("mediaSession" in navigator) || !this._player) return;
    const m = this._player.item.media?.metadata || {};
    const cover = this._signedCache?.get(this._absCoverPath(this._player.item.id, 600));
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: m.title || this._player.session.displayTitle || "",
        artist: this._player.session.displayAuthor || m.authorName || "",
        album: (m.series || [])[0]?.name || "",
        artwork: cover ? [{ src: new URL(cover, location.origin).href, sizes: "600x600" }] : [],
      });
      navigator.mediaSession.setActionHandler("play", () => this._audio.play());
      navigator.mediaSession.setActionHandler("pause", () => this._audio.pause());
      navigator.mediaSession.setActionHandler("seekbackward", () => this._skip(-30));
      navigator.mediaSession.setActionHandler("seekforward", () => this._skip(30));
    } catch (_) {
      /* partial Media Session support is fine */
    }
  }

  _skip(seconds) {
    this._seekTo(this._currentBookTime() + seconds);
  }

  _currentChapter() {
    const p = this._player;
    if (!p) return null;
    const t = this._currentBookTime();
    return p.chapters.find((c) => t >= c.start && t < c.end) || null;
  }

  // MP3→M4B conversions often name chapters after track numbers ("1.1",
  // "03"); show "Kapitel 3 von 440" instead of that noise.
  _chapterLabel(chapter) {
    if (!chapter) return "";
    const p = this._player;
    const title = (chapter.title || "").trim();
    if (title && !/^[\d\s._-]+$/.test(title)) return title;
    const index = p ? p.chapters.indexOf(chapter) : -1;
    return index >= 0 ? `Kapitel ${index + 1} von ${p.chapters.length}` : title;
  }

  _onAction_togglePlay() {
    if (!this._player) return;
    if (this._audio.paused) this._audio.play().catch((err) => this._setError(err, "Wiedergabe"));
    else this._audio.pause();
  }

  _onAction_skip(el) {
    this._skip(Number(el.dataset.seconds));
  }

  _onAction_cycleSpeed() {
    const p = this._player;
    if (!p) return;
    const i = PLAYER_SPEEDS.indexOf(p.speed);
    p.speed = PLAYER_SPEEDS[(i + 1) % PLAYER_SPEEDS.length];
    this._audio.playbackRate = p.speed;
    this._patchPlayer(true);
  }

  _onAction_toggleChapters() {
    this._chaptersOpen = !this._chaptersOpen;
    this._playerDialog._html = null;
    this._setDialogHtml(this._playerDialog, this._renderPlayer());
  }

  _onAction_jumpChapter(el) {
    this._seekTo(Number(el.dataset.start) + 0.1, true);
  }

  _onAction_openPlayer() {
    this._playerOpen = true;
    this._render();
  }

  _onAction_closePlayer() {
    this._playerDialog.close();
  }

  async _onAction_stopPlayer() {
    this._playerDialog.close();
    await this._stopPlayback();
    this._render();
  }

  _onChange_seek(el) {
    this._seekTo(Number(el.value));
  }

  _onInput_seek(el) {
    const cur = this._playerDialog.querySelector("#bc-time-cur");
    if (cur) cur.textContent = fmtDuration(Number(el.value));
    this._seeking = true;
    clearTimeout(this._seekingTimer);
    this._seekingTimer = setTimeout(() => {
      this._seeking = false;
    }, 800);
  }

  _renderMiniPlayer() {
    const p = this._player;
    if (!p) return "";
    const m = p.item.media?.metadata || {};
    const ch = this._currentChapter();
    return `<div class="bc-mini" data-action="openPlayer">
      ${this._coverHtml(p.item.id, { title: m.title, square: true })}
      <div class="bc-mini-main">
        <div class="bc-mini-title">${esc(m.title || p.session.displayTitle || "")}</div>
        <div class="bc-mini-sub">${esc(this._chapterLabel(ch) || fmtDuration(this._currentBookTime()))}</div>
      </div>
      <button class="bc-btn round" data-action="togglePlay" aria-label="Play/Pause"><ha-icon icon="${this._audio.paused ? "mdi:play" : "mdi:pause"}"></ha-icon></button>
    </div>`;
  }

  _renderPlayer() {
    const p = this._player;
    if (!p) return "";
    const m = p.item.media?.metadata || {};
    const t = this._currentBookTime();
    const ch = this._currentChapter();
    const chapters = this._chaptersOpen
      ? `<div class="bc-chapters">${p.chapters
          .map(
            (c) => `<div class="bc-chapter ${ch && c.id === ch.id ? "current" : ""}" data-action="jumpChapter" data-start="${c.start}">
              <span>${esc(this._chapterLabel(c))}</span><span>${fmtDuration(c.start)}</span></div>`
          )
          .join("")}</div>`
      : "";
    return `<div class="bc-sheet bc-full">
      <button class="bc-btn secondary round bc-sheet-close" data-action="closePlayer" aria-label="Minimieren"><ha-icon icon="mdi:chevron-down"></ha-icon></button>
      <div class="bc-player ${this._chaptersOpen ? "chapters-open" : ""}">
        ${this._coverHtml(p.item.id, { title: m.title, square: true })}
        <div class="bc-player-title">${esc(m.title || p.session.displayTitle || "")}</div>
        <div class="bc-player-sub">${esc(p.session.displayAuthor || m.authorName || "")}</div>
        <div class="bc-player-chapter" id="bc-chapter">${esc(this._chapterLabel(ch))}</div>
        <div class="bc-seek">
          <input type="range" min="0" max="${Math.floor(p.duration)}" step="1" value="${Math.floor(t)}" data-input="seek" data-change="seek" id="bc-seek">
          <div class="bc-seek-times"><span id="bc-time-cur">${fmtDuration(t)}</span><span id="bc-time-left">−${fmtDuration(p.duration - t)}</span></div>
        </div>
        <div class="bc-controls">
          <button class="bc-btn secondary round" data-action="skip" data-seconds="-30" aria-label="30 Sekunden zurück"><ha-icon icon="mdi:rewind-30"></ha-icon></button>
          <button class="bc-btn big round" data-action="togglePlay" aria-label="Play/Pause" id="bc-playbtn"><ha-icon icon="${this._audio.paused ? "mdi:play" : "mdi:pause"}"></ha-icon></button>
          <button class="bc-btn secondary round" data-action="skip" data-seconds="30" aria-label="30 Sekunden vor"><ha-icon icon="mdi:fast-forward-30"></ha-icon></button>
        </div>
        <div class="bc-player-extra">
          <button class="bc-btn secondary" data-action="cycleSpeed" id="bc-speed">${p.speed.toString().replace(".", ",")}×</button>
          ${p.chapters.length > 1 ? `<button class="bc-btn secondary" data-action="toggleChapters"><ha-icon icon="mdi:format-list-numbered"></ha-icon>Kapitel</button>` : ""}
          <button class="bc-btn secondary" data-action="stopPlayer"><ha-icon icon="mdi:stop"></ha-icon>Beenden</button>
        </div>
        ${chapters}
      </div>
    </div>`;
  }

  // Cheap in-place update ~4×/s while playing: no innerHTML rebuild, so the
  // seek slider can be dragged and the chapter list keeps its scroll position.
  _patchPlayer(force = false) {
    const p = this._player;
    if (!p) return;
    const now = performance.now();
    if (!force && this._lastPatch && now - this._lastPatch < 250) return;
    this._lastPatch = now;
    const t = this._currentBookTime();
    const d = this._playerDialog;
    if (d.open) {
      const seek = d.querySelector("#bc-seek");
      if (seek && !this._seeking) seek.value = Math.floor(t);
      const cur = d.querySelector("#bc-time-cur");
      if (cur && !this._seeking) cur.textContent = fmtDuration(t);
      const left = d.querySelector("#bc-time-left");
      if (left) left.textContent = `−${fmtDuration(p.duration - t)}`;
      const chEl = d.querySelector("#bc-chapter");
      const ch = this._currentChapter();
      if (chEl) chEl.textContent = this._chapterLabel(ch);
      const speed = d.querySelector("#bc-speed");
      if (speed) speed.textContent = `${p.speed.toString().replace(".", ",")}×`;
      const btn = d.querySelector("#bc-playbtn ha-icon");
      if (btn) btn.setAttribute("icon", this._audio.paused ? "mdi:play" : "mdi:pause");
    }
    const miniSub = this._shellEl.querySelector(".bc-mini-sub");
    if (miniSub) miniSub.textContent = this._chapterLabel(this._currentChapter()) || fmtDuration(t);
  }

  // ── Search & add (Chaptarr) ─────────────────────────────────────────

  _onInput_searchDraft(el) {
    this._searchDraft = el.value;
  }

  async _onSubmit_search() {
    const q = this._searchDraft.trim();
    if (!q) return;
    this._searchQuery = q;
    this._searchLoading = true;
    this._searchNotice = null;
    this._searchResults = null;
    this._searchSeries = [];
    this._searchAuthors = [];
    this._render();
    // Both sources in parallel (see mergeSearch): lookup has the German editions, search has more titles.
    const [lk, sr] = await Promise.allSettled([
      this._chaptarr("GET", `book/lookup${qs({ term: q })}`),
      this._chaptarr("GET", `search${qs({ term: q, provider: "hardcover" })}`),
    ]);
    const lookupBooks = lk.status === "fulfilled" && Array.isArray(lk.value) ? lk.value.map((x) => x.book || x) : [];
    let searchItems = sr.status === "fulfilled" && Array.isArray(sr.value) ? sr.value : null;
    if (searchItems === null && !lookupBooks.length) {
      // Hardcover needs a token in Chaptarr and expires yearly.
      try {
        searchItems = await this._chaptarr("GET", `search${qs({ term: q, provider: "goodreads" })}`);
        this._searchNotice = "Hardcover-Suche nicht verfügbar – Ergebnisse von Goodreads.";
      } catch (err2) {
        this._searchLoading = false;
        this._setError(err2, "Suche");
        return;
      }
    } else if (searchItems === null) {
      this._searchNotice = "Hardcover-Suche nicht verfügbar – nur ein Teil der Treffer.";
    }
    const merged = mergeSearch(lookupBooks, searchItems || []);
    if (q !== this._searchQuery) return; // a newer search replaced this one
    this._searchSeries = merged.series;
    this._searchAuthors = merged.authors.filter((a) => normKey(a.label) !== normKey(q));
    this._searchResults = merged.books;
    this._searchLoading = false;
    this._render();
  }

  // ── New and announced books (shown while nothing is searched) ───────

  async _loadReleases() {
    if (this._releases || this._releasesLoading) return;
    this._releasesLoading = true;
    try {
      const res = await this._api("GET", "books/releases");
      this._releases = Array.isArray(res?.releases) ? res.releases : [];
      if (this._activeTab === "search" && !this._searchResults && !this._searchLoading) this._render();
    } catch {
      // An extra, not the search itself: an older integration (404) or Chaptarr being away must not show an error here.
    } finally {
      this._releasesLoading = false;
    }
  }

  _renderReleases() {
    const list = this._releases || [];
    const out = list.filter((r) => r.released).reverse(); // newest first
    const coming = list.filter((r) => !r.released); // soonest first
    const row = (r) => {
      const kinds = r.media_types || [];
      const pills = [
        r.have ? `<span class="bc-pill ok">vorhanden</span>` : r.wanted ? `<span class="bc-pill info">gesucht</span>` : "",
        kinds.length === 1 && kinds[0] === "audiobook" ? `<span class="bc-pill">Hörbuch</span>` : "",
      ].join("");
      return `<div class="bc-item" data-action="openRelease" data-key="${esc(r.key)}">
        <div class="bc-cover"><div class="bc-cover-fallback">${esc(r.title)}</div>${chaptarrCoverImg({ images: [{ coverType: "cover", url: r.cover }] })}</div>
        <div class="bc-item-main">
          <div class="bc-item-title">${esc(r.title)}</div>
          <div class="bc-item-sub">${esc([r.author, r.series].filter(Boolean).join(" · "))}</div>
          <div class="bc-pills"><span class="bc-pill ${r.released ? "ok" : ""}">${esc(relativeDay(r.date))}</span>${pills}</div>
        </div>
        <ha-icon icon="mdi:chevron-right"></ha-icon>
      </div>`;
    };
    const FEW = 5;
    const block = (title, items) => {
      if (!items.length) return "";
      return `<div class="bc-section-title">${title}</div><div class="bc-list">${(this._releasesAll ? items : items.slice(0, FEW)).map(row).join("")}</div>`;
    };
    const more = !this._releasesAll && (out.length > FEW || coming.length > FEW)
      ? `<button type="button" class="bc-btn secondary block" style="margin-top:10px" data-action="allReleases">Alle anzeigen</button>` : "";
    return `${block("Neu erschienen", out)}${block("Bald", coming)}${more}`;
  }

  _onAction_allReleases() {
    this._releasesAll = true;
    this._render();
  }

  /** The title alone often finds another book of the same name, so the author goes along. */
  _onAction_openRelease(el) {
    const r = (this._releases || []).find((x) => x.key === el.dataset.key);
    if (!r) return;
    this._searchDraft = `${r.title.replace(/\s*\([^)]*\)/g, "").trim() || r.title} ${r.author}`.trim();
    this._onSubmit_search();
  }

  /** Back to the list of new books: the search field was emptied. */
  _onAction_clearSearch() {
    this._searchDraft = "";
    this._searchQuery = "";
    this._searchResults = null;
    this._searchLoading = false;
    this._searchNotice = null;
    this._loadReleases();
    this._render();
  }

  _libraryStatus(book) {
    const audio = (book.localAudiobookBooks || [])[0];
    const ebook = (book.localEbookBooks || [])[0];
    const state = (local) => {
      if (!local) return null;
      if (local.statistics?.bookFileCount > 0 || local.hasFiles) return "vorhanden";
      if (local.monitored) return "gesucht";
      return null;
    };
    return { audiobook: state(audio), ebook: state(ebook) };
  }

  _renderSearch() {
    const form = `<form class="bc-searchbar" data-submit="search">
      <input type="search" placeholder="Titel oder Autor" value="${esc(this._searchDraft)}" data-input="searchDraft"
        data-focus-id="search" autocomplete="off" enterkeyhint="search">
      <button class="bc-btn round" type="submit" aria-label="Suchen"><ha-icon icon="mdi:magnify"></ha-icon></button>
    </form>`;
    let body = "";
    if (this._searchLoading) body = `<div class="bc-loading">Suche läuft…</div>`;
    else if (this._searchResults && !this._searchResults.length && !this._searchSeries.length && !this._searchAuthors.length) body = `<div class="bc-empty">Nichts gefunden. Anders schreiben oder nur den Autor suchen?</div>`;
    else if (this._searchResults) {
      body = `<div class="bc-list">${this._searchResults
        .map((r, i) => {
          const b = r.book;
          const st = this._libraryStatus(b);
          const pills = [
            st.ebook ? `<span class="bc-pill ${st.ebook === "vorhanden" ? "ok" : "info"}">eBook ${st.ebook}</span>` : "",
            st.audiobook ? `<span class="bc-pill ${st.audiobook === "vorhanden" ? "ok" : "info"}">Hörbuch ${st.audiobook}</span>` : "",
          ].join("");
          return `<div class="bc-item" data-action="openAdd" data-index="${i}">
            <div class="bc-cover"><div class="bc-cover-fallback">${esc(b.title)}</div>${chaptarrCoverImg(b)}</div>
            <div class="bc-item-main">
              <div class="bc-item-title">${esc(b.title)}</div>
              <div class="bc-item-sub">${esc(authorOf(b))}</div>
              ${pills ? `<div class="bc-pills">${pills}</div>` : ""}
            </div>
            <ha-icon icon="mdi:chevron-right"></ha-icon>
          </div>`;
        })
        .join("")}</div>${this._renderSearchChips()}`;
    } else {
      body = `<div class="bc-empty">Such nach einem Buch – als eBook, Hörbuch oder beides.<br>
        Tipp: Mit dem deutschen Titel findest du die deutschen Ausgaben (z. B. „Harry Potter Stein der Weisen“).</div>${this._renderReleases()}`;
    }
    const langHint = this._searchResults?.length
      ? `<div class="bc-hint">Titel werden so angezeigt, wie sie gefunden wurden – geholt wird immer die deutsche Ausgabe.</div>`
      : "";
    const back = !this._searchLoading && this._searchResults && this._releases?.length
      ? `<button type="button" class="bc-pill bc-chip" style="margin-top:8px" data-action="clearSearch"><ha-icon icon="mdi:arrow-left"></ha-icon>Neu & bald</button>`.replace("&", "&amp;")
      : "";
    return `${form}${back}${this._searchNotice ? `<div class="bc-hint">${esc(this._searchNotice)}</div>` : ""}${langHint}${body}`;
  }

  _renderSearchChips() {
    const chips = (title, list, icon) =>
      list.length
        ? `<div class="bc-hint" style="margin:14px 0 6px;font-weight:600">${title}</div>
           <div class="bc-pills">${list
             .map((e) => `<button type="button" class="bc-pill info bc-chip" data-action="searchFor" data-q="${esc(e.label)}"><ha-icon icon="${icon}"></ha-icon>${esc(e.label)}${e.count > 1 ? ` · ${e.count}` : ""}</button>`)
             .join("")}</div>`
        : "";
    return chips("Serien", this._searchSeries || [], "mdi:bookshelf") + chips("Autoren", this._searchAuthors || [], "mdi:account-outline");
  }

  _onAction_searchFor(el) {
    this._searchDraft = el.dataset.q || "";
    this._onSubmit_search();
  }

  _onAction_openAdd(el) {
    const r = this._searchResults?.[Number(el.dataset.index)];
    if (!r) return;
    this._addBook = r.book;
    this._render();
  }

  _renderAdd() {
    const b = this._addBook;
    const close = `<button class="bc-btn secondary round bc-sheet-close" data-action="closeDialog" aria-label="Schließen"><ha-icon icon="mdi:close"></ha-icon></button>`;
    const st = this._libraryStatus(b);
    const busy = this._busy.has("add");
    const cover = /^https?:/.test(chaptarrCover(b)) ? chaptarrCover(b) : "";
    const option = (types, icon, label, disabledReason) =>
      `<button class="bc-btn ${types.length > 1 ? "" : "secondary"} block" data-action="addBook" data-types="${types.join(",")}" ${busy || disabledReason ? "disabled" : ""}>
        <ha-icon icon="${icon}"></ha-icon>${label}${disabledReason ? ` (${disabledReason})` : ""}</button>`;
    return `<div class="bc-sheet">
      ${close}
      <div class="bc-banner" style="${cover ? `background-image:url('${esc(cover)}')` : ""}"></div>
      <div class="bc-sheet-scroll">
        <div class="bc-detail-top">
          <div class="bc-cover"><div class="bc-cover-fallback">${esc(b.title)}</div>${chaptarrCoverImg(b, false)}</div>
          <div>
            <div class="bc-detail-title">${esc(b.title)}</div>
            <div class="bc-detail-sub">${esc(authorOf(b))}</div>
          </div>
        </div>
        <div class="bc-actions">
          ${option(["ebook"], "mdi:book-open-variant", "Als eBook holen", st.ebook)}
          ${option(["audiobook"], "mdi:headphones", "Als Hörbuch holen", st.audiobook)}
          ${!st.ebook && !st.audiobook ? option(["ebook", "audiobook"], "mdi:book-plus-multiple", "Beides holen") : ""}
          <div class="bc-hint">Es wird nur dieses eine Buch geholt – in der deutschen Ausgabe, keine weiteren Bücher des Autors. Den Fortschritt siehst du unter „Downloads“.</div>
        </div>
        ${b.overview ? `<div class="bc-desc">${esc(b.overview.replace(/<[^>]+>/g, " "))}</div>` : ""}
      </div>
    </div>`;
  }

  async _onAction_addBook(el) {
    const types = el.dataset.types.split(",");
    if (this._busy.has("add")) return;
    this._busy.add("add");
    this._addDialog._html = null;
    this._setDialogHtml(this._addDialog, this._renderAdd());
    try {
      const res = await this._api("POST", "books/add", { book: this._addBook, media_types: types, search: true });
      const failed = (res.results || []).filter((r) => !r.ok);
      if (failed.length) throw new Error(failed.map((f) => f.error).join("; "));
      const title = this._addBook.title;
      this._addDialog.close();
      this._showToast(`„${title}“ wird gesucht. Du siehst es unter „Downloads“.`);
      this._loadDownloads();
    } catch (err) {
      this._setError(err, "Hinzufügen");
    } finally {
      this._busy.delete("add");
      if (this._addDialog.open) this._addDialog._html = null;
    this._setDialogHtml(this._addDialog, this._renderAdd());
    }
  }

  // ── Downloads (Chaptarr queue + wanted) ─────────────────────────────

  async _loadDownloads(quiet = false) {
    try {
      const [queue, wanted, rescue] = await Promise.all([
        this._chaptarr("GET", `queue${qs({ page: 1, pageSize: 50, includeBook: true, includeAuthor: true })}`),
        this._chaptarr("GET", `wanted/missing${qs({ page: 1, pageSize: 30, monitored: true, includeAuthor: true, sortKey: "releaseDate", sortDirection: "descending" })}`).catch(() => null),
        this._api("GET", "books/rescue").catch(() => null),
      ]);
      const before = this._queue.length;
      this._queue = queue?.records || [];
      if (wanted) this._wanted = wanted.records || [];
      if (rescue) this._rescue = rescue;
      this._downloadsLoaded = true;
      // Something finished importing → refresh the library so it shows up.
      if (quiet && this._queue.length < before) {
        this._loadLibraryItems(this._libraryId, true);
      }
      if (!quiet || this._activeTab === "downloads" || this._queue.length !== before) this._render();
    } catch (err) {
      if (err?.body?.code === "restricted") this._setRestricted(true); // closed for this person: no error banner, no more polling
      else if (!quiet) this._setError(err, "Downloads");
    }
  }

  _queueState(item) {
    const blocked = item.trackedDownloadState === "importBlocked";
    const rescuing = (this._rescue.in_progress || []).includes(item.downloadId);
    const mismatch = (item.statusMessages || []).some((s) => (s.messages || []).some((m) => m.includes("but import matched")));
    if (rescuing || (blocked && mismatch && this._rescue.enabled)) return { label: "Wird zugeordnet…", cls: "info" };
    if (item.conversionStatus === "converting") {
      return { label: item.conversionMessage || "Wird umgewandelt…", cls: "info", pct: item.conversionProgress };
    }
    if (item.trackedDownloadState === "importing" || item.trackedDownloadState === "importPending") return { label: "Wird importiert…", cls: "info" };
    if (blocked || item.trackedDownloadStatus === "warning" || item.trackedDownloadStatus === "error") return { label: "Problem – bitte Bescheid geben", cls: "warn" };
    if (item.status === "queued" || item.status === "paused") return { label: "Wartet…", cls: "" };
    return { label: `Lädt · ${queueProgress(item)} %`, cls: "", pct: queueProgress(item) };
  }

  _renderDownloads() {
    if (!this._downloadsLoaded) return `<div class="bc-loading">Lade…</div>`;
    const queue = this._queue.length
      ? `<div class="bc-list">${this._queue
          .map((q) => {
            const s = this._queueState(q);
            const b = q.book || {};
            const media = b.mediaType === "audiobook" ? "Hörbuch" : b.mediaType === "ebook" ? "eBook" : "";
            return `<div class="bc-item" style="cursor:default">
              <div class="bc-cover"><div class="bc-cover-fallback">${esc(b.title || q.title)}</div>${chaptarrCoverImg(b)}</div>
              <div class="bc-item-main">
                <div class="bc-item-title">${esc(b.title || q.title)}</div>
                <div class="bc-pills">${media ? `<span class="bc-pill">${media}</span>` : ""}<span class="bc-pill ${s.cls}">${esc(s.label)}</span></div>
                ${typeof s.pct === "number" ? `<div class="bc-meter"><div style="width:${Math.round(s.pct)}%"></div></div>` : ""}
                ${q.timeleft && s.label.startsWith("Lädt") ? `<div class="bc-item-sub">noch ${esc(q.timeleft)} · ${esc(fmtBytes(q.size))}</div>` : ""}
                ${this._renderRemoveAsk("queue", q.id)}
              </div>
              <button class="bc-btn secondary round" data-action="askRemove" data-kind="queue" data-id="${q.id}" data-title="${esc(b.title || q.title)}" data-author="${esc(b.author?.authorName || q.author?.authorName || "")}" aria-label="Entfernen"><ha-icon icon="mdi:trash-can-outline"></ha-icon></button>
            </div>`;
          })
          .join("")}</div>`
      : `<div class="bc-empty">Gerade wird nichts geladen.</div>`;

    const wanted = this._wanted.length
      ? `<div class="bc-section-title">Wird gesucht</div>
         <div class="bc-list">${this._wanted
           .map((w) => {
             const media = w.mediaType === "audiobook" ? "Hörbuch" : "eBook";
             return `<div class="bc-item" style="cursor:default">
               <div class="bc-cover"><div class="bc-cover-fallback">${esc(w.title)}</div>${chaptarrCoverImg(w)}</div>
               <div class="bc-item-main">
                 <div class="bc-item-title">${esc(w.title)}</div>
                 <div class="bc-item-sub">${esc(w.author?.authorName || w.authorTitle || "")}</div>
                 <div class="bc-pills"><span class="bc-pill">${media}</span><span class="bc-pill">noch nicht verfügbar</span></div>
                 ${this._renderRemoveAsk("wanted", w.id)}
               </div>
               <button class="bc-btn secondary round" data-action="searchAgain" data-id="${w.id}" aria-label="Erneut suchen" ${this._busy.has(`search-${w.id}`) ? "disabled" : ""}><ha-icon icon="mdi:refresh"></ha-icon></button>
               <button class="bc-btn secondary round" data-action="askRemove" data-kind="wanted" data-id="${w.id}" data-title="${esc(w.title)}" data-author="${esc(w.author?.authorName || w.authorTitle || "")}" aria-label="Nicht mehr suchen"><ha-icon icon="mdi:trash-can-outline"></ha-icon></button>
             </div>`;
           })
           .join("")}</div>
         <div class="bc-hint">Diese Bücher gibt es gerade nirgends. Es wird automatisch weiter gesucht.</div>`
      : "";

    return `<div class="bc-section-title">Aktuell</div>${queue}${wanted}`;
  }

  // The trash button: asks first, then takes the entry off the list (what is removed besides it is up to the checkboxes).
  _renderRemoveAsk(kind, id) {
    const ask = this._removeAsk;
    if (!ask || ask.kind !== kind || ask.id !== id) return "";
    const box = (opt, text, checked) =>
      `<label><input type="checkbox" data-change="rmOpt" data-opt="${opt}" ${checked ? "checked" : ""}><span>${text}</span></label>`;
    const author = ask.author ? `„${esc(ask.author)}“` : "den Autor";
    return `<div class="bc-confirm">
      <div><b>„${esc(ask.title)}“</b> ${kind === "queue" ? "aus der Liste entfernen?" : "nicht mehr suchen?"}</div>
      ${kind === "queue" ? box("blocklist", "Genau dieses Paket nicht noch einmal laden (Sperrliste)", ask.opts.blocklist) : ""}
      ${kind === "queue" ? box("book", "Das Buch in Chaptarr auch löschen (nicht mehr suchen)", ask.opts.book) : ""}
      ${box("author", `Auch ${author} mit allen seinen Büchern in Chaptarr entfernen`, ask.opts.author)}
      <div class="bc-hint" style="margin-top:6px">Schon geladene Dateien bleiben unberührt. Bücher und Autoren, von denen es Dateien gibt, werden nicht gelöscht.</div>
      <div class="bc-actions-row">
        <button class="bc-btn" data-action="doRemove" ${this._busy.has(`rm-${kind}-${id}`) ? "disabled" : ""}><ha-icon icon="mdi:trash-can-outline"></ha-icon>Entfernen</button>
        <button class="bc-btn secondary" data-action="cancelRemove">Abbrechen</button>
      </div>
    </div>`;
  }

  _onAction_askRemove(el) {
    const { kind, id, title, author } = el.dataset;
    this._removeAsk = { kind, id: Number(id), title, author, opts: { blocklist: true, book: false, author: false } };
    this._render();
  }

  _onAction_cancelRemove() {
    this._removeAsk = null;
    this._render();
  }

  _onChange_rmOpt(el) {
    if (this._removeAsk) this._removeAsk.opts[el.dataset.opt] = el.checked;
  }

  async _onAction_doRemove() {
    const ask = this._removeAsk;
    if (!ask) return;
    const key = `rm-${ask.kind}-${ask.id}`;
    if (this._busy.has(key)) return;
    this._busy.add(key);
    this._render();
    const body =
      ask.kind === "queue"
        ? { queue_id: ask.id, blocklist: !!ask.opts.blocklist, remove_book: !!ask.opts.book, remove_author: !!ask.opts.author }
        : { book_id: ask.id, remove_book: true, remove_author: !!ask.opts.author };
    try {
      const res = await this._api("POST", "books/downloads/remove", body);
      this._removeAsk = null;
      if (ask.kind === "queue") this._queue = this._queue.filter((q) => q.id !== ask.id);
      else this._wanted = this._wanted.filter((w) => w.id !== ask.id);
      const kept = res.kept || [];
      this._showToast(
        kept.length
          ? "Entfernt – Buch oder Autor bleiben, weil es dazu schon Dateien gibt."
          : ask.opts.author
            ? "Entfernt, auch der Autor."
            : "Entfernt."
      );
      setTimeout(() => this._loadDownloads(), 2000);
    } catch (err) {
      if (err?.body?.code === "not_found") {
        this._removeAsk = null; // already gone: just refresh
        this._loadDownloads();
      } else this._setError(err, "Entfernen");
    } finally {
      this._busy.delete(key);
      this._render();
    }
  }

  async _onAction_searchAgain(el) {
    const id = Number(el.dataset.id);
    const key = `search-${id}`;
    this._busy.add(key);
    this._render();
    try {
      await this._chaptarr("POST", "command", { name: "BookSearch", bookIds: [id] });
      this._showToast("Suche gestartet.");
      setTimeout(() => this._loadDownloads(), 8000);
    } catch (err) {
      this._setError(err, "Suche");
    } finally {
      this._busy.delete(key);
      this._render();
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Visual editor
// ─────────────────────────────────────────────────────────────────────────

const EDITOR_SCHEMA = [
  { name: "title", selector: { text: {} } },
  {
    name: "default_tab",
    selector: {
      select: {
        mode: "dropdown",
        options: TABS.map((t) => ({ value: t.key, label: t.label })),
      },
    },
  },
  { name: "show_search", selector: { boolean: {} } },
  { name: "show_downloads", selector: { boolean: {} } },
  { name: "library_order", selector: { text: {} } },
  { name: "poll_seconds", selector: { number: { min: 5, max: 120, mode: "box", unit_of_measurement: "s" } } },
];

const EDITOR_LABELS = {
  title: "Titel",
  default_tab: "Start-Tab",
  show_search: "Tab „Suchen“ anzeigen",
  show_downloads: "Tab „Downloads“ anzeigen",
  library_order: "Reihenfolge der Bibliotheken (mit Komma, erste = Standard)",
  poll_seconds: "Aktualisierung (Sekunden)",
};

class BooksCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...DEFAULT_CONFIG, ...config };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._form) this._form.hass = hass;
  }

  _render() {
    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.computeLabel = (s) => EDITOR_LABELS[s.name] || s.name;
      this._form.addEventListener("value-changed", (ev) => {
        this._config = { ...this._config, ...ev.detail.value };
        this.dispatchEvent(new CustomEvent("config-changed", { detail: { config: this._config }, bubbles: true, composed: true }));
      });
      this.appendChild(this._form);
    }
    this._form.hass = this._hass;
    this._form.schema = EDITOR_SCHEMA;
    this._form.data = this._config;
  }
}

customElements.define(CARD_TAG, BooksCard);
customElements.define(EDITOR_TAG, BooksCardEditor);

window.customCards = window.customCards || [];
window.customCards.push({
  type: CARD_TAG,
  name: "Books Card",
  description: "eBooks & Hörbücher: Bibliothek, Reader, Player und Suche (Chaptarr + Audiobookshelf)",
  preview: false,
  documentationURL: "https://github.com/hypersonic30/ha-books-card",
});

console.info(`%c BOOKS-CARD %c ${CARD_VERSION} `, "color:white;background:#0a84ff;font-weight:700", "color:#0a84ff"); // eslint-disable-line no-console
