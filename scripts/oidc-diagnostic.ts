// Diagnostic only. Read directly from the runner's OIDC endpoint; never accept
// a supplied JWT or use decoded claims to authorize any operation.
type Settings = Record<string, string | undefined>;
type RequestToken = (url: URL, init: RequestInit) => Promise<Response>;

function expected(e: Settings) {
  const [owner, repo, extra] = (e.GITHUB_REPOSITORY ?? "").split("/");
  const ref = `refs/heads/${e.DEFAULT_BRANCH}`;
  const environment = e.EXPECTED_ENVIRONMENT;
  const event = e.GITHUB_EVENT_NAME;
  const ownerId = e.EXPECTED_OWNER_ID;
  const repoId = e.EXPECTED_REPOSITORY_ID;
  const path = e.REVIEW_WORKFLOW;
  const audience = e.EXPECTED_AUDIENCE;
  if (e.TASK !== "review" || !owner || !repo || extra !== undefined
    || !e.DEFAULT_BRANCH || e.GITHUB_REF !== ref
    || (event !== "workflow_dispatch" && event !== "pull_request_target")
    || !path || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(path)
    || !environment || !audience?.trim()
    || !ownerId || !/^[1-9]\d*$/.test(ownerId) || !repoId || !/^[1-9]\d*$/.test(repoId)) return;
  const sub = `repo:${owner}@${ownerId}/${repo}@${repoId}:environment:${environment.replaceAll(":", "%3A")}`;
  if (e.EXPECTED_SUB && e.EXPECTED_SUB !== sub) return;
  return {
    iss: "https://token.actions.githubusercontent.com",
    aud: audience, sub, repository_id: repoId, repository_owner_id: ownerId,
    event_name: event, ref, workflow_ref: `${owner}/${repo}/${path}@${ref}`,
    job_workflow_ref: "OpenStaticFish/staticfish-ai/.github/workflows/run.yml@refs/heads/main",
    environment,
  };
}

export async function diagnose(e: Settings, request: RequestToken, log: (line: string) => void) {
  const fields = expected(e);
  if (!fields) {
    log("configuration: FAIL");
    return false;
  }
  try {
    const url = new URL(e.ACTIONS_ID_TOKEN_REQUEST_URL ?? "");
    const bearer = e.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    if (!bearer || url.protocol !== "https:" || !url.hostname.endsWith(".actions.githubusercontent.com")
      || url.username || url.password || url.port) throw Error();
    url.searchParams.set("audience", fields.aud);
    const response = await request(url, {
      headers: { Authorization: `Bearer ${bearer}` }, redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw Error();
    const { value } = await response.json() as { value: string };
    const parts = value.split(".");
    if (parts.length !== 3 || !parts.every(part => /^[a-zA-Z0-9_-]+$/.test(part))) throw Error();
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    let ok = true;
    for (const [name, wanted] of Object.entries(fields)) {
      const match = claims[name] === wanted;
      log(`${name}: ${match ? "PASS" : "FAIL"}`);
      ok &&= match;
    }
    return ok;
  } catch {
    // Network errors and malformed response exceptions may include token data.
    log("oidc_request: FAIL");
    return false;
  }
}

if (import.meta.main && !await diagnose(process.env, fetch, console.log)) process.exitCode = 1;
