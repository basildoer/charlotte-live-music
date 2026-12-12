/**
 * Automated act descriptions for Songporch.
 *
 * Source order (Basil's decision, Dec 11 2026):
 *   1. The venue's own event page (JSON-LD description, og:/meta
 *      description, or a bio paragraph) — extracted at refresh time.
 *   2. Wikipedia, then MusicBrainz, as backfill — strict matching only.
 * Always stored with its source URL. Never invented: a wrong band's bio
 * is worse than none, so ambiguous matches are rejected and recorded.
 * Genre is never auto-filled from these sources (venue-stated rule).
 */

const UA = "Songporch/1.0 (https://songporch.app; live-music listings refresh)";
const DESCRIPTION_MAX_CHARS = 300;
const NEGATIVE_CACHE_DAYS = 30;

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&rsquo;/g, "’").replace(/&lsquo;/g, "‘")
    .replace(/&rdquo;/g, "”").replace(/&ldquo;/g, "“")
    .replace(/&hellip;/g, "…").replace(/&mdash;/g, "—").replace(/&ndash;/g, "–");
}

export function stripTags(s) {
  // Decode first so encoded markup (&lt;p&gt;) is stripped too, not shown.
  return decodeEntities(decodeEntities(String(s)).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

export function normalizeActName(act) {
  return String(act || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ").trim();
}

const STOP_TOKENS = new Set(["the", "a", "an", "and", "of", "with", "w", "ft", "feat", "featuring", "live", "show", "tour"]);
function significantTokens(act) {
  return normalizeActName(act).split(" ").filter((t) => t.length >= 3 && !STOP_TOKENS.has(t));
}

/* ------------------------------------------------------------------ */
/* act-name candidates for backfill matching                           */
/* ------------------------------------------------------------------ */

// Event-y listings that are not a single identifiable act: venue-page
// descriptions may still describe them, but Wikipedia/MusicBrainz
// backfill must not guess an act behind them.
const NOT_AN_ACT_RE = /\b(open mic|jam session|jazz jam|bluegrass jam|blues jam|brunch|after ?party|pre-?party|birthday celebration|benefit|showcase|festival|market|release party|album release|holiday show|christmas show|new year'?s eve|nye party|beer choir|line dance|karaoke|trivia|tribute|plays the music of|celebrating the music of|a night of|an evening of|songwriter'?s? night|writers? round)\b/i;

export function actCandidates(act) {
  let a = String(act || "").trim();
  a = a.replace(/\s*-\s*sold out\s*$/i, "").replace(/\s*\(sold out\)\s*$/i, "");
  a = a.replace(/\s*\((?:late show|second show[^)]*|reserved seats[^)]*|sro)\)\s*$/i, "");
  // "An Evening with X" / "Acoustic Evening with X" / "A Candlelight Christmas with X"
  a = a.replace(/^(?:an?\s+)?(?:acoustic\s+)?evening\s+with\s+/i, "");
  a = a.replace(/^a\s+candlelight\s+christmas\s+with\s+/i, "");
  // Headliner only: drop supports.
  a = a.split(/\s+(?:with|w\/|featuring|feat\.?|ft\.?)\s+/i)[0].trim();
  a = a.replace(/^live music:\s*/i, "");
  const candidates = [];
  const push = (c) => {
    c = String(c || "").replace(/\s*\([^)]*\)\s*$/g, "").replace(/[!.\s]+$/g, "").trim();
    if (c.length >= 2 && !candidates.some((x) => normalizeActName(x) === normalizeActName(c))) candidates.push(c);
  };
  // "Charlotte Symphony: Cirque de Noel" -> the orchestra is the act.
  const colon = a.match(/^([^:]{3,60}):\s+(.+)$/);
  if (colon && /\b(symphony|orchestra|ensemble|band|quartet|trio|choir|chorale)\b/i.test(colon[1])) {
    push(colon[1]);
  }
  // "Hannah Wicklund - The Red Gorilla Tour" -> headliner before tour suffix.
  const tour = a.match(/^(.+?)\s+[-–—]\s+.*\btour\b.*$/i);
  if (tour) push(tour[1]);
  push(a.replace(/\s+[-–—]\s+.*$/, ""));
  push(a);
  return candidates.slice(0, 3);
}

