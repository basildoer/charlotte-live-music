#!/usr/bin/env node
/**
 * Charlotte Live Music — refresh script (hosting package).
 *
 * Re-checks every venue's own events page and updates data/shows.json,
 * data/venues.json and data/meta.json. Designed to run as a scheduled job
 * (GitHub Actions — see .github/workflows/refresh.yml — or any cron that
 * can run Node).
 *
 * How it extracts listings (in order, per venue page):
 *  1. schema.org JSON-LD Event / MusicEvent blocks. This covers most
 *     WordPress "The Events Calendar" venue sites (Petra's, Middle C Jazz,
 *     Amos' Southend), Eventbrite event pages and Ticketmaster pages.
 *  2. Collection pages: if a venue page links to individual event pages on
 *     the same platform (Eventbrite /event/ links, Ticketmaster /event/
 *     links, The Events Calendar /event/ links), the script follows a
 *     bounded number of those links and extracts JSON-LD from each.
 *  3. Snug Harbor adapter: its homepage is WordPress block markup with
 *     date headers ("WEDNESDAY, DECEMBER 9") followed by the headliner and
 *     supports. DJ-only entries are skipped, matching the app's rules.
 *     Visulite Theatre adapter: its homepage lists one `.show-id` block
 *     per show (headliner, supports, date, doors/show times, prices).
 *  4. Anything else: the venue is flagged "unparsed" in
 *     data/refresh-report.json and its existing listings are kept.
 *
 * Rules the script never breaks:
 *  - Never invents a show, genre or description. Genre is set only when a
 *    source explicitly states one (almost never in structured data, so it
 *    stays null unless the source provides it).
 *  - A failed fetch never deletes listings. Only shows whose date is past
 *    are dropped.
 *  - Descriptions are filled in only from a fetched event page (JSON-LD
 *    description, meta description, or a paragraph mentioning the act),
 *    stored with the source URL. Nothing is made up.
 *  - DJ-only parties, karaoke, comedy, theater, sports and dance
 *    productions are excluded where the source makes that identifiable.
 *
 * Chunking (on-demand serverless triggers only):
 *   The scheduled refresh (GitHub Actions, .github/workflows/refresh.yml)
 *   runs the FULL refresh in one go — Actions has no 60-second function
 *   limit, so no chunking is needed there. The --chunk / --chunks flags
 *   remain for the on-demand endpoints (Vercel /api/refresh and the
 *   Netlify function), which still cap out well under a full 33-venue run
 *   (Vercel Hobby: 60 seconds; Netlify free: ~30 seconds). For those, the
 *   daily refresh is split into 4 chunks of 8-9 venues. Venues are
 *   assigned round-robin over the venues.json order, which spreads the
 *   URL-bearing venues (and the heavy collection-page ones) across chunks:
 *     chunk 1 (9 venues, 8 with URLs): Amor Artis, Booth Playhouse,
 *       Knight Theater, NoDa Brewing, Petra's, Spectrum Center,
 *       The Milestone, Triple C Brewing, Wooden Robot (The Chamber)
 *     chunk 2 (8 venues, 4 with URLs): Amos' Southend, Divine Barrel,
 *       Lore, Olde Mecklenburg (Ballantyne), Replay, Sycamore,
 *       The Underground, U.S. National Whitewater Center
 *     chunk 3 (8 venues, 6 with URLs): Birdsong, Eighty Eights,
 *       Middle C Jazz, Olde Mecklenburg (LoSo), Resident Culture,
 *       The Evening Muse, Tommy's Pub, Visulite Theatre
 *     chunk 4 (8 venues, 5 with URLs): Bojangles, Free Range,
 *       Neighborhood Theatre, Ovens, Snug Harbor, The Fillmore,
 *       Town Brewing, Wooden Robot (South End)
 *   One on-demand run per chunk covers a slice of the venues; repeated
 *   taps rotate through the chunks (see rotatingChunk). A chunk run also
 *   enriches descriptions only for its own venues' shows (still capped
 *   at --limit fetches) and merges its per-venue results into the shared
 *   data/refresh-report.json, so the report always reflects the latest
 *   run of every chunk.
 *
 * Usage:
 *   node refresh/refresh.mjs --data ./data [--venues "Petra's,Snug Harbor"]
 *                              [--limit 25] [--dry-run]
 *                              [--chunk 2] [--chunks 4]
 *
 *   --data      data directory (default: ../data relative to this file)
 *   --venues    comma-separated venue names to check (default: all;
 *               intersects with --chunk when both are given)
 *   --limit     max description-enrichment fetches per run (default 25)
 *   --dry-run   fetch and parse, print the report, write nothing
 *   --chunk     1-based chunk to run (default: all venues). Also via
 *               REFRESH_CHUNK env var.
 *   --chunks    number of chunks (default 4). Also via REFRESH_CHUNKS.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UA = "CharlotteLiveMusicRefresh/1.0 (scheduled listing refresh)";
const FETCH_TIMEOUT_MS = 20000;
const VENUE_CONCURRENCY = 4;
const COLLECTION_LINK_LIMIT = 40;
const DESCRIPTION_MAX_CHARS = 400;

const EXCLUDED_RE = /\b(karaoke|comedy|ballet|nutcracker|trivia|yoga|sip\s*&\s*stitch|run\s+club|market)\b/i;
const DJ_ONLY_RE = /\bDJ\b/;

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const out = {
    dataDir: path.join(__dirname, "..", "data"),
    venues: null, limit: 25, dryRun: false,
    chunk: process.env.REFRESH_CHUNK ? parseInt(process.env.REFRESH_CHUNK, 10) : null,
    chunks: process.env.REFRESH_CHUNKS ? parseInt(process.env.REFRESH_CHUNKS, 10) : 4,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data") out.dataDir = argv[++i];
    else if (a === "--venues") out.venues = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--limit") out.limit = parseInt(argv[++i], 10) || 0;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--chunk") out.chunk = parseInt(argv[++i], 10) || null;
    else if (a === "--chunks") out.chunks = parseInt(argv[++i], 10) || 4;
  }
  return out;
}

// Chunk assignment: venues are dealt round-robin over the venues.json
// order, so the URL-bearing venues (and the heavy collection-page ones)
// spread evenly across chunks. Deterministic, and self-adjusts when
// venues are added or removed. No --chunk means "all venues" (the
// pre-chunking behavior, used for local full runs).
function selectChunk(venues, chunk, chunks) {
  if (!chunk) return venues;
  if (!Number.isInteger(chunks) || chunks < 1) throw new Error(`--chunks must be >= 1 (got ${chunks})`);
  if (!Number.isInteger(chunk) || chunk < 1 || chunk > chunks) {
    throw new Error(`--chunk must be between 1 and ${chunks} (got ${chunk})`);
  }
  return venues.filter((_, i) => (i % chunks) + 1 === chunk);
}

// Rotating chunk for on-demand triggers (Refresh button / background
// check): picks a different chunk each UTC hour so repeated taps spread
// the work instead of re-checking the same venues.
function rotatingChunk(chunks, now = new Date()) {
  return (now.getUTCHours() % chunks) + 1;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
}

function stripTags(s) {
  return decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return fallback; }
}

function writeJsonAtomic(file, value) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function todayIso() {
  // The audience is in Charlotte: "today" is the Eastern date, not the
  // server's local date. Vercel runs on UTC, so after 7 PM ET the UTC
  // date is already tomorrow — using it here dropped tonight's shows as
  // "past" on every evening refresh.
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

function normalizeAct(act) {
  return act.toLowerCase().replace(/[–—]/g, "-").replace(/[^a-z0-9]+/g, " ").trim();
}

function showKey(act, date, venue) {
  return `${normalizeAct(act)}|${date}|${venue}`;
}

function formatTime12(iso) {
  const m = iso.match(/T(\d{2}):(\d{2})/);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = m[2];
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${h}:${min} ${ap}`;
}

function truncateDescription(text) {
  let t = text.replace(/\s+/g, " ").trim();
  // Keep at most two sentences / DESCRIPTION_MAX_CHARS.
  const sentences = t.match(/[^.!?]+[.!?]+["')\]]?\s*/g);
  if (sentences && sentences.length > 0) {
    t = sentences.slice(0, 2).join("").trim();
  }
  if (t.length > DESCRIPTION_MAX_CHARS) t = t.slice(0, DESCRIPTION_MAX_CHARS - 1).trimEnd() + "…";
  return t;
}

