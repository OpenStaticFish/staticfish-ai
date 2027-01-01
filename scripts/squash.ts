import { sha } from "./contracts";
import { GitHub } from "./github";
import { current } from "./receipt";
import { env, InputError, parse, require } from "./runtime";
import { approved, reviewTarget } from "./verify";

interface Trigger {
  id: number; run_attempt: number; event: string; status: string; conclusion: string; head_sha: string;
  pull_requests: { number: number; head: { sha: string }; base: { sha: string } }[];
}

export function trigger(api: GitHub, id: number, attempt: number) {
  require(Number.isSafeInteger(id) && id > 0, "Invalid CI run");
  const run = api.get<Trigger>(`/actions/runs/${id}`);
  const pr = run.pull_requests[0];
  require(run.id === id && run.run_attempt === attempt && run.event === "pull_request"
    && run.status === "completed" && run.conclusion === "success" && run.pull_requests.length === 1
    && pr && pr.head.sha === run.head_sha, "Expected one successful, current PR CI run");
  return { number: pr.number, base: parse(sha, pr.base.sha, "Invalid base"),
    head: parse(sha, pr.head.sha, "Invalid head") };
}

export function squash(api: GitHub, target: ReturnType<typeof reviewTarget>, id: number, attempt: number) {
  const ci = trigger(api, id, attempt);
  require(ci.number === target.number && ci.head === target.head && ci.base === target.base, "CI target changed");
  require(approved(api, target), "Missing completed review or CI");
  const branch = api.get<{ protected: boolean }>(`/branches/${encodeURIComponent(target.default)}`);
  require(branch.protected, "Automatic squash requires a protected branch");
  const pr = current(api, target);
  if (pr.mergeable !== true || pr.mergeable_state !== "clean") return false;
  // GitHub enforces current rules and atomically compares the head. Strict
  // up-to-date protection is required because the API has no base SHA guard.
  try {
    return api.squash(target.number, target.head);
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    // GitHub may regenerate the candidate between GET and PUT. Every retry
    // starts with the original CI attempt and repeats all safety checks.
    const latest = api.get<{ merged: boolean; head: { sha: string } }>(`/pulls/${target.number}`);
    return latest.merged && latest.head.sha === target.head;
  }
}

async function main() {
  require(env("GITHUB_EVENT_NAME") === "workflow_run" && env("GITHUB_REF") === `refs/heads/${env("DEFAULT_BRANCH")}`,
    "Expected trusted default-branch workflow_run");
  const api = new GitHub(env("GITHUB_REPOSITORY"));
  const id = Number(env("CI_RUN"));
  const attempt = Number(env("CI_ATTEMPT"));
  const { number, base, head } = trigger(api, id, attempt);
  const target = reviewTarget(api, number, base, head);
  for (const delay of [0, 10, 30, 60]) {
    if (delay) await Bun.sleep(delay * 1000);
    if (squash(api, target, id, attempt)) return;
  }
  throw new InputError("PR still blocked or recalculating; rerun after required checks and reviews pass");
}

if (import.meta.main) main().catch(error => {
  console.error(error instanceof InputError ? error.message : "Could not squash PR");
  process.exitCode = 1;
});