export function isBackfillableAct(act) {
  if (NOT_AN_ACT_RE.test(String(act || ""))) return false;
  const c = actCandidates(act)[0];
  if (!c) return false;
  // Multi-act bills ("A / B / C", "A, B & C") — headliner extraction is
  // unreliable, skip backfill rather than attach the wrong bio.
  if (/\s\/\s/.test(act) && act.split("/").length > 2) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* description quality gate                                            */
/* ------------------------------------------------------------------ */

const BOILERPLATE_RE = /\b(buy official tickets|find event and ticket information|share this event|donate what you can|nonprofit venue|standing room only|all ages|at the door|online fees|plus fees|doors:?\s*\d|show:?\s*\d|tickets?:\s*\$|click here|buy tickets|tickets? (?:are|on sale|available)|on sale(?: now| friday| soon)?|find tickets|seat map|doors (?:open|at)|show (?:starts|at)|box office|authorized (?:ticket )?sources?|only authorized|age (?:limit|restriction)|must be \d+|21\+|18\+|all ages|facebook|instagram|bandcamp|youtube|spotify|follow (?:us|them)|join us|don'?t miss|get ready|mark your calendar|save the date|limited (?:seats|tickets)|selling fast|free (?:entry|admission)|no cover|cover charge|food truck|drink special|happy hour|new release|beer release|collab(?:oration)? with|% abv|ipa\b|stout\b|lager\b|pilsner\b)\b/i;
const LOGISTICS_RE = /\b(?:doors|showtime|show time|starts at|begins at|tickets? \$|admission|\$\d|seating|standing room|reserved seats)\b/i;
const MUSIC_RE = /\b(band|singer|songwriter|musician|vocalist|guitarist|bassist|drummer|fiddler|banjo|mandolin|pianist|saxophonist|trumpet|jazz|bluegrass|americana|folk|rock|country|blues|soul|funk|indie|punk|metal|hip.?hop|rapper|orchestra|symphony|ensemble|quartet|trio|duo|choir|album|songs?|music|melod\w+|harmon\w+|acoustic|electric|touring|recorded|released|formed|based in|hailing from|known for)\b/i;

function sentenceSplit(text) {
  // Protect initials/abbreviations ("a.k.a.", "J. R.") from sentence cuts.
  const guarded = text.replace(/\b(?:[A-Za-z]\.){2,}/g, (m) => m.replace(/\./g, "\u0001"))
    .replace(/\b([A-Z])\.(?=\s+[A-Z])/g, "$1\u0001");
  return (guarded.match(/[^.!?]+[.!?]+["')\]]?\s*/g) || [guarded])
    .map((s) => s.replace(/\u0001/g, ".").trim()).filter(Boolean);
}

function capDescription(text) {
  let t = text.replace(/\s+/g, " ").trim();
  const sentences = sentenceSplit(t);
  if (sentences.length > 2) t = sentences.slice(0, 2).join(" ");
  if (t.length > DESCRIPTION_MAX_CHARS) {
    const cut = t.slice(0, DESCRIPTION_MAX_CHARS);
    const lastSentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
    if (lastSentence > 120) t = cut.slice(0, lastSentence + 1);
    else t = cut.replace(/\s+\S*$/, "").trimEnd() + "…";
  }
  return t;
}

/**
 * Clean + gate a candidate description. Returns the cleaned text or null
 * when it is junk (boilerplate, logistics, act-name repeat, beer release,
 * too short, or not about music/the act). Never invents text.
 */
export function cleanDescription(raw, act) {
  if (!raw) return null;
  let text = stripTags(String(raw));
  text = text.replace(/^["“]|["”]$/g, "").trim();
  if (text.length < 70) return null;
  if (text.split(/\s+/).length < 12) return null;
  const normText = normalizeActName(text);
  const normAct = normalizeActName(actCandidates(act)[0] || act);
  if (normText === normAct) return null;
  // Act-name repeat with only logistics after it.
  if (normAct && normText.startsWith(normAct) && text.length < normAct.length + 90 && LOGISTICS_RE.test(text)) return null;
  if (/^concert:\s/i.test(text) || /\bat\s+.+\bon\s+(?:mon|tue|wed|thu|fri|sat|sun)/i.test(text.slice(0, 160))) {
    const good = sentenceSplit(text).filter((x) => !/^concert:/i.test(x) && x.length >= 70);
    if (!good.length) return null;
    text = good.join(" ");
  }
  if (BOILERPLATE_RE.test(text)) {
    // Keep only clean sentences; if none survive, reject outright.
    const good = sentenceSplit(text).filter((s) => !BOILERPLATE_RE.test(s) && !LOGISTICS_RE.test(s) && s.length >= 40);
    if (!good.length) return null;
    text = good.join(" ");
    if (text.length < 50) return null;
  }
  // Relevance: must mention a significant act token or be clearly about music.
  const tokens = significantTokens(actCandidates(act)[0] || act);
  const mentionsAct = tokens.some((t) => normText.split(" ").includes(t));
  if (!mentionsAct && !MUSIC_RE.test(text)) return null;
  if (!MUSIC_RE.test(text) && !/\b(is|are|was|were)\b/i.test(text)) return null;
  // Name-list junk (venue calendars / seat-map pages): many capitalized
  // words, almost no lowercase function words.
  const words = text.split(/\s+/);
  const capRatio = words.filter((w) => /^[A-Z]/.test(w)).length / Math.max(words.length, 1);
  if (words.length >= 25 && capRatio > 0.75 && !/\b(is|are|was|were|the|and|from|with)\b.*\b(is|are|was|were)\b/i.test(text)) return null;
  return capDescription(text);
}

export function isUsableDescription(text, act) {
  return cleanDescription(text, act) !== null;
}

/* ------------------------------------------------------------------ */
/* venue-page extraction                                               */
/* ------------------------------------------------------------------ */

function metaContent(html, key, attr) {
  const patterns = [
    new RegExp(`<meta[^>]+${attr}=["']${key}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+${attr}=["']${key}["']`, "i"),
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return decodeEntities(m[1]);
  }
  return null;
}

function jsonLdDescriptions(html, act) {
  const out = [];
  const blocks = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
  const normAct = normalizeActName(actCandidates(act)[0] || act);
  for (const block of blocks) {
    const inner = block.replace(/<script[^>]*>/i, "").replace(/<\/script>/i, "");
    let data;
    try { data = JSON.parse(inner); } catch { continue; }
    const items = Array.isArray(data) ? data : (data["@graph"] || [data]);
    for (const item of items) {
      if (!item || typeof item !== "object" || !item.description) continue;
      const name = normalizeActName(item.name || "");
      // Only descriptions from an event whose name overlaps this act.
      if (name && normAct && !name.includes(normAct.split(" ")[0]) && !normAct.includes(name.split(" ")[0])) continue;
      out.push(String(item.description));
    }
  }
  return out;
}

function paragraphScore(text, act) {
  const normText = normalizeActName(text);
  const tokens = significantTokens(actCandidates(act)[0] || act);
  let score = 0;
  if (tokens.length && tokens.every((t) => normText.split(" ").includes(t))) score += 4;
  else if (tokens.some((t) => normText.split(" ").includes(t))) score += 2;
  if (MUSIC_RE.test(text)) score += 2;
  if (/\b(is a|are a|is an|formed|based in|hailing|known for|released|debut|songwriter|singer)\b/i.test(text)) score += 2;
  if (text.length >= 120 && text.length <= 700) score += 1;
  return score;
}

/**
 * Best description for an act from a venue event page's HTML:
 * JSON-LD description, then og:/meta description, then the best-scoring
 * bio paragraph. Every candidate passes the quality gate.
 */
export function extractDescriptionFromHtml(html, act) {
  if (!html) return null;
  const tokens = significantTokens(actCandidates(act)[0] || act).filter((t) => t.length >= 4);
  const mentionsAct = (text) => !tokens.length || tokens.some((t) => normalizeActName(text).split(" ").includes(t));
  for (const raw of jsonLdDescriptions(html, act)) {
    const cleaned = cleanDescription(raw, act);
    if (cleaned && mentionsAct(cleaned)) return cleaned;
  }
  for (const raw of [metaContent(html, "og:description", "property"), metaContent(html, "description", "name")]) {
    const cleaned = raw && cleanDescription(raw, act);
    if (cleaned && mentionsAct(cleaned)) return cleaned;
  }
  const paras = html.match(/<p[^>]*>([\s\S]{60,3000}?)<\/p>/gi) || [];
  let best = null, bestScore = 3; // require a real bio signal
  for (const p of paras) {
    const text = stripTags(p);
    const cleaned = cleanDescription(text, act);
    if (!cleaned || !mentionsAct(cleaned)) continue;
    const score = paragraphScore(text, act);
    if (score > bestScore) { best = cleaned; bestScore = score; }
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* Wikipedia backfill (strict)                                         */
/* ------------------------------------------------------------------ */

async function fetchJson(url, timeoutMs = 15000, retries = 2) {
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: ctrl.signal });
      if (res.status === 503 && attempt < retries) { await sleep(5000 * (attempt + 1)); continue; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally { clearTimeout(timer); }
  }
}

const WIKI_MUSIC_EVIDENCE_RE = /\b(band|singer|songwriter|musician|rapper|vocalist|guitarist|bassist|drummer|fiddler|banjoist|mandolinist|pianist|saxophonist|trumpeter|composer|conductor|orchestra|symphony|ensemble|quartet|trio|duo|choir|disc jockey|record producer|bluegrass|americana|folk rock|indie rock|jazz)\b/i;
const WIKI_NOT_MUSIC_RE = /\b(is an? (?:album|song|single|film|novel|book|play|musical|television|tv series|video game|painting|sculpture)|may refer to|is a (?:town|city|village|county|river|mountain|company|brand|restaurant|bar|brewery))\b/i;

export async function lookupWikipedia(candidate) {
  const variants = [candidate, `${candidate} (band)`, `${candidate} (musician)`, `${candidate} (singer)`, `${candidate} (rapper)`, `${candidate} (group)`];
  const params = new URLSearchParams({
    action: "query", format: "json", formatversion: "2", redirects: "1",
    prop: "extracts|categories|pageprops", exintro: "1", explaintext: "1", exsentences: "3",
    cllimit: "50", titles: variants.join("|"),
  });
  const data = await fetchJson(`https://en.wikipedia.org/w/api.php?${params}`);
  const pages = data?.query?.pages || [];
  const normCandidate = normalizeActName(candidate);
  const singleToken = normCandidate.split(" ").length === 1;
  for (const page of pages) {
    if (!page || page.missing || !page.extract) continue;
    if (page.pageprops && "disambiguation" in page.pageprops) continue;
    const title = String(page.title || "");
    const base = title.replace(/\s*\([^)]*\)\s*$/, "");
    if (normalizeActName(base) !== normCandidate) continue;
    const paren = (title.match(/\(([^)]*)\)\s*$/) || [])[1] || "";
    if (paren && !/band|musician|singer|rapper|group|duo|trio|quartet|orchestra|ensemble|choir|songwriter|guitarist/i.test(paren)) continue;
    // A bare common-word title ("Caskets", "Airshow") is too ambiguous
    // unless Wikipedia itself disambiguates it as a music act.
    if (singleToken && !paren) continue;
    const extract = stripTags(page.extract);
    if (WIKI_NOT_MUSIC_RE.test(extract.slice(0, 300))) continue;
    const cats = (page.categories || []).map((c) => c.title || "").join(" ");
    const musicEvidence = WIKI_MUSIC_EVIDENCE_RE.test(extract.slice(0, 400)) ||
      /musicians|singers|bands|rappers|songwriters|orchestras|ensembles/i.test(cats);
    if (!musicEvidence) continue;
    const cleaned = cleanDescription(extract, candidate);
    if (!cleaned) continue;
    return {
      description: cleaned,
      sourceUrl: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`,
      source: "wikipedia",
      matchedTitle: title,
    };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* MusicBrainz backfill (strict)                                       */
/* ------------------------------------------------------------------ */

let lastMusicBrainzAt = 0;
async function musicBrainzJson(url) {
  const wait = Math.max(0, 1100 - (Date.now() - lastMusicBrainzAt));
  if (wait) await sleep(wait);
  lastMusicBrainzAt = Date.now();
  return fetchJson(url);
}

export async function lookupMusicBrainz(candidate, showGenre = null) {
  const q = encodeURIComponent(`artist:"${candidate.replace(/"/g, "")}"`);
  const data = await musicBrainzJson(`https://musicbrainz.org/ws/2/artist/?query=${q}&fmt=json&limit=10`);
  const normCandidate = normalizeActName(candidate);
  const exact = (data?.artists || []).filter((a) => {
    if ((a.score ?? 0) < 95) return false;
    if (normalizeActName(a.name) === normCandidate) return true;
    return (a.aliases || []).some((al) => normalizeActName(al.name) === normCandidate);
  });
  if (!exact.length) return { result: null, ambiguous: false };
  let chosen = null;
  if (exact.length === 1) chosen = exact[0];
  else {
    // Disambiguate only on strong evidence: a single US artist whose
    // tags match the venue-stated genre, or a single artist with an
    // annotation/tags while others are bare stubs.
    const scored = exact.map((a) => {
      let s = 0;
      if (a.country === "US") s += 1;
      const tags = (a.tags || []).map((t) => t.name.toLowerCase());
      if (showGenre && tags.some((t) => showGenre.toLowerCase().includes(t) || t.includes(showGenre.toLowerCase()))) s += 3;
      if (tags.length) s += 1;
      if (a["life-span"]?.begin) s += 1;
      return { a, s };
    }).sort((x, y) => y.s - x.s);
    if (scored[0].s >= 4 && scored[0].s > scored[1].s) chosen = scored[0].a;
    else return { result: null, ambiguous: true, matches: exact.map((a) => `${a.name}${a.disambiguation ? ` (${a.disambiguation})` : ""}${a.area?.name ? `, ${a.area.name}` : ""}`) };
  }
  if (/tribute/i.test(chosen.disambiguation || "")) return { result: null, ambiguous: true, matches: [`${chosen.name} (${chosen.disambiguation})`] };
  const detail = await musicBrainzJson(`https://musicbrainz.org/ws/2/artist/${chosen.id}?inc=annotation+tags+genres&fmt=json`);
  const sourceUrl = `https://musicbrainz.org/artist/${chosen.id}`;
  if (detail.annotation) {
    const cleaned = cleanDescription(detail.annotation, candidate);
    if (cleaned) return { result: { description: cleaned, sourceUrl, source: "musicbrainz" }, ambiguous: false };
  }
  // No bio text: a one-liner built only from MusicBrainz structured
  // fields, attributed as such. Require enough fields to be informative.
  const tags = [...(detail.genres || []), ...(detail.tags || [])]
    .sort((a, b) => (b.count || 0) - (a.count || 0)).map((t) => t.name).filter((t,i,a)=>a.indexOf(t)===i).slice(0, 3);
  const area = detail.area?.name || detail["begin-area"]?.name || null;
  const begin = (detail["life-span"]?.begin || "").slice(0, 4);
  // A bare "music group from United States" is not evidence enough, and
  // a single common-word name matched to a non-US act with no genre
  // corroboration is exactly how wrong bios happen (e.g. "Landslide").
  const specificArea = area && !/^(united states|usa|united kingdom)$/i.test(area);
  if (!tags.length && !(specificArea && begin)) return { result: null, ambiguous: false };
  const singleToken = normCandidate.split(" ").length === 1;
  if (singleToken && chosen.country && chosen.country !== "US" && !showGenre) {
    return { result: null, ambiguous: true, matches: [`${chosen.name}${area ? `, ${area}` : ""} (single-word name, non-US, uncorroborated)`] };
  }
  const kind = detail.type === "Group" ? "music group" : detail.type === "Person" ? "musician" : "music act";
  let text = `${chosen.name} is a ${kind}`;
  if (area) text += ` from ${area}`;
  if (begin) text += `, active since ${begin}`;
  text += ".";
  if (tags.length) text += ` MusicBrainz tags: ${tags.join(", ")}.`;
  const cleaned = cleanDescription(text, candidate) || (text.length >= 50 ? capDescription(text) : null);
  if (!cleaned) return { result: null, ambiguous: false };
  return { result: { description: cleaned, sourceUrl, source: "musicbrainz" }, ambiguous: false };
}

/* ------------------------------------------------------------------ */
/* cache + backfill orchestration                                      */
/* ------------------------------------------------------------------ */

export function emptyDescriptionCache() {
  return { version: 1, entries: {} };
}

function cacheFresh(entry, now = Date.now()) {
  if (!entry || !entry.checkedAt) return false;
  if (entry.status === "found") return true;
  return now - Date.parse(entry.checkedAt) < NEGATIVE_CACHE_DAYS * 86400000;
}

/** Apply cached descriptions to shows that lack one. Returns count filled. */
export function applyDescriptionCache(shows, cache) {
  let filled = 0;
  for (const show of shows) {
    if (show.description) continue;
    const entry = cache.entries[normalizeActName(show.act)];
    if (entry?.status === "found" && entry.description) {
      show.description = entry.description;
      show.descriptionSourceUrl = entry.sourceUrl || null;
      filled++;
    }
  }
  return filled;
}

/** Record a venue-sourced description in the cache + propagate to same-act shows. */
export function recordVenueDescription(shows, cache, act, description, sourceUrl) {
  const key = normalizeActName(act);
  const existing = cache.entries[key];
  // Venue source beats backfill; never downgrade a venue description.
  if (!existing || existing.source !== "venue") {
    cache.entries[key] = {
      act, status: "found", description, sourceUrl, source: "venue",
      checkedAt: new Date().toISOString(),
    };
  }
  let filled = 0;
  for (const show of shows) {
    if (!show.description && normalizeActName(show.act) === key) {
      show.description = description;
      show.descriptionSourceUrl = sourceUrl;
      filled++;
    }
  }
  return filled;
}

/**
 * Wikipedia -> MusicBrainz backfill for acts still missing a description.
 * Bounded by `limit` acts per call; results (including negatives and
 * ambiguous rejections) are cached so refresh does not re-query.
 */
export async function backfillDescriptions(shows, cache, { limit = 40, log = null } = {}) {
  const stats = { checked: 0, wikipedia: 0, musicbrainz: 0, none: 0, ambiguous: 0, skippedCached: 0, filledShows: 0, rejected: [] };
  const byAct = new Map();
  for (const show of shows) {
    if (show.description) continue;
    const key = normalizeActName(show.act);
    if (!byAct.has(key)) byAct.set(key, show);
  }
  for (const [key, show] of byAct) {
    if (stats.checked >= limit) break;
    if (cacheFresh(cache.entries[key])) { stats.skippedCached++; continue; }
    if (!isBackfillableAct(show.act)) {
      cache.entries[key] = { act: show.act, status: "none", note: "not a single identifiable act", checkedAt: new Date().toISOString() };
      stats.none++;
      continue;
    }
    stats.checked++;
    let found = null, ambiguousNote = null;
    for (const candidate of actCandidates(show.act)) {
      try { found = await lookupWikipedia(candidate); } catch { /* try next source */ }
      if (found) break;
      await sleep(150);
    }
    if (!found) {
      for (const candidate of actCandidates(show.act)) {
        try {
          const mb = await lookupMusicBrainz(candidate, show.genre || null);
          if (mb.result) { found = mb.result; break; }
          if (mb.ambiguous) ambiguousNote = (mb.matches || []).join("; ");
        } catch { /* leave for a later run */ }
      }
    }
    if (found) {
      cache.entries[key] = {
        act: show.act, status: "found", description: found.description,
        sourceUrl: found.sourceUrl, source: found.source, checkedAt: new Date().toISOString(),
      };
      stats[found.source]++;
      if (log) log(`  ${found.source}: ${show.act}`);
    } else if (ambiguousNote) {
      cache.entries[key] = { act: show.act, status: "ambiguous", note: ambiguousNote, checkedAt: new Date().toISOString() };
      stats.ambiguous++;
      stats.rejected.push(`${show.act} — ambiguous MusicBrainz matches: ${ambiguousNote}`);
    } else {
      cache.entries[key] = { act: show.act, status: "none", checkedAt: new Date().toISOString() };
      stats.none++;
    }
  }
  stats.filledShows = applyDescriptionCache(shows, cache);
  return stats;
}

export function descriptionCoverage(shows) {
  const acts = new Map();
  for (const s of shows) {
    const key = normalizeActName(s.act);
    if (!acts.has(key)) acts.set(key, false);
    if (s.description) acts.set(key, true);
  }
  const withDesc = [...acts.values()].filter(Boolean).length;
  return {
    acts: acts.size, actsWithDescription: withDesc,
    shows: shows.length, showsWithDescription: shows.filter((s) => s.description).length,
  };
}