/* ------------------------------------------------------------------ */
/* fetching                                                            */
/* ------------------------------------------------------------------ */

async function fetchText(url, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html,application/json" }, signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      clearTimeout(timer);
      if (attempt === retries) throw err;
      await sleep(800);
    }
  }
}

/* ------------------------------------------------------------------ */
/* extraction                                                          */
/* ------------------------------------------------------------------ */

// schema.org Event / MusicEvent blocks. Returns normalized events.
function extractJsonLdEvents(html, pageUrl) {
  const events = [];
  const blocks = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of blocks) {
    const inner = block.replace(/<script[^>]*>/i, "").replace(/<\/script>/i, "");
    let data;
    try { data = JSON.parse(inner); } catch { continue; }
    const items = Array.isArray(data) ? data : (data["@graph"] || [data]);
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const type = String(item["@type"] || "");
      if (!/Event/i.test(type)) continue;
      const name = item.name && String(item.name).trim();
      const start = item.startDate && String(item.startDate);
      if (!name || !start || !/^\d{4}-\d{2}-\d{2}/.test(start)) continue;
      events.push({
        act: name,
        date: start.slice(0, 10),
        time: formatTime12(start),
        url: (item.url && String(item.url)) || pageUrl,
        price: priceFromOffers(item.offers),
        description: item.description ? truncateDescription(stripTags(String(item.description))) : null,
        genre: item.genre ? String(item.genre) : null,
      });
    }
  }
  return events;
}

