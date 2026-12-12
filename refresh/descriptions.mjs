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
const DESCRIPTION_MAX_CHARS = 600;
const NEGATIVE_CACHE_DAYS = 30;
// Bump when extraction changes materially: venue-sourced cache entries
// from an older extractor are re-checked (bounded per refresh run) so
// stored fragments self-heal instead of living forever in the cache.
// v2 (Dec 11 2026): start at the bio's first sentence (strip leading
// logistics sharing that sentence), ~600-char cap, ellipsis if cut.
export const DESCRIPTION_EXTRACTOR_VERSION = 2;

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

const BOILERPLATE_RE = /\b(presents(?=\s*:)|meal package|not a concert ticket|special entry|vip (?:package|upgrade)|you are here|get tickets|directions (?:&|and) parking|presented by|seating chart|venue information|event information|buy official tickets|find event and ticket information|share this event|donate what you can|nonprofit venue|standing room only|all ages|at the door|online fees|plus fees|doors:?\s*\d|show:?\s*\d|tickets?:\s*\$|click here|buy tickets|tickets? (?:are|on sale|available)|on sale(?: now| friday| soon)?|find tickets|seat map|doors (?:open|at)|show (?:starts|at)|box office|authorized (?:ticket )?sources?|only authorized|age (?:limit|restriction)|must be \d+|21\+|18\+|all ages|facebook|instagram|bandcamp|youtube|spotify|follow (?:us|them)|join us|don'?t miss|get ready|mark your calendar|save the date|limited (?:seats|tickets)|selling fast|free (?:entry|admission)|no cover|cover charge|food truck|drink special|happy hour|new release|beer release|collab(?:oration)? with|% abv|ipa\b|stout\b|lager\b|pilsner\b)\b/i;
const LOGISTICS_RE = /\b(?:doors|showtime|show time|starts at|begins at|tickets? \$|admission|\$\d|seating|standing room|reserved seats)\b/i;
const MUSIC_RE = /\b(bands?|singers?|songwriters?|songwriting|musicians?|vocalists?|guitarists?|bassists?|drummers?|fiddlers?|banjo|mandolin|pianists?|saxophonists?|trumpet|jazz\w*|bluegrass|americana|folk|rock|country|blues|soul|funk|indie|punk|metal|hip.?hop|rappers?|orchestras?|symphony|ensembles?|quartets?|trios?|duos?|choirs?|albums?|songs?|carols?|anthems?|hymns?|music\w*|melod\w+|harmon\w+|acoustic|electric|touring|recorded|released|formed|based in|hailing from|known for)\b/i;

function sentenceSplit(text) {
  // Protect initials/abbreviations ("a.k.a.", "J. R.") from sentence cuts.
  const guarded = text.replace(/\b(?:[A-Za-z]\.){2,}/g, (m) => m.replace(/\./g, "\u0001"))
    .replace(/\b([A-Z])\.(?=\s+[A-Z])/g, "$1\u0001");
  // Include a trailing fragment with no terminator (cut-off bios end
  // mid-sentence or with "…"); dropping it loses real text.
  return (guarded.match(/[^.!?]+(?:[.!?]+["')\]]?\s*|$)/g) || [guarded])
    .map((s) => s.replace(/\u0001/g, ".").trim()).filter(Boolean);
}

function capDescription(text, { truncated = false } = {}) {
  const hadEllipsis = /(?:…|\.\.\.)\s*$/.test(text.trim());
  truncated = truncated || hadEllipsis;
  const t = text.replace(/\s+/g, " ").trim().replace(/\s*(?:…|\.\.\.)$/, "");
  const sentences = sentenceSplit(t);
  let out = "";
  let used = 0;
  for (const s of sentences) {
    const next = out ? `${out} ${s}` : s;
    if (next.length > DESCRIPTION_MAX_CHARS) break;
    out = next;
    used++;
  }
  if (!out) {
    // First sentence alone exceeds the cap: cut on a word boundary.
    return t.slice(0, DESCRIPTION_MAX_CHARS).replace(/\s+\S*$/, "").trimEnd() + "…";
  }
  // Ellipsis whenever source text was left behind, so a cut bio never
  // reads as if it ended there; the full text is at the source link.
  if (truncated || used < sentences.length) out += " …";
  return out;
}

const FRAGMENT_START_RE = /^(while|when|after|before|originally|formerly|previously|since then|in addition|also|and|but|so|then|now|today|currently)\b/i;
const LOGISTICS_PREFIX_RE = /\b(?:mon|tue|wed|thu|fri|sat|sun)(?:day)?\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d|\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\bfree (?:show|entry|admission)\b|\ball ages\b|\bpet[- ]friendly\b|\bdoors\b|\btickets?\b|\bfood\b|\bdrinks?\b|\bon[- ]site\b|\bcover\b|\$\d/i;

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/**
 * Venue meta/JSON-LD descriptions often glue logistics onto the bio's
 * first sentence ("Friday | Dec 11 | 6-9pm Free Show | All Ages |
 * Drinks + Food On-site John Keck is originally from California…").
 * Discarding that whole sentence leaves a mid-bio fragment, so instead
 * slice from where the bio itself starts: the act's name (or a pronoun
 * subject) followed by a bio verb, when what precedes it is logistics.
 */
export function stripLeadingLogistics(text, act) {
  let t = String(text || "").trim();
  // "… Presented By: X Event Description The spirit of…" — bio follows
  // the marker.
  const marker = t.slice(0, 240).match(/\bEvent Description\s+/i);
  if (marker && marker.index > 0 && LOGISTICS_PREFIX_RE.test(t.slice(0, marker.index))) {
    t = t.slice(marker.index + marker[0].length).trim();
  }
  // Venue badges glued onto the bio ("ALL AGESSTANDING ROOM ONLY
  // YARN You might expect…", "SEATED SHOW LIMITED PREMIUM SEATS …").
  t = t.replace(/^(?:ALL AGES\s*)?(?:(?:STANDING(?:\/DANCING)? ROOM ONLY|SEATED SHOW|LIMITED PREMIUM SEATS|RESERVED SEATS|SRO|21\+|18\+|FREE SHOW)\s*)+/i, "").trim();
  t = t.replace(/^[\s|•·]*(?:show\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*)?/i, "").trim();
  const candidate = actCandidates(act)[0] || String(act || "");
  const words = candidate.split(/\s+/).filter(Boolean);
  const nameForms = [];
  for (let n = words.length; n >= 1; n--) {
    const form = words.slice(0, n).join(" ");
    if (form.length >= 3) nameForms.push(form);
  }
  const subjects = [...nameForms.filter((f) => f.includes(" ") || f.length >= 4),
    "The band", "They", "He", "She"];
  let best = null;
  for (const subject of subjects) {
    const re = new RegExp(`\\b${escapeRegExp(subject)}\\s+(?:is|are|was|were|has|have|brings|plays|performs|returns|formed)\\b`, "i");
    const m = t.slice(0, 400).match(re);
    if (m && m.index > 0 && (best === null || m.index < best)) best = m.index;
  }
  if (best !== null && best <= 220) {
    const prefix = t.slice(0, best);
    // Only slice when the prefix is one logistics run glued onto the
    // bio's first sentence — never across a sentence boundary, which
    // would mean the bio already started earlier ("…while he was…").
    const gluedLogistics = !/[.!?]\s+[A-Z]/.test(prefix) && !/[.!?]["')\]]?\s*$/.test(prefix) &&
      (LOGISTICS_PREFIX_RE.test(prefix) || BOILERPLATE_RE.test(prefix) || prefix.includes("|"));
    if (gluedLogistics) return t.slice(best).trim();
  }
  // Separator-delimited logistics segments before the bio proper.
  const segments = t.split(/\s*[|•·]\s*/);
  if (segments.length > 1) {
    let i = 0;
    while (i < segments.length - 1 &&
      (LOGISTICS_PREFIX_RE.test(segments[i]) || BOILERPLATE_RE.test(segments[i])) &&
      !MUSIC_RE.test(segments[i].replace(LOGISTICS_PREFIX_RE, ""))) i++;
    if (i > 0) return stripLeadingLogistics(segments.slice(i).join(" | "), act);
  }
  return t;
}

/**
 * Salvage the bio part of a sentence contaminated with boilerplate:
 * strip a logistics prefix, or cut a trailing promo clause. Returns
 * null when nothing clean and sentence-like remains.
 */
function salvageSentence(sentence, act) {
  let s = stripLeadingLogistics(sentence, act);
  if (!BOILERPLATE_RE.test(s) && !LOGISTICS_RE.test(s)) return s.length >= 40 ? s : null;
  const m = s.match(BOILERPLATE_RE) || s.match(LOGISTICS_RE);
  if (m && m.index >= 70) {
    const cut = s.slice(0, m.index).replace(/[\s,;|•·—–-]+$/, "").trim();
    if (cut.length >= 60 && !/^[a-z]/.test(cut) && MUSIC_RE.test(cut)) {
      return /[.!?]["')\]]?$/.test(cut) ? cut : cut + "…";
    }
  }
  return null;
}

/**
 * Clean + gate a candidate description. Returns the cleaned text or null
 * when it is junk (boilerplate, logistics, act-name repeat, beer release,
 * too short, or not about music/the act). Never invents text.
 */
export function cleanDescription(raw, act) {
  if (!raw) return null;
  let text = stripTags(String(raw)).replace(/\*\*/g, "");
  text = text.replace(/^["“]|["”]$/g, "").trim();
  text = text.replace(/^listen\s+/i, "");
  text = text.replace(/\s*(?:\.\.\.|…)?\s*read more\s*$/i, "…");
  const rawNorm = normalizeActName(text);
  text = stripLeadingLogistics(text, act);
  // MusicBrainz structured one-liners ("X is a music group from
  // Athens, active since 1999.") are short but sourced and specific.
  const structuredOneLiner = /^.+ is an? (?:music group|music act|musician)\b/.test(text);
  if (text.length < (structuredOneLiner ? 50 : 70)) return null;
  if (text.split(/\s+/).length < (structuredOneLiner ? 8 : 12)) return null;
  const normText = normalizeActName(text);
  const normAct = normalizeActName(actCandidates(act)[0] || act);
  if (normText === normAct) return null;
  // Act-name repeat with only logistics after it.
  if (normAct && normText.startsWith(normAct) && text.length < normAct.length + 90 && LOGISTICS_RE.test(text)) return null;
  if (/^concert:\s/i.test(text) || /\bat\s+.+\bon\s+(?:mon|tue|wed|thu|fri|sat|sun)/i.test(text.slice(0, 160))) {
    // Drop only leading concert/logistics sentences, keep the rest
    // contiguous so the bio still starts at its beginning.
    const sentences = sentenceSplit(text);
    let i = 0;
    while (i < sentences.length && (/^concert:/i.test(sentences[i]) || sentences[i].length < 70)) i++;
    if (i >= sentences.length) return null;
    text = sentences.slice(i).join(" ");
  }
  // Ticket/date-listing/navigation text ("Get Tickets Dec 12 |
  // Saturday 7:30 PM Get Tickets Dec 13 | … Directions & Parking")
  // is not a bio, however it is punctuated. Reject when the text is
  // mostly date/time/pipe logistics with no clean or salvageable
  // bio sentence in it.
  const dateTimeHits = (text.match(/\b(?:mon|tue|wed|thu|fri|sat|sun)(?:day)?\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}:\d{2}\s*(?:am|pm)\b/gi) || []).length;
  const pipeCount = (text.match(/\|/g) || []).length;
  if (text.length < 140 && pipeCount >= 2 && dateTimeHits >= 2) return null;
  if (dateTimeHits >= 3 || pipeCount >= 2) {
    const hasBioSentence = sentenceSplit(text).some((s) => {
      const salvaged = salvageSentence(s, act);
      return salvaged && salvaged.length >= 50 && MUSIC_RE.test(salvaged);
    });
    if (!hasBioSentence) return null;
  }
  let truncated = false;
  if (BOILERPLATE_RE.test(text) || LOGISTICS_RE.test(text)) {
    // Keep a contiguous run of bio sentences starting at the first
    // clean (or salvageable) one. Joining non-adjacent clean sentences
    // is how mid-bio fragments happen, so stop at the first sentence
    // that cannot be salvaged and mark the result truncated.
    const sentences = sentenceSplit(text);
    const kept = [];
    for (let i = 0; i < sentences.length; i++) {
      const s = sentences[i];
      const clean = !BOILERPLATE_RE.test(s) && !LOGISTICS_RE.test(s);
      if (!kept.length) {
        if (clean && s.length >= 40) kept.push(s);
        else {
          const salvaged = salvageSentence(s, act);
          if (salvaged) {
            kept.push(salvaged);
            if (salvaged.endsWith("…")) { truncated = true; break; }
          }
          // else: leading logistics/promo sentence — skip it; the bio
          // has not started yet.
        }
      } else if (clean) {
        kept.push(s);
      } else {
        const salvaged = salvageSentence(s, act);
        if (salvaged && !FRAGMENT_START_RE.test(salvaged)) kept.push(salvaged);
        truncated = true;
        break;
      }
    }
    if (!kept.length) return null;
    text = kept.join(" ");
    if (text.length < 50) return null;
  }
  // Relevance: must mention a significant act token or be clearly about music.
  const tokens = significantTokens(actCandidates(act)[0] || act);
  const keptNorm = normalizeActName(text);
  // Act mention may live in a stripped logistics prefix ("Presented
  // By: Charlotte Symphony Orchestra Event Description The spirit…").
  const mentionsAct = tokens.some((t) =>
    keptNorm.split(" ").includes(t) || rawNorm.split(" ").includes(t));
  if (!mentionsAct && !MUSIC_RE.test(text)) return null;
  if (!MUSIC_RE.test(text) && !/\b(is|are|was|were)\b/i.test(text)) return null;
  // Name-list junk (venue calendars / seat-map pages): many capitalized
  // words, almost no lowercase function words.
  const words = text.split(/\s+/);
  const capRatio = words.filter((w) => /^[A-Z]/.test(w)).length / Math.max(words.length, 1);
  if (words.length >= 25 && capRatio > 0.75 && !/\b(is|are|was|were|the|and|from|with)\b.*\b(is|are|was|were)\b/i.test(text)) return null;
  return capDescription(text, { truncated });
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

function descriptionStartScore(text, act) {
  // A bio that starts at its beginning ("John Keck is originally…")
  // beats a mid-bio fragment ("While living in California…").
  let score = 0;
  const head = normalizeActName(text.slice(0, 80));
  const tokens = significantTokens(actCandidates(act)[0] || act);
  if (tokens.some((t) => head.split(" ").includes(t))) score += 3;
  if (/^(the band|they|he|she)\s+(is|are|was|were|has|have)\b/i.test(text)) score += 1;
  if (FRAGMENT_START_RE.test(text)) score -= 4;
  if (/^[a-z]/.test(text)) score -= 4;
  if (/…$/.test(text)) score -= 1; // complete text beats cut text
  score += Math.min(text.length, DESCRIPTION_MAX_CHARS) / 200;
  return score;
}

/**
 * Best description for an act from a venue event page's HTML.
 * Candidates (JSON-LD, og:/meta, bio paragraphs incl. adjacent-paragraph
 * joins) are scored together rather than first-match-wins: meta text
 * often glues logistics onto the bio's first sentence, and the page's
 * own paragraph is then the fuller, correctly-starting source. Every
 * candidate passes the quality gate and must mention the act.
 */
export function extractDescriptionFromHtml(html, act) {
  if (!html) return null;
  const tokens = significantTokens(actCandidates(act)[0] || act).filter((t) => t.length >= 4);
  const mentionsAct = (text) => !tokens.length || tokens.some((t) => normalizeActName(text).split(" ").includes(t));
  const candidates = [];
  const consider = (raw, priority) => {
    const cleaned = raw && cleanDescription(raw, act);
    if (cleaned && mentionsAct(cleaned)) {
      candidates.push({ text: cleaned, score: priority + descriptionStartScore(cleaned, act) });
    }
  };
  for (const raw of jsonLdDescriptions(html, act)) consider(raw, 3);
  consider(metaContent(html, "og:description", "property"), 2);
  consider(metaContent(html, "description", "name"), 2);
  const paras = (html.match(/<p[^>]*>([\s\S]{60,3000}?)<\/p>/gi) || []).map((p) => stripTags(p));
  for (let i = 0; i < paras.length; i++) {
    if (paragraphScore(paras[i], act) <= 3) continue; // require a real bio signal
    consider(paras[i], 1);
    // Bio split across paragraphs: join the next one/two when they
    // continue it (mention the act/pronoun/music, no boilerplate).
    let joined = paras[i];
    for (let j = i + 1; j < Math.min(i + 3, paras.length); j++) {
      const next = paras[j];
      if (next.length < 40 || BOILERPLATE_RE.test(next) || LOGISTICS_RE.test(next)) break;
      if (!mentionsAct(next) && !/^(they|he|she|the band|their|his|her)\b/i.test(next) && !MUSIC_RE.test(next)) break;
      joined = `${joined} ${next}`;
      consider(joined, 1);
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.text || null;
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
    // Bare single-word titles are ambiguous ("Caskets"), unless the
    // candidate's diacritics make the exact title distinctive ("Bôa").
    if (singleToken && !paren && !(title === candidate && /[^\x00-\x7F]/.test(candidate))) continue;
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
    // Diacritics are identity for single-word acts: Bôa (British band)
    // is not BoA (Korean singer), though both normalize to "boa".
    const rawExact = (name) => name.toLowerCase() === candidate.toLowerCase() ||
      normalizeActName(name) === normCandidate &&
      !/[^\x00-\x7F]/.test(candidate) && !/[^\x00-\x7F]/.test(name);
    if (rawExact(a.name)) return true;
    return (a.aliases || []).some((al) => rawExact(al.name));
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
  const country = detail.country || chosen.country || null;
  if (showGenre && tags.length &&
      !tags.some((t) => showGenre.toLowerCase().includes(t) || t.includes(showGenre.toLowerCase()))) {
    return { result: null, ambiguous: true, matches: [`${chosen.name} (tags ${tags.join(", ")} vs venue genre ${showGenre})`] };
  }
  if (singleToken && country && country !== "US" && !showGenre) {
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

/**
 * Should a freshly extracted description replace the stored one?
 * Yes when it starts earlier (stored text is contained in it), when
 * the stored text is a fragment and the new one is not, or when it is
 * substantially fuller. Never replace with a shorter/different text
 * just because extraction ran again.
 */
export function shouldReplaceDescription(newDesc, oldDesc, act) {
  if (!newDesc) return false;
  if (!oldDesc) return true;
  if (newDesc === oldDesc) return false;
  // Stored junk (ticket/logistics text that fails the gate) always
  // yields to a clean extraction.
  if (!cleanDescription(oldDesc, act)) return true;
  const normNew = normalizeActName(newDesc.replace(/\s*…$/, ""));
  const normOld = normalizeActName(oldDesc.replace(/\s*…$/, ""));
  if (normOld && normNew.includes(normOld)) return true;
  // New text is the stored text with a leading logistics/badge prefix
  // removed (bio now starts at its beginning).
  if (normNew && normOld.includes(normNew) && newDesc.length >= oldDesc.length * 0.75 &&
      (LOGISTICS_PREFIX_RE.test(oldDesc.slice(0, 120)) || BOILERPLATE_RE.test(oldDesc.slice(0, 120)) ||
       /all ages|standing room only|seated show|get tickets/i.test(oldDesc.slice(0, 120))) &&
      !BOILERPLATE_RE.test(newDesc.slice(0, 60))) return true;
  // Old text starts with a badge/logistics prefix, new text starts
  // at the bio, and they substantially overlap.
  const oldBadge = /^(?:all ages|standing|seated|get tickets|\w+day\s+\d|\d{1,2}:\d{2})/i.test(oldDesc) ||
    BOILERPLATE_RE.test(oldDesc.slice(0, 60));
  if (oldBadge && !BOILERPLATE_RE.test(newDesc.slice(0, 60)) &&
      (normOld.includes(normNew.slice(0, 60)) || normNew.includes(normOld.slice(40, 100)))) return true;
  const oldFragment = FRAGMENT_START_RE.test(oldDesc) || /^[a-z]/.test(oldDesc);
  const newFragment = FRAGMENT_START_RE.test(newDesc) || /^[a-z]/.test(newDesc);
  if (oldFragment && !newFragment && newDesc.length >= oldDesc.length * 0.8) return true;
  if (newDesc.length > oldDesc.length * 1.25 &&
      descriptionStartScore(newDesc, act) >= descriptionStartScore(oldDesc, act)) return true;
  return false;
}

/** Record a venue-sourced description in the cache + propagate to same-act shows. */
export function recordVenueDescription(shows, cache, act, description, sourceUrl) {
  const key = normalizeActName(act);
  const existing = cache.entries[key];
  const oldDescription = existing?.status === "found" ? existing.description : null;
  // Venue source beats backfill. An existing venue description is only
  // replaced by a demonstrably better extraction (earlier start /
  // fuller text); either way the entry is stamped with the current
  // extractor version so stale fragments are re-checked once.
  const replace = !existing || existing.source !== "venue" ||
    shouldReplaceDescription(description, oldDescription, act);
  if (replace) {
    cache.entries[key] = {
      act, status: "found", description, sourceUrl, source: "venue",
      extractorVersion: DESCRIPTION_EXTRACTOR_VERSION,
      checkedAt: new Date().toISOString(),
    };
  } else if (existing) {
    existing.extractorVersion = DESCRIPTION_EXTRACTOR_VERSION;
    existing.checkedAt = new Date().toISOString();
  }
  const effective = replace ? description : oldDescription;
  const effectiveUrl = replace ? sourceUrl : (existing?.sourceUrl || sourceUrl);
  let filled = 0;
  for (const show of shows) {
    if (normalizeActName(show.act) !== key) continue;
    if (!show.description || (replace && show.description === oldDescription)) {
      if (show.description !== effective) filled++;
      show.description = effective;
      show.descriptionSourceUrl = effectiveUrl;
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
        sourceUrl: found.sourceUrl, source: found.source,
        extractorVersion: DESCRIPTION_EXTRACTOR_VERSION,
        checkedAt: new Date().toISOString(),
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
