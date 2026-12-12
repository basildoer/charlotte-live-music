/**
 * Vercel serverless function: on-demand refresh of the Charlotte Live
 * Music listings, for the site's Refresh button (GET /api/refresh).
 *
 * There is no scheduled refresh on Vercel any more: the daily refresh runs
 * as a GitHub Actions workflow (see .github/workflows/refresh.yml), which
 * has no function time limit and covers every venue in one run. This
 * endpoint only tops up listings when a visitor asks for them, so each
 * invocation refreshes ONE chunk (9–10 venues) to fit Vercel's Hobby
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
 * Vercel's filesystem is read-only except /tmp, and the refresh script
 * writes its outputs atomically (file.tmp + rename) into the data dir —
 * pointing it at the deployed data dir fails with EROFS. So the current
 * data files are staged in a fresh temp dir, refreshed there, and read
 * back from there for the commit step.
 *
 * Env required for the commit step: GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH.
 * Without them the refresh still runs and its report is returned, but the
 * deployed site keeps its previous listings (the function filesystem is
 * ephemeral, so nothing persists without the commit).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runRefresh, rotatingChunk } from "../refresh/refresh.mjs";
import { commitFiles, githubConfigFromEnv } from "../refresh/github.mjs";

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const CHUNKS = 6; // ~57 venues across Charlotte+Asheville
const DATA_FILES = ["shows.json", "venues.json", "meta.json", "refresh-report.json", "descriptions.json"];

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

// Stage the current data files in a fresh temp dir (the only writable
// spot on Vercel) so runRefresh can write its outputs there.
function stageWorkDir() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "clm-refresh-"));
  for (const name of DATA_FILES) {
    const src = path.join(DATA_DIR, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(workDir, name));
  }
  return workDir;
}

function readWorkFiles(workDir) {
  return DATA_FILES
    .filter((name) => fs.existsSync(path.join(workDir, name)))
    .map((name) => ({
      path: `data/${name}`,
      content: fs.readFileSync(path.join(workDir, name), "utf8"),
    }));
}

export default async function handler(req, res) {
  const workDir = stageWorkDir();
  try {
    const chunk = pickChunk(req);
    const limit = parseInt(req.query?.limit ?? "", 10) || 25;
    const report = await runRefresh({ dataDir: workDir, limit, chunk, chunks: CHUNKS });
    let committed = null;
    let commitError = null;
    const gh = githubConfigFromEnv(process.env);
    if (gh) {
      try {
        committed = await commitFiles({ ...gh, files: readWorkFiles(workDir) });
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
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { /* best-effort cleanup */ }
  }
}