function priceFromOffers(offers) {
  if (!offers) return null;
  const list = Array.isArray(offers) ? offers : [offers];
  const prices = [];
  for (const o of list) {
    if (!o || typeof o !== "object") continue;
    if (o.price === 0 || o.price === "0" || /free/i.test(String(o.availability || ""))) return "Free";
    const p = parseFloat(o.price);
    if (!Number.isNaN(p)) prices.push(p);
    else if (o.price) return String(o.price);
  }
  if (!prices.length) return null;
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const fmt = (n) => "$" + (Number.isInteger(n) ? String(n) : n.toFixed(2));
  return low === high ? fmt(low) : `${fmt(low)} - ${fmt(high)}`;
}

// Links from a collection page to individual event pages on the same
// platform (Eventbrite, Ticketmaster, The Events Calendar).
function extractEventLinks(html, baseUrl) {
  const base = new URL(baseUrl);
  const out = new Set();
  const hrefs = html.match(/href=["']([^"']+)["']/gi) || [];
  for (const h of hrefs) {
    const m = h.match(/href=["']([^"']+)["']/i);
    if (!m) continue;
    let u;
    try { u = new URL(m[1], base); } catch { continue; }
    if (u.origin !== base.origin) continue;
    if (/\/(e|event)\//.test(u.pathname) && !u.pathname.endsWith("/events") && !u.pathname.endsWith("/events/")) {
      u.search = "";
      u.hash = "";
      out.add(u.toString());
    }
  }
  return [...out].slice(0, COLLECTION_LINK_LIMIT);
}

