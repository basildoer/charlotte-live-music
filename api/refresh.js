/**
 * Vercel serverless function: on-demand refresh of the Charlotte Live
 * Music listings, for the site's Refresh button (GET /api/refresh).
 *
 * There is no scheduled refresh on Vercel any more: the daily refresh runs
 * as a GitHub Actions workflow (see .github/workflows/refresh.yml), which
 * has no function time limit and covers every venue in one run. This
 * endpoint only tops up listings when a visitor asks for them, so each
 * invocation refreshes ONE chunk (8-9 venues) to fit Vercel's Hobby
 * 60-second function limit.
 *
 * Chunk selection: ?chunk=1..4, the REFRESH_CHUNK env var, or — for
 * on-demand triggers with neither — a chunk rotating by UTC hour, so
 * repeated taps spread the work instead of re-checking the same venues.
 * ?limit= overrides the description-enrichment fetch cap (default 25).
 *
 * Runs the refresh script against the deployed data files, then commits
 * the updated files to the GitHub repo so the site redeploys with fresh
 * listings.
 *
 * Env required for the commit step: GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH.
 * Without them the refresh still runs and its report is returned, but the
 * deployed site keeps its previous listings (the function filesystem is
 * ephemeral, so nothing persists without the commit).
 */
import fs from "node:fs";
import path from "node:path";
import { runRefresh, rotatingChunk } from "../refresh/refresh.mjs";
import { commitFiles, githubConfigFromEnv } from "../refresh/github.mjs";

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const CHUNKS = 4;

function pickChunk(req) {
  let raw = req.query?.chunk;
  if (raw == null && typeof req.url === "string" && req.url.includes("?")) {
    raw = new URL(req.url, "http://localhost").searchParams.get("chunk");
  }
  const n = parseInt(raw, 10);
  if (Number.isInteger(n) && n >= 1 && n <= CHUNKS) return n;
  const env = parseInt(process.env.REFRESH_CHUNK || "", 10);
  if (Number.isInteger(env) && env >= 1 && env <= CHUNKS) return env;
  return rotatingChunk(CHUNKS);
}

export default async function handler(req, res) {
  try {
    const chunk = pickChunk(req);
    const limit = parseInt(req.query?.limit ?? "", 10) || 25;
    const report = await runRefresh({ dataDir: DATA_DIR, limit, chunk, chunks: CHUNKS });
    let committed = null;
    let commitError = null;
    const gh = githubConfigFromEnv(process.env);
    if (gh) {
      try {
        const files = ["shows.json", "venues.json", "meta.json", "refresh-report.json"].map((name) => ({
          path: `data/${name}`,
          content: fs.readFileSync(path.join(DATA_DIR, name), "utf8"),
        }));
        committed = await commitFiles({ ...gh, files });
      } catch (err) {
        commitError = String(err.message || err);
      }
    }
    res.status(200).json({
      ok: true,
      chunk,
      chunks: CHUNKS,
      committed: committed || [],
      commitConfigured: Boolean(gh),
      commitError,
      report,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err.message || err) });
  }
}
