import { answerSchemas, type Request } from "./contracts";
import type { GitHub, PullRequest } from "./github";
import { checkedPath, digest, env, loadJson, parse, require } from "./runtime";
import { passesGate } from "./validate";

// Two base64url hashes fit within GitHub's 140-character status description.
function hash(text: string) {
  return Buffer.from(digest(text), "hex").toString("base64url");
}

export function identity(r: Request) {
  require(r.task === "review" && r.number && r.head && r.base === r.revision && r.base_ref === r.default
    && r.config_blob && r.config.review_verdict_json && r.config.review_gate != null,
  "Reuse requires a gated JSON review of the current default branch");
  return hash(JSON.stringify([r.repo, r.number, r.base_ref, r.base, r.head, r.config_blob,
    r.overlay_blob, r.prompt_override_blob, r.shared_sha, r.profile, r.custom_model]));
}

export function receipt(r: Request, body: string, attempt: string) {
  return `v1:${identity(r)}:${attempt}:${hash(body)}`;
}

interface Status {
  context: string; description: string | null; state: string; creator: { id: number } | null; target_url: string;
}
interface Run {
  path: string; event: string; status: string; conclusion: string; run_attempt: number; head_sha: string;
  referenced_workflows?: { path: string; sha: string }[];
}
interface Report { body: string; user: { id: number } }

export function current(api: GitHub, r: Request) {
  const pr = api.get<PullRequest & { mergeable_state?: string; mergeable?: boolean }>(`/pulls/${r.number}`);
  require(pr.state === "open" && !pr.draft && !pr.locked && pr.head.repo?.full_name === api.repo
    && pr.base.repo?.full_name === api.repo && pr.head.sha === r.head && pr.base.sha === r.base
    && pr.base.ref === r.default && api.head(r.default) === r.base, "PR or default branch changed");
  return pr;
}

export function completed(api: GitHub, r: Request, preparing = false) {
  const bot = Number(env("BOT_ID"));
  const workflow = checkedPath(env("REVIEW_WORKFLOW"));
  const shared = env("SHARED_REPOSITORY");
  require(Number.isSafeInteger(bot) && bot > 0, "Invalid bot ID");
  const prefix = `v1:${identity(r)}:`;
  const latest = () => api.list<Status>(`/commits/${r.head}/statuses?per_page=100`)
    .find(s => s.context === "ai-review" && s.description?.startsWith(prefix));
  const status = latest();
  if (!status) return;
  const url = `https://github.com/${api.repo}/actions/runs/`;
  const id = status.target_url?.slice(url.length);
  require(status.creator?.id === bot && status.state === "success" && status.target_url?.startsWith(url)
    && /^[1-9]\d*$/.test(id), "Untrusted review receipt");
  const attempt = status.description!.split(":")[2]!;
  require(/^[1-9]\d*$/.test(attempt), "Invalid review attempt");
  const run = api.get<Run>(`/actions/runs/${id}/attempts/${attempt}`);
  require(run.path === workflow && run.run_attempt === Number(attempt)
    && (run.event === "pull_request_target" && [r.base, r.head].includes(run.head_sha)
      || run.event === "workflow_dispatch" && run.head_sha === r.base)
    && run.referenced_workflows?.some(w => w.sha === r.shared_sha
      && w.path.startsWith(`${shared}/.github/workflows/run.yml@`)), "Unexpected review workflow");
  if (run.status !== "completed") {
    require(!preparing, "Review publication is still finishing; refusing duplicate inference");
    return;
  }
  // A cancellation after the status write cannot authorize a merge. A new
  // trusted review event may repair it without changing the old report.
  if (preparing && run.conclusion !== "success") return;
  require(run.conclusion === "success", "Review attempt did not complete successfully");
  const marker = `<!-- staticfish:review:${r.base}:${r.head} -->\n<!-- staticfish:run:${id}:${r.number}:${r.config_blob} -->\n`;
  const report = api.list<Report>(`/issues/${r.number}/comments?per_page=100`)
    .find(c => c.user.id === bot && c.body.startsWith(marker) && receipt(r, c.body, attempt) === status.description);
  require(report, "Missing or edited review report");
  const parts = report.body.split("\n## Machine Readable Verdict\n\n```json\n");
  const block = parts[1];
  require(parts.length === 2 && block && block.endsWith("\n```"), "Ambiguous verdict");
  const v = loadJson(block.slice(0, -4)) as Record<string, unknown>;
  const review = parse(answerSchemas.review, { body: "", reviewed_sha: v.reviewed_sha,
    recommendation: v.recommendation, confidence: v.overall_confidence_score, critical: v.critical_issues,
    high: v.high_priority_issues, medium: v.medium_priority_issues }, "Invalid verdict");
  require(!("incomplete" in v) && review.reviewed_sha === r.head, "Incomplete or stale review");
  current(api, r);
  const after = latest();
  require(after?.description === status.description && after?.creator?.id === bot && after.state === "success"
    && after.target_url === status.target_url, "Review changed during verification");
  return { passes: passesGate(r.config.review_gate, review), url: status.target_url };
}