// Visulite Theatre homepage: one <div class="show-id"> per show, e.g.
//   <h3 class="text-primary">SOUTHERN CULTURE ON THE SKIDS</h3>
//   <p class="text-primary">with THE FALLING PEBBLES</p>
//   <h3 class="mb-4">Friday, December 11, 2026 at ...</h3>
//   <p>Doors open at 07:00 PM / Show starts at 08:00 PM</p>
//   <p>Tickets are <a>$20.00 advanced</a> / $25.00 day of show</p>
function extractVisuliteEvents(html, pageUrl) {
  const months = { January: 1, February: 2, March: 3, April: 4, May: 5, June: 6, July: 7, August: 8, September: 9, October: 10, November: 11, December: 12 };
  const events = [];
  const blocks = html.split('<div class="show-id"');
  for (const block of blocks.slice(1)) {
    const headliner = block.match(/<h3 class="text-primary">([^<]+)<\/h3>/i);
    const support = block.match(/<p class="text-primary">with ([^<]+)<\/p>/i);
    const dateM = block.match(/<h3 class="mb-4">\s*\w+,\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})/i);
    if (!headliner || !dateM) continue;
    const date = `${dateM[3]}-${String(months[dateM[1]]).padStart(2, "0")}-${String(parseInt(dateM[2], 10)).padStart(2, "0")}`;
    const timeM = block.match(/Show starts at\s+(\d{1,2}):(\d{2})\s*([AP]M)/i);
    const time = timeM ? `${parseInt(timeM[1], 10)}:${timeM[2]} ${timeM[3].toUpperCase()}` : null;
    const priceM = block.match(/Tickets are\s*<a[^>]*>([^<]+)<\/a>/i);
    const idM = block.match(/\/shows\/details\/showID\/(\d+)/i);
    let act = stripTags(headliner[1]).trim();
    if (support) act += " with " + stripTags(support[1]).trim();
    if (EXCLUDED_RE.test(act)) continue;
    events.push({
      act, date, time,
      url: idM ? `https://visulite.com/shows/details/showID/${idM[1]}` : pageUrl,
      price: priceM ? stripTags(priceM[1]).trim() : null,
      description: null, genre: null,
    });
  }
  return events;
}

