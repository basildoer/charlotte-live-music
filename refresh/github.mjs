/**
 * Shared helper: commit refreshed data files back to the site's GitHub repo.
 *
 * The hosted site is fully static, so the scheduled refresh persists its
 * results by committing the updated data files to the repo; the host then
 * redeploys automatically on push. Without a token configured, the refresh
 * still runs and reports, but the deployed site keeps its old listings.
 *
 * Env required: GITHUB_TOKEN (repo contents:write), GITHUB_REPO
 * ("owner/repo"), GITHUB_BRANCH (default "main").
 */

export async function commitFiles({ token, repo, branch = "main", files, message }) {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error('GITHUB_REPO must be "owner/repo"');
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
  const committed = [];
  for (const file of files) {
    const url = `https://api.github.com/repos/${owner}/${name}/contents/${file.path}`;
    // Get the current blob SHA so the update replaces it.
    let sha = null;
    const getRes = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, { headers });
    if (getRes.ok) {
      const cur = await getRes.json();
      sha = cur.sha;
    } else if (getRes.status !== 404) {
      throw new Error(`GitHub GET ${file.path} failed: HTTP ${getRes.status}`);
    }
    const putRes = await fetch(url, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        message: message || `Refresh listings (${file.path})`,
        content: Buffer.from(file.content, "utf8").toString("base64"),
        branch,
        ...(sha ? { sha } : {}),
      }),
    });
    if (!putRes.ok) {
      const body = await putRes.text();
      throw new Error(`GitHub PUT ${file.path} failed: HTTP ${putRes.status} ${body.slice(0, 200)}`);
    }
    const done = await putRes.json();
    committed.push({ path: file.path, sha: done.content?.sha || null });
  }
  return committed;
}

export function githubConfigFromEnv(env) {
  const token = env.GITHUB_TOKEN || "";
  const repo = env.GITHUB_REPO || "";
  const branch = env.GITHUB_BRANCH || "main";
  return token && repo ? { token, repo, branch } : null;
}
