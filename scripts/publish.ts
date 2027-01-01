import type { Plan, Request } from "./contracts";
import { GitHub, gh, issueText, writePermissions } from "./github";
import type { Comment, Issue, PullRequest } from "./github";
import { reviewCi } from "./review-ci";
import { completed, receipt } from "./receipt";
import { digest, env, loadJson, output, readRequest, readState, require, saveState } from "./runtime";
import { triageLabels, validate } from "./validate";

const commitMutation = `
mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}
`;

function checkCurrent(api: GitHub, request: Request, plan: Plan): Issue | undefined {
  require(api.repo === request.repo && request.run_id === env("GITHUB_RUN_ID"),
    "Run context does not match publication target");
  if (request.head) {
    require(request.number && request.base, "Missing review target");
    const pr = api.get<PullRequest>(`/pulls/${request.number}`);
    require(pr.state === "open" && !pr.locked && !pr.draft && pr.head.repo?.full_name === api.repo
      && pr.base.repo?.full_name === api.repo
      && pr.base.ref === (request.base_ref ?? request.default)
      && pr.base.sha === request.base && pr.head.sha === request.head,
    "PR revision changed; run again on the current revision");
  }
  if (plan.kind === "patch" || plan.kind === "audit") {
    require(api.head(request.default) === request.revision, "Default branch advanced; run again with current source");
  }
  if (request.comment_id) {
    require(request.actor && writePermissions.has(api.permission(request.actor)),
      "Requester no longer has write access");
    const comment = api.get<Comment>(`/issues/comments/${request.comment_id}`);
    require(comment.user.login === request.actor && digest(comment.body) === request.comment_digest,
      "Request changed after inference");
  }
  if (plan.kind !== "triage" && (plan.kind !== "comment" || request.head)) return;
  require(request.number, "Missing issue number");
  const issue = api.get<Issue>(`/issues/${request.number}`);
  require(issue.state === "open" && !issue.locked && !issue.pull_request, "Issue is no longer open for triage or replies");
  require(!request.issue_digest || request.issue_digest === digest(issueText(issue)),
    "Issue text changed; run again with the current issue");
  return issue;
}

export function publicationPlan(): void {
  const request = readRequest();
  const result = readState("result.json");
  const plan = validate(request, result);
  if (plan.kind === "skip") return;
  const api = new GitHub(env("GITHUB_REPOSITORY"));
  checkCurrent(api, request, plan);
  if (plan.kind === "review" && process.env.REUSE_REVIEW !== "true") {
    request.review_ci = reviewCi(api, request);
    saveState("request.json", request);
  }
  const { kind } = plan;
  output("write", "true");
  const commentsOnPr = Boolean(request.head) && (kind === "review" || kind === "comment");
  output("issues", kind === "audit" || kind === "triage" || (kind === "comment" && !commentsOnPr)
    ? "write" : request.comment_id ? "read" : "");
  // GitHub treats conversation comments on a PR as pull request writes for App tokens.
  output("pulls", kind === "patch" || commentsOnPr ? "write" : "");
  output("contents", kind === "patch" ? "write" : kind === "audit" ? "read" : "");
  output("statuses", kind === "review" && plan.gate ? "write" : "");
}

export function pendingReview(): void {
  const request = readRequest();
  require(request.task === "review" && request.config.review_gate != null && request.head,
    "Missing configured review gate");
  const api = new GitHub(env("GITHUB_REPOSITORY"));
  if (process.env.REUSE_REVIEW === "true" && completed(api, request, true)) {
    output("reused", "true");
    return;
  }
  const plan: Plan = { kind: "review", body: "", gate: true, passes: false };
  for (const context of ["ai-review", process.env.REUSE_REVIEW === "true" ? "staticfish-verdict" : "ai-merge-gate"]) {
    checkCurrent(api, request, plan);
    api.write(`/statuses/${request.head}`, { context, state: "pending",
      target_url: `https://github.com/${api.repo}/actions/runs/${request.run_id}` });
  }
}

function publishComment(api: GitHub, request: Request, plan: Extract<Plan, { kind: "review" | "comment" }>, bot: string): string {
  const { number } = request;
  require(number, "Missing comment target");
  const key = plan.kind === "review" ? `review:${request.base}:${request.head}`
    : request.comment_id ? `slash:${request.comment_id}` : `triage:${number}`;
  const marker = `<!-- staticfish:${key} -->\n`;
  const path = `/issues/${number}/comments`;
  const comments = api.list<Comment>(`${path}?per_page=100`);
  const report = plan.kind === "review"
    ? `<!-- staticfish:run:${request.run_id}:${number}:${request.config_blob} -->\n`
      + `Reviewed \`${request.head}\` against \`${request.base}\`.\n\n${plan.body}` : plan.body;
  const body = marker + report;
  // An incomplete attempt must never overwrite a previously published report:
  // its unresolved findings may be the only surviving copy.
  const existing = plan.kind === "review" && (plan.incomplete || process.env.REUSE_REVIEW === "true")
    ? comments.find((item) => item.user.login === bot && item.body === body)
    : comments.toReversed().find((item) => item.user.login === bot && item.body.startsWith(marker));
  if (existing && existing.body === body) return body;
  if (existing) api.write(`/issues/comments/${existing.id}`, { body }, "PATCH");
  else api.write(path, { body });
  return body;
}

