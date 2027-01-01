import { answerSchemas, policy, sha } from "./contracts";
import type { Policy } from "./contracts";
import { GitHub } from "./github";
import type { BlobEntry, PullRequest } from "./github";
import { checkedPath, env, InputError, loadJson, parse, require } from "./runtime";
import { passesGate } from "./validate";
import { trustedRequest } from "./prepare";
import { completed, current } from "./receipt";
import { reviewCi } from "./review-ci";

export function reviewTarget(api: GitHub, number: number, base: string, head: string) {
  require(Number.isSafeInteger(number) && number > 0, "Invalid PR");
  const branch = env("DEFAULT_BRANCH");
  require(api.head(branch) === base, "Stale base");
  const { request } = trustedRequest(api, "review", branch, base);
  return { ...request, number, base, head, base_ref: branch };
}

export function approved(api: GitHub, request: ReturnType<typeof reviewTarget>) {
  current(api, request);
  const result = completed(api, request);
  if (!result) return false;
  require(result.passes, "Completed review blocks this revision");
  if (request.config.review_required_workflows?.length) {
    const checks = Object.values(reviewCi(api, request));
    require(!checks.includes("failed"), "Required CI failed");
    if (!checks.every(state => state === "success")) return false;
  }
  current(api, request);
  return true;
}

interface Target {
  number: number;
  base: string;
  head: string;
  bot: number;
  workflow: string;
  blob: string;
  gate: NonNullable<Policy["review_gate"]>;
}

interface Status {
  context: string;
  state: string;
  target_url: string | null;
  creator: { id: number } | null;
}

interface Run { path: string; event: string; status: string; conclusion: string | null }
interface Report { user: { id: number }; body: string }

export function verifyReport(target: Target, run: string, reports: Report[]): boolean {
  const prefix = `<!-- staticfish:review:${target.base}:${target.head} -->\n`
    + `<!-- staticfish:run:${run}:${target.number}:${target.blob} -->\n`;
  const report = reports.findLast(({ user, body }) => user.id === target.bot && body.startsWith(prefix));
  if (!report) return false;
  const parts = report.body.split("\n## Machine Readable Verdict\n\n```json\n");
  const block = parts[1];
  require(parts.length === 2 && block && block.endsWith("\n```"), "Missing or ambiguous final review verdict");
  const verdict = loadJson(block.slice(0, -4)) as Record<string, unknown>;
  const review = parse(answerSchemas.review, {
    body: "", reviewed_sha: verdict.reviewed_sha, recommendation: verdict.recommendation,
    confidence: verdict.overall_confidence_score, critical: verdict.critical_issues,
    high: verdict.high_priority_issues, medium: verdict.medium_priority_issues,
  }, "Invalid or incomplete verdict");
  require(!verdict.incomplete && review.reviewed_sha === target.head && passesGate(target.gate, review),
    "Review does not meet the configured gate");
  return true;
}

function latest(api: GitHub, head: string) {
  // Select before checking the creator: never fall back to a superseded approval.
  return api.list<Status>(`/commits/${head}/statuses?per_page=100`).find(s => s.context === "ai-merge-gate");
}

export function verified(api: GitHub, target: Target): boolean {
  const status = latest(api, target.head);
  if (!status || status.state === "pending") return false;
  const prefix = `https://github.com/${api.repo}/actions/runs/`;
  const id = status.target_url?.slice(prefix.length);
  require(status.creator?.id === target.bot && status.target_url?.startsWith(prefix) && id && /^[1-9]\d*$/.test(id),
    "Untrusted merge gate status");
  const run = api.get<Run>(`/actions/runs/${id}`);
  require(run.path === target.workflow && ["pull_request_target", "workflow_dispatch"].includes(run.event),
    "Unexpected review workflow");
  if (run.status !== "completed") return false;
  if (!verifyReport(target, id, api.list<Report>(`/issues/${target.number}/comments?per_page=100`))) return false;
  require(status.state === "success" && run.conclusion === "success", "StaticFish review failed");
  const pr = api.get<PullRequest>(`/pulls/${target.number}`);
  require(pr.state === "open" && !pr.draft && !pr.locked && pr.base.sha === target.base && pr.head.sha === target.head
    && pr.head.repo?.full_name === api.repo && pr.base.repo?.full_name === api.repo, "PR changed; rerun validation");
  const current = latest(api, target.head);
  return current?.state === "success" && current.creator?.id === target.bot && current.target_url === status.target_url;
}

async function main() {
  const api = new GitHub(env("GITHUB_REPOSITORY"));
  const base = parse(sha, env("BASE_SHA"), "Invalid base");
  const head = parse(sha, env("HEAD_SHA"), "Invalid head");
  const number = Number(env("PR_NUMBER"));
  const bot = Number(env("BOT_ID"));
  require([number, bot].every(n => Number.isSafeInteger(n) && n > 0), "Invalid PR or bot ID");
  if (process.env.REUSE_REVIEW === "true") {
    const request = reviewTarget(api, number, base, head);
    const deadline = Date.now() + 60 * 60_000;
    do {
      if (approved(api, request)) return;
      await Bun.sleep(30_000);
    } while (Date.now() < deadline);
    throw new InputError("Missing completed review or required CI for this head and base");
  }
  const workflow = checkedPath(env("REVIEW_WORKFLOW"));
  const entry = api.get<BlobEntry>(`/contents/${checkedPath(env("CONFIG_PATH"))}?ref=${base}`);
  const config = parse(policy, loadJson(api.text(entry)), "Invalid base policy");
  require(config.review_gate != null && config.review_verdict_json, "Enable review_gate and review_verdict_json");
  const target = { number, base, head, bot, workflow, blob: entry.sha, gate: config.review_gate };
  const deadline = Date.now() + 60 * 60_000;
  do {
    if (verified(api, target)) return;
    await new Promise(resolve => setTimeout(resolve, 30_000));
  } while (Date.now() < deadline);
  throw new InputError("Missing completed review for this PR, base and head; request a fresh review");
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof InputError ? error.message : "Could not verify review");
    process.exitCode = 1;
  });
}
