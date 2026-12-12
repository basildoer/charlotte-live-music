/**
 * Netlify Function: on-demand refresh of the Charlotte Live Music listings.
 *
 * This is the manual-trigger endpoint (call /.netlify/functions/refresh),
 * used by the site's Refresh button. It refreshes ONE chunk — rotating by
 * UTC hour — so the run fits Netlify free's ~30-second function limit.
 * There is no scheduled refresh on Netlify any more: the daily refresh
 * runs as a GitHub Actions workflow (see .github/workflows/refresh.yml),
 * which has no function time limit and covers every venue in one run.
 *
 * To wire the site's Refresh button to it, set the site's refreshEndpoint
 * to "/.netlify/functions/refresh" (the default config points at
 * "/api/refresh", the Vercel path).
 *
 * Env required for the commit step: GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH.
 * Without them the refresh still runs and its report is returned, but the
 * deployed site keeps its previous listings.
 *
 * Netlify's function filesystem is read-only except /tmp, and the refresh
 * script writes its outputs atomically (file.tmp + rename) into the data
 * dir — pointing it at the deployed data dir fails with EROFS. So the
 * current data files are staged in a fresh temp dir, refreshed there, and
 * read back from there for the commit step.
 *
 * netlify.toml must list the data and refresh files under
 * [functions] included_files so the function can read them at runtime.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runRefresh, rotatingChunk } from "../../refresh/refresh.mjs";
import { commitFiles, githubConfigFromEnv } from "../../refresh/github.mjs";

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const CHUNKS = 6; // ~57 venues across Charlotte+Asheville
const DATA_FILES = ["shows.json", "venues.json", "meta.json", "refresh-report.json", "descriptions.json"];

// Stage the current data files in a fresh temp dir (the only writable
// spot in a function) so runRefresh can write its outputs there.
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

export const handler = async () => {
  const workDir = stageWorkDir();
  try {
    const chunk = rotatingChunk(CHUNKS);
    const report = await runRefresh({ dataDir: workDir, limit: 8, chunk, chunks: CHUNKS });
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
    return {
      statusCode: 200,
      body: JSON.stringify({
        ok: true,
        chunk,
        chunks: CHUNKS,
        committed: committed || [],
        commitConfigured: Boolean(gh),
        commitError,
        report,
      }),
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: String(err.message || err) }) };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { /* best-effort cleanup */ }
  }
};