// Snug Harbor homepage: WordPress block markup, e.g.
//   <p><strong>WEDNESDAY, DECEMBER 9</strong></p>
//   <p class="...has-x-large-font-size...">“HEADLINER”</p>
//   <p><strong>w/ Support</strong></p>
//   <p><strong>Another Support</strong></p>
//   <p><a ...>TICKETS</a> – <strong>21+</strong></p>
//
// Each show's block runs from its date header to the next date header.
// Date headers carry no year, so the year rolls over when the month number
// drops (December -> January). Supports are the <strong> lines inside the
// block (before the TICKETS link), excluding age markers.
function extractSnugEvents(html, venueName) {
  const months = { JANUARY: 1, FEBRUARY: 2, MARCH: 3, APRIL: 4, MAY: 5, JUNE: 6, JULY: 7, AUGUST: 8, SEPTEMBER: 9, OCTOBER: 10, NOVEMBER: 11, DECEMBER: 12 };
  const dateRe = /<strong>(MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY|SUNDAY),\s+(JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)\s+(\d{1,2})(?:,\s*(\d{4}))?<\/strong>/gi;
  const headers = [...html.matchAll(dateRe)];
  const events = [];
  let year = new Date().getFullYear();
  let prevMonth = null;
  for (let i = 0; i < headers.length; i++) {
    const m = headers[i];
    const month = months[m[2].toUpperCase()];
    if (prevMonth !== null && month < prevMonth) year++;
    prevMonth = month;
    if (m[4]) year = parseInt(m[4], 10);
    const day = parseInt(m[3], 10);
    const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const blockStart = m.index + m[0].length;
    const blockEnd = i + 1 < headers.length ? headers[i + 1].index : Math.min(html.length, blockStart + 4000);
    const blockFull = html.slice(blockStart, blockEnd);
    const ticket = blockFull.match(/href=["']([^"']+)["'][^>]*>\s*TICKETS/i);
    let block = blockFull;
    const ticketsAt = blockFull.search(/TICKETS/i);
    if (ticketsAt !== -1) block = blockFull.slice(0, ticketsAt);
    const headliner = block.match(/has-x-large-font-size[^>]*>(?:<[^>]+>)?([^<]+)/i);
    if (!headliner) continue;
    let act = stripTags(headliner[1]).replace(/[“”"]/g, "").trim();
    const supports = [...block.matchAll(/<strong>([^<]+)<\/strong>/gi)]
      .map((s) => stripTags(s[1]).trim().replace(/[“”"]/g, "").replace(/^w\/\s*/i, "").replace(/^&\s*/i, ""))
      .filter((s) => s && s !== act && !/^(21\+|18\+|all ages|all-ages)/i.test(s));
    if (supports.length) act += " with " + supports.join(", ");
    // Skip DJ-only entries and non-music entries, matching the app's rules.
    if (DJ_ONLY_RE.test(act) || EXCLUDED_RE.test(act)) continue;
    events.push({ act, date, time: null, url: ticket ? ticket[1] : null, price: null, description: null, genre: null });
  }
  return events;
}

// Best description for an act from an event page's HTML.
function extractDescription(html, act) {
  // 1) JSON-LD description of a matching event.
  for (const ev of extractJsonLdEvents(html, "")) {
    if (ev.description && normalizeAct(ev.act).includes(normalizeAct(act).split(" ")[0])) {
      return ev.description;
    }
  }
  // 2) Meta description, only if it actually talks about the act.
  const meta = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
  const firstWord = normalizeAct(act).split(" ").find((w) => w.length >= 3);
  if (meta && firstWord) {
    const text = decodeEntities(meta[1]).trim();
    if (text.length > 60 && text.toLowerCase().includes(firstWord)) return truncateDescription(text);
  }
  // 3) First substantial paragraph mentioning the act.
  const paras = html.match(/<p[^>]*>([\s\S]{80,2000}?)<\/p>/gi) || [];
  for (const p of paras) {
    const text = stripTags(p);
    if (text.length > 80 && firstWord && text.toLowerCase().includes(firstWord)) return truncateDescription(text);
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* merge                                                               */
/* ------------------------------------------------------------------ */

function headlinerOf(act) {
  return act.split(/\s+with\s+/i)[0].split(/\s+w\/\s+/i)[0].trim();
}

function mergeShows(existing, found, venueName) {
  const byKey = new Map(existing.map((s) => [showKey(s.act, s.date, s.venue), s]));
  // Secondary index: same date + venue + headliner. Venue pages often list
  // supports ("HEADLINER with SUPPORT") while the stored listing has the
  // headliner only; without this the same show would be added twice.
  const byHeadliner = new Map();
  for (const s of existing) {
    const k = `${s.date}|${s.venue}|${normalizeAct(headlinerOf(s.act))}`;
    if (!byHeadliner.has(k)) byHeadliner.set(k, s);
  }
  let added = 0, updated = 0;
  for (const f of found) {
    if (f.venue !== venueName) f.venue = venueName;
    if (EXCLUDED_RE.test(f.act)) continue;
    const key = showKey(f.act, f.date, f.venue);
    let cur = byKey.get(key);
    if (!cur) {
      cur = byHeadliner.get(`${f.date}|${f.venue}|${normalizeAct(headlinerOf(f.act))}`);
    }
    if (!cur) {
      existing.push({
        act: f.act, date: f.date, time: f.time || null, venue: f.venue,
        genre: f.genre || null, price: f.price || null, url: f.url || null,
        description: f.description || null, descriptionSourceUrl: f.description && f.url ? f.url : null,
      });
      byKey.set(key, existing[existing.length - 1]);
      added++;
    } else {
      let changed = false;
      for (const field of ["time", "price", "url", "genre"]) {
        if (f[field] && !cur[field]) { cur[field] = f[field]; changed = true; }
      }
      if (f.description && !cur.description) {
        cur.description = f.description;
        cur.descriptionSourceUrl = f.url || null;
        changed = true;
      }
      if (changed) updated++;
    }
  }
  return { added, updated };
}

/* ------------------------------------------------------------------ */
/* per-venue check                                                     */
/* ------------------------------------------------------------------ */

async function checkVenue(venue) {
  const result = { venue: venue.name, status: "unparsed", found: 0, added: 0, updated: 0, error: null };
  if (!venue.events_url) {
    result.status = "no-url";
    return { result, events: [] };
  }
  let html;
  try {
    html = await fetchText(venue.events_url);
  } catch (err) {
    result.status = "failed";
    result.error = String(err.message || err);
    return { result, events: [] };
  }

  let events = extractJsonLdEvents(html, venue.events_url);

  // Snug Harbor's homepage uses block markup instead of JSON-LD.
  if (venue.name === "Snug Harbor") {
    events = events.concat(extractSnugEvents(html, venue.name));
  }

  // Visulite Theatre's homepage uses one .show-id block per show.
  if (venue.name === "Visulite Theatre") {
    events = events.concat(extractVisuliteEvents(html, venue.events_url));
  }

  // Collection page: follow links to individual event pages.
  if (events.length === 0) {
    const links = extractEventLinks(html, venue.events_url);
    if (links.length) {
      const pages = await Promise.allSettled(links.map((u) => fetchText(u)));
      for (const p of pages) {
        if (p.status === "fulfilled") events = events.concat(extractJsonLdEvents(p.value, venue.events_url));
      }
    }
  }

  if (events.length === 0) {
    result.status = "unparsed";
    return { result, events: [] };
  }
  result.status = "ok";
  result.found = events.length;
  return { result, events };
}

/* ------------------------------------------------------------------ */
/* description enrichment                                              */
/* ------------------------------------------------------------------ */

async function enrichDescriptions(shows, limit, venueNames = null) {
  // In a chunked run only the chunk's own venues are enriched, so the
  // fetch count stays bounded per run; a full run enriches all venues.
  const targets = shows.filter((s) => !s.description && s.url && (!venueNames || venueNames.has(s.venue)));
  let enriched = 0;
  for (const show of targets.slice(0, limit)) {
    try {
      const html = await fetchText(show.url);
      const desc = extractDescription(html, show.act);
      if (desc) {
        show.description = desc;
        show.descriptionSourceUrl = show.url;
        enriched++;
      }
    } catch { /* leave null; try again next run */ }
    await sleep(300);
  }
  return enriched;
}

/* ------------------------------------------------------------------ */
/* main run                                                            */
/* ------------------------------------------------------------------ */

export async function runRefresh(opts = {}) {
  const dataDir = opts.dataDir || path.join(__dirname, "..", "data");
  const venueFilter = opts.venues || null;
  const enrichLimit = opts.limit ?? 25;
  const dryRun = !!opts.dryRun;
  const chunks = opts.chunks || 4;
  const chunk = opts.chunk || null;
  const startedAt = new Date().toISOString();

  const shows = loadJson(path.join(dataDir, "shows.json"), []);
  const venues = loadJson(path.join(dataDir, "venues.json"), []);
  const meta = loadJson(path.join(dataDir, "meta.json"), {});

  // Chunk first, then the --venues filter, so the two intersect.
  const chunkVenues = selectChunk(venues, chunk, chunks);
  const selected = venueFilter
    ? chunkVenues.filter((v) => venueFilter.includes(v.name))
    : chunkVenues;

  const report = {
    startedAt,
    chunk: chunk || null,
    chunks,
    venuesChecked: selected.length,
    perVenue: [],
    added: 0, updated: 0, enriched: 0,
    droppedPast: 0,
    errors: [],
  };

  // Check venues in small parallel batches.
  const queue = [...selected];
  const workers = Array.from({ length: Math.min(VENUE_CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const venue = queue.shift();
      const { result, events } = await checkVenue(venue);
      const merged = mergeShows(shows, events, venue.name);
      result.added = merged.added;
      result.updated = merged.updated;
      report.added += merged.added;
      report.updated += merged.updated;
      report.perVenue.push(result);
      await sleep(400);
    }
  });
  await Promise.all(workers);

  // Drop only past shows; never drop on fetch failure.
  const t = todayIso();
  const before = shows.length;
  const kept = shows.filter((s) => s.date >= t);
  report.droppedPast = before - kept.length;
  shows.length = 0;
  shows.push(...kept);
  shows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.time || "").localeCompare(b.time || "")));

  // Fill in descriptions for shows that have a link and no description yet.
  // In a chunked run only this chunk's venues are enriched (still capped
  // at --limit fetches), so the run stays inside the function time limit.
  report.enriched = await enrichDescriptions(
    shows, enrichLimit, new Set(selected.map((v) => v.name)),
  );

  // Refresh per-venue show counts.
  const counts = {};
  for (const s of shows) counts[s.venue] = (counts[s.venue] || 0) + 1;
  for (const v of venues) v.showCount = counts[v.name] || 0;

  const finishedAt = new Date().toISOString();
  report.finishedAt = finishedAt;
  report.totalShows = shows.length;

  if (!dryRun) {
    writeJsonAtomic(path.join(dataDir, "shows.json"), shows);
    writeJsonAtomic(path.join(dataDir, "venues.json"), venues);
    writeJsonAtomic(path.join(dataDir, "meta.json"), {
      ...meta,
      lastRefreshedAt: finishedAt,
      today: t,
      generatedAt: finishedAt,
      source: "hosting refresh script (venues' own pages)",
      showCount: shows.length,
      venueCount: venues.length,
      lastChunk: chunk || null,
    });
    // A chunked run merges its per-venue results into the shared report
    // (see mergeChunkReport), so refresh-report.json always reflects the
    // latest run of every chunk. A full run replaces it outright.
    const reportToWrite = chunk
      ? mergeChunkReport(loadJson(path.join(dataDir, "refresh-report.json"), null), report)
      : report;
    writeJsonAtomic(path.join(dataDir, "refresh-report.json"), reportToWrite);
    return reportToWrite;
  }

  return report;
}

// Combine one chunk's report with the previous combined report: keep the
// latest per-venue entry of every chunk, replace this chunk's entries,
// and sum added/updated/enriched across chunks. Each per-venue entry is
// tagged with its chunk, and chunkRuns records when each chunk last ran,
// so a stale chunk is visible in the file.
function mergeChunkReport(previous, report) {
  const prev = previous && Array.isArray(previous.perVenue)
    ? previous
    : { perVenue: [], enrichedByChunk: {}, chunkRuns: {} };
  const perVenue = prev.perVenue.filter((e) => e.chunk !== report.chunk);
  for (const e of report.perVenue) perVenue.push({ ...e, chunk: report.chunk });
  perVenue.sort((a, b) => a.venue.localeCompare(b.venue));
  const enrichedByChunk = { ...(prev.enrichedByChunk || {}), [report.chunk]: report.enriched };
  const chunkRuns = { ...(prev.chunkRuns || {}), [report.chunk]: report.startedAt };
  return {
    ...report,
    perVenue,
    added: perVenue.reduce((n, e) => n + (e.added || 0), 0),
    updated: perVenue.reduce((n, e) => n + (e.updated || 0), 0),
    enriched: Object.values(enrichedByChunk).reduce((n, v) => n + v, 0),
    enrichedByChunk,
    chunkRuns,
  };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

// Pure helpers are exported for testing and for the platform wrappers.
export { extractJsonLdEvents, extractVisuliteEvents, extractSnugEvents, extractDescription, mergeShows, selectChunk, rotatingChunk };

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  runRefresh(opts)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      const failed = report.perVenue.filter((v) => v.status === "failed" || v.status === "unparsed");
      if (failed.length) {
        console.log(`\n${failed.length} venue(s) need attention (listings kept as-is):`);
        for (const f of failed) console.log(` - ${f.venue}: ${f.status}${f.error ? " (" + f.error + ")" : ""}`);
      }
    })
    .catch((err) => {
      console.error("Refresh failed:", err);
      process.exit(1);
    });
}
