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
 * netlify.toml must list the data and refresh files under
 * [functions] included_files so the function can read them at runtime.
 */
import fs from "node:fs";
import path from "node:path";
import { runRefresh, rotatingChunk } from "../../refresh/refresh.mjs";
import { commitFiles, githubConfigFromEnv } from "../../refresh/github.mjs";

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const CHUNKS = 4;

export const handler = async () => {
  try {
    const chunk = rotatingChunk(CHUNKS);
    const report = await runRefresh({ dataDir: DATA_DIR, limit: 8, chunk, chunks: CHUNKS });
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
  }
};
