#!/usr/bin/env node
/**
 * Standalone band-description backfill for Songporch.
 *
 * Order: venue event pages first, then Wikipedia, then MusicBrainz
 * (strict matching; ambiguous matches rejected). Results are cached in
 * data/descriptions.json so the daily refresh reuses them and does not
 * re-query. Junk descriptions already on file (ticket boilerplate,
 * act-name repeats, beer releases) are cleared by the quality gate and
 * refilled from a real source or left honestly empty.
 *
 * Usage:
 *   node refresh/backfill-descriptions.mjs [--data ./data]
 *        [--venue-limit 400] [--limit 500] [--dry-run] [--force]
 *   --venue-limit  max venue-page fetches (default 400; 0 skips)
 *   --limit        max acts checked against Wikipedia/MusicBrainz
 *   --force        ignore negative-cache freshness
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanDescription, extractDescriptionFromHtml, backfillDescriptions,
  applyDescriptionCache, recordVenueDescription, descriptionCoverage,
  emptyDescriptionCache, normalizeActName, sleep,
} from "./descriptions.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UA = "Songporch/1.0 (https://songporch.app; live-music listings refresh)";

function parseArgs(argv) {
  const out = { dataDir: path.join(__dirname, "..", "data"), venueLimit: 400, limit: 500, dryRun: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--data") out.dataDir = argv[++i];
    else if (argv[i] === "--venue-limit") out.venueLimit = parseInt(argv[++i], 10) || 0;
    else if (argv[i] === "--limit") out.limit = parseInt(argv[++i], 10) || 0;
    else if (argv[i] === "--dry-run") out.dryRun = true;
    else if (argv[i] === "--force") out.force = true;
  }
  return out;
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html" }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(timer); }
}

export async function runBackfill(opts = {}) {
  const dataDir = opts.dataDir || path.join(__dirname, "..", "data");
  const shows = loadJson(path.join(dataDir, "shows.json"), []);
  const cache = loadJson(path.join(dataDir, "descriptions.json"), emptyDescriptionCache());
  if (!cache.entries) cache.entries = {};
  if (opts.force) {
    for (const e of Object.values(cache.entries)) if (e.status !== "found") e.checkedAt = "1970-01-01T00:00:00Z";
  }
  const before = descriptionCoverage(shows);

  // Quality gate on what's already on file: junk becomes honestly empty.
  let cleared = 0;
  for (const show of shows) {
    if (show.description && !cleanDescription(show.description, show.act)) {
      show.description = null;
      show.descriptionSourceUrl = null;
      cleared++;
    } else if (show.description) {
      show.description = cleanDescription(show.description, show.act);
    }
  }
  applyDescriptionCache(shows, cache);

  // 1) Venue event pages. Dedupe fetches by URL; one description
  //    propagates to every show by the same act.
  let venueFetched = 0, venueFilled = 0;
  if ((opts.venueLimit ?? 400) > 0) {
    const targets = [];
    const seenAct = new Set();
    for (const show of shows) {
      if (show.description || !show.url) continue;
      const key = normalizeActName(show.act);
      if (seenAct.has(key)) continue;
      seenAct.add(key);
      targets.push(show);
    }
    const htmlCache = new Map();
    const queue = targets.slice(0, opts.venueLimit ?? 400);
    const workers = Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const show = queue.shift();
        try {
          if (!htmlCache.has(show.url)) {
            htmlCache.set(show.url, await fetchText(show.url));
            venueFetched++;
          }
          const desc = extractDescriptionFromHtml(htmlCache.get(show.url), show.act);
          if (desc) venueFilled += recordVenueDescription(shows, cache, show.act, desc, show.url);
        } catch { /* blocked/dead page: backfill sources get their turn */ }
        await sleep(120);
      }
    });
    await Promise.all(workers);
  }

  // 2) Wikipedia -> MusicBrainz for the rest.
  const stats = await backfillDescriptions(shows, cache, {
    limit: opts.limit ?? 500,
    log: opts.log || null,
  });

  const after = descriptionCoverage(shows);
  const report = { before, after, clearedJunk: cleared, venueFetched, venueFilledShows: venueFilled, backfill: stats };
  if (!opts.dryRun) {
    writeJsonAtomic(path.join(dataDir, "shows.json"), shows);
    writeJsonAtomic(path.join(dataDir, "descriptions.json"), cache);
  }
  return report;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runBackfill({ ...parseArgs(process.argv.slice(2)), log: (m) => console.log(m) })
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((err) => { console.error("Backfill failed:", err); process.exit(1); });
}