function publishAudit(api: GitHub, request: Request, plan: Extract<Plan, { kind: "audit" }>, bot: string): void {
  const marker = `<!-- staticfish:audit:${plan.key} -->`;
  const label = request.config.audit_label;
  const params = "?state=all&per_page=100" + (label ? `&labels=${encodeURIComponent(label)}` : "");
  for (const issue of api.list<Issue>(`/issues${params}`)) {
    if (issue.title.toLowerCase() === plan.title.toLowerCase()
      || (issue.user.login === bot && issue.body?.includes(marker))) return;
  }
  const payload = { title: plan.title, body: `${marker}\n${plan.body}` };
  if (label) {
    require(api.maybeGet(`/labels/${encodeURIComponent(label)}`) !== null,
      "Create the configured audit label before publication");
  }
  api.write("/issues", label ? { ...payload, labels: [label] } : payload);
}

interface Commit {
  author: { login: string } | null;
  parents: { sha: string }[];
  commit: { verification: { verified: boolean }; message: string };
}

function publishPatch(api: GitHub, request: Request, plan: Extract<Plan, { kind: "patch" }>, bot: string): void {
  const branch = `staticfish/${request.task}-${plan.key}`;
  const owner = api.repo.split("/")[0];
  const marker = `<!-- staticfish:patch:${request.task}:${plan.key} -->`;
  const search = `/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all`;
  const existing = api.get<PullRequest[]>(search);
  if (existing.length) {
    const pr = existing[0];
    require(existing.length === 1 && pr?.body?.startsWith(`${marker}\n`)
      && pr.base.ref === request.default, "Proposal branch is already in use");
    return;
  }
  const ref = api.maybeGet<{ object: { sha: string } }>(`/git/ref/heads/${branch}`);
  const parent = request.revision;
  if (!ref) {
    api.write("/git/refs", { ref: `refs/heads/${branch}`, sha: parent });
  } else if (ref.object.sha !== parent) {
    // Recover only an orphaned commit made by this verified App, on this exact base.
    const commit = api.get<Commit>(`/commits/${ref.object.sha}`);
    require(commit.parents.length === 1 && commit.parents[0]?.sha === parent
      && commit.author?.login === bot && commit.commit.verification.verified
      && commit.commit.message.endsWith(`\n\n${marker}`), "Proposal branch is already in use");
  }
  if (!ref || ref.object.sha === parent) {
    const additions = Object.entries(plan.changes).map(([path, content]) => ({
      path, contents: Buffer.from(content).toString("base64"),
    }));
    const result = loadJson(gh("graphql", { body: { query: commitMutation, variables: { input: {
      branch: { repositoryNameWithOwner: api.repo, branchName: branch },
      expectedHeadOid: parent, fileChanges: { additions },
      message: { headline: plan.title, body: marker },
    } } } })!) as { errors?: unknown[]; data?: { createCommitOnBranch?: { commit: { oid: string } } } };
    require(!result.errors?.length && result.data?.createCommitOnBranch?.commit.oid,
      "GitHub could not commit the validated proposal");
  }
  api.write("/pulls", { head: branch, base: request.default, title: plan.title,
    body: `${marker}\n${plan.body}\n\nSource revision: \`${parent}\`.` });
}

export function publish(): void {
  const request = readRequest();
  const result = readState("result.json");
  const plan = validate(request, result);
  const api = new GitHub(env("GITHUB_REPOSITORY"));
  if (plan.kind === "skip") return;
  const issue = checkCurrent(api, request, plan);
  const bot = env("APP_BOT");
  switch (plan.kind) {
    case "review":
    case "comment": {
      const body = publishComment(api, request, plan, bot);
      if (plan.kind === "review" && plan.gate) {
        checkCurrent(api, request, plan);
        const statuses = `/statuses/${request.head}`;
        const target_url = `https://github.com/${api.repo}/actions/runs/${request.run_id}`;
        if (process.env.REUSE_REVIEW === "true" && !plan.incomplete) {
          const description = receipt(request, body, env("GITHUB_RUN_ATTEMPT"));
          api.write(statuses, { context: "staticfish-verdict", state: plan.passes ? "success" : "failure", target_url });
          checkCurrent(api, request, plan);
          api.write(statuses, { context: "ai-review", state: "success", description, target_url });
          break;
        }
        api.write(statuses, { context: "ai-review", state: plan.incomplete ? "failure" : "success", target_url });
        api.write(statuses, { context: process.env.REUSE_REVIEW === "true" ? "staticfish-verdict" : "ai-merge-gate",
          state: plan.passes ? "success" : "failure", target_url });
        require(plan.passes, "Published: this revision did not pass the configured AI merge gate");
      }
      break;
    }
    case "audit":
      publishAudit(api, request, plan, bot);
      break;
    case "triage": {
      require(issue && request.data.label_catalog, "Missing issue or catalog");
      const labels = triageLabels(request.data.label_catalog, plan.labels, (issue.labels ?? []).map(({ name }) => name))
        .filter((name) => api.maybeGet(`/labels/${encodeURIComponent(name)}`) !== null);
      if (labels.length) api.write(`/issues/${issue.number}/labels`, { labels });
      if (plan.body) publishComment(api, request, { kind: "comment", body: plan.body }, bot);
      break;
    }
    case "patch":
      publishPatch(api, request, plan, bot);
      break;
  }
}
