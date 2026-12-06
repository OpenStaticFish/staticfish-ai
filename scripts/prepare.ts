import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { contextLimit, modelId, policy, profiles, requestSchema, sha, tasks, textLimit } from "./contracts";
import type { Request, Task } from "./contracts";
import { GitHub, writePermissions } from "./github";
import type { BlobEntry, Comment, Issue, PullRequest, Subject } from "./github";
import { pinnedDiff } from "./review-diff";
import { byteCount, checkedPath, digest, env, InputError, loadJson, output, parse, require, saveState,
  within } from "./runtime";

const events: Record<Task, string[]> = {
  review: ["pull_request_target", "workflow_dispatch"],
  shadow: ["workflow_dispatch"],
  evidence: ["workflow_dispatch"],
  triage: ["issues"],
  slash: ["issue_comment"],
  audit: ["schedule", "workflow_dispatch"],
  "i18n-missing": ["workflow_dispatch"],
  "i18n-quality": ["workflow_dispatch"],
  smoke: ["workflow_dispatch"],
};
const days = 86_400_000;

interface Event {
  repository: { default_branch: string };
  action?: string;
  pull_request?: PullRequest;
  issue?: Issue;
  comment?: Comment;
  inputs?: { audit_path?: string };
}

function selectPr(api: GitHub, event: Event, baseBranch: string | null): PullRequest | null {
  const supplied = event.pull_request;
  const number = supplied?.number ?? (event.issue?.pull_request ? event.issue.number : Number(process.env.PR_NUMBER ?? 0));
  require(Number.isSafeInteger(number) && number > 0, "A PR number is required");
  const pr = api.get<PullRequest>(`/pulls/${number}`);
  if (pr.draft || pr.state !== "open" || pr.user.login === "dependabot[bot]"
    || pr.head.repo?.full_name !== api.repo || pr.base.repo?.full_name !== api.repo
    || (baseBranch !== null && pr.base.ref !== baseBranch)) {
    return null;
  }
  const expected = supplied?.head.sha || process.env.HEAD_SHA;
  if (process.env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    parse(sha, expected, "Manual review requires the exact head SHA");
  }
  if ((expected && pr.head.sha !== expected)
    || (supplied && (supplied.base.sha !== pr.base.sha || supplied.base.ref !== pr.base.ref))) {
    return null;
  }
  return pr;
}

function compact(subject: Subject) {
  return { title: subject.title.slice(0, 300), body: (subject.body ?? "").slice(0, 10_000) };
}

function relatedIssues(api: GitHub, body: string): NonNullable<Request["data"]["related_items"]> {
  const repo = api.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const closing = new RegExp(`\\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\\s+(?:#|${repo}#|https://github\\.com/${repo}/issues/)([1-9]\\d{0,9})(?!\\d)`, "gi");
  const numbers = [...new Set(Array.from(body.matchAll(closing), (match) => match[1]!))].slice(0, 8);
  return numbers.map((number): NonNullable<Request["data"]["related_items"]>[number] => {
    const issue = api.maybeGet<Issue>(`/issues/${number}`);
    if (!issue || issue.pull_request) return { number: Number(number), access: "unverified" };
    return { number: Number(number), state: issue.state, title: issue.title.slice(0, 300),
      body: (issue.body ?? "").slice(0, 4000) };
  });
}

function triageRelatedItems(api: GitHub, issue: Issue): NonNullable<Request["data"]["related_items"]> {
  const commonWords = new Set([
    "about", "after", "and", "are", "before", "bug", "can", "does", "error", "feature", "for", "from",
    "have", "how", "issue", "not", "please", "problem", "question", "report", "request", "should", "that",
    "the", "this", "when", "where", "with", "you",
  ]);
  const searchWords = (text: string) => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter((word) => word.length >= 2 && word.length <= 32 && /\p{L}/u.test(word) && !commonWords.has(word))
    .slice(0, 4);
  const title = searchWords(issue.title.slice(0, 300));
  const keywords = title.length ? title : searchWords((issue.body ?? "").slice(0, 10_000));
  const related: NonNullable<Request["data"]["related_items"]> = [];
  if (!keywords.length) return related;

  const seen = new Set([issue.number]);
  for (const type of ["issue", "pull-request"] as const) {
    for (const state of ["open", "closed"] as const) {
      try {
        for (const item of api.searchIssues(keywords, type, state)) {
          if (seen.has(item.number)) continue;
          seen.add(item.number);
          related.push({
            number: item.number, title: item.title.slice(0, 300), body: (item.body ?? "").slice(0, 1_500),
            type: item.pull_request ? "pull request" : "issue",
            state: item.pull_request?.merged_at ? "merged" : item.state, url: item.html_url,
          });
        }
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        console.warn(`StaticFish triage: GitHub search unavailable for ${state} ${type} results`);
      }
    }
  }
  return related;
}

function evidenceReport(api: GitHub, body: string) {
  const repo = api.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`https://github\\.com/${repo}/actions/runs/([1-9]\\d{0,19})(?:/artifacts/([1-9]\\d{0,19}))?`, "g");
  const reports: NonNullable<Request["data"]["evidence"]> = [];
  const seen = new Set<string>();
  for (const [, run, artifact] of body.matchAll(pattern)) {
    if (!run) continue;
    const key = `${run}/${artifact ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const report = { run, artifact: artifact ?? null };
    try {
      if (artifact) {
        const metadata = api.maybeGet<{
          expired: boolean; name: string; workflow_run?: { id: number; head_sha: string };
        }>(`/actions/artifacts/${artifact}`);
        if (metadata && String(metadata.workflow_run?.id) === run && metadata.workflow_run) {
          reports.push({ ...report, expired: metadata.expired, name: metadata.name,
            run_head: metadata.workflow_run.head_sha });
        } else {
          reports.push({ ...report, access: "unverified" });
        }
      } else {
        const metadata = api.maybeGet<{ status: string; conclusion: string | null; head_sha: string }>(`/actions/runs/${run}`);
        reports.push(metadata ? { ...report, status: metadata.status, conclusion: metadata.conclusion,
          run_head: metadata.head_sha } : { ...report, access: "unverified" });
      }
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      reports.push({ ...report, access: "unverified" });
    }
    if (reports.length === 12) break;
  }
  return reports;
}

function reviewContext(api: GitHub, request: Request, pr: PullRequest): Request["data"] {
  const { number } = pr;
  const base = parse(sha, pr.base.sha, "Invalid PR base SHA");
  const head = parse(sha, pr.head.sha, "Invalid PR head SHA");
  Object.assign(request, { number, base, head, base_ref: pr.base.ref });
  const data = { ...compact(pr), base, head, evidence: evidenceReport(api, pr.body ?? "") };
  if (request.task === "evidence") return data;

  const diff = pinnedDiff(api.repo, base, head, pr);
  const authors = new Set(request.config.review_authors ?? ["staticfish-ai[bot]"]);
  const previousReviews = api.list<Comment>(`/issues/${number}/comments?per_page=100`)
    .filter((comment) => authors.has(comment.user.login)
      && (comment.body.includes("<!-- staticfish:review:") || /review/i.test(comment.body)))
    .slice(-2)
    .map((comment) => comment.body.slice(0, 8000));
  return { ...data, diff, previous_reviews: previousReviews,
    labels: pr.labels?.map((label) => label.name),
    related_items: relatedIssues(api, pr.body ?? "") };
}

function sourceExcerpt(api: GitHub, tree: Map<string, BlobEntry>, paths: string[]): Record<string, string> {
  const prefixes = paths.map((path) => checkedPath(path));
  const entries: [string, string][] = [];
  const excluded = new Set([".pem", ".key", ".p12", ".pfx"]);
  let size = 0;
  for (const path of [...tree.keys()].sort()) {
    if (entries.length >= 30) break;
    const entry = tree.get(path)!;
    if (!prefixes.some((prefix) => within(path, prefix))
      || path.split("/").some((part) => part.startsWith("."))
      || excluded.has(extname(path).toLowerCase()) || entry.size > textLimit || size + entry.size > 100_000) {
      continue;
    }
    try {
      entries.push([path, api.text(entry)]);
      size += entry.size;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  return Object.fromEntries(entries);
}

function slashContext(api: GitHub, event: Event, request: Request, tree: Map<string, BlobEntry>): Request["data"] | null {
  const { comment, issue } = event;
  require(comment && issue, "Missing issue comment context");
  const command = /(?<!\S)\/(?:oc|opencode|staticfish)(?!\S)\s+(.+)/s.exec(comment.body);
  if (!command?.[1] || comment.user.type !== "User" || !writePermissions.has(api.permission(comment.user.login))) {
    return null;
  }
  const pr = issue.pull_request ? selectPr(api, event, request.default) : null;
  if (issue.pull_request && !pr) return null;
  const subject = pr ?? issue;
  const instruction = command[1].trim();
  Object.assign(request, { number: subject.number, actor: comment.user.login, comment_id: comment.id,
    comment_digest: digest(comment.body) });
  if (pr) Object.assign(request, { head: pr.head.sha, base: pr.base.sha });
  const data = { ...compact(subject), instruction: instruction.slice(0, 8000) };
  if (!/^edit(?:\s|$)/.test(instruction)) {
    return { ...data, files: sourceExcerpt(api, tree, request.config.context_paths ?? ["README.md"]) };
  }

  const edit = /^edit\s+(\S+)\s+(.+)$/s.exec(instruction);
  require(edit?.[1] && edit[2], "Expected: /staticfish edit PATH INSTRUCTIONS");
  const path = checkedPath(edit[1], true);
  require((request.config.slash_edit_paths ?? []).some((root) => within(path, checkedPath(root))),
    "This path is not enabled for slash edits");
  const entry = tree.get(path);
  require(entry, "Slash edits require an existing tracked text file");
  if (pr) require(api.files(pr.head.sha).get(path)?.sha === entry.sha, "PR already changes this file");
  request.edit_path = path;
  return { ...data, path, file: api.text(entry), instruction: edit[2].slice(0, 8000) };
}

function auditContext(api: GitHub, event: Event, request: Request, tree: Map<string, BlobEntry>): Request["data"] {
  const paths = (request.config.audit_paths ?? []).map((path) => checkedPath(path));
  require(paths.length > 0, "Configure audit_paths first");
  const selected = event.inputs?.audit_path;
  require(!selected || paths.includes(selected), "Audit path is not configured");
  // Match the previous rotation, which used a UTC ordinal with 0001-01-01 as day one.
  const week = Math.floor((Math.floor(Date.now() / days) + 719163) / 7);
  const target = selected || paths[week % paths.length]!;
  const files = sourceExcerpt(api, tree, [target]);
  require(Object.keys(files).length > 0, "No readable audit source files matched the selected path");
  const related = api.get<Issue[]>("/issues?state=open&per_page=50");
  return { target, files, open_titles: related.map((item) => item.title),
    related_items: related.map(({ number, title, pull_request }) =>
      ({ number, title, type: pull_request ? "pull request" : "issue" })) };
}

function catalogContext(api: GitHub, request: Request, tree: Map<string, BlobEntry>): Request["data"] {
  const pairs = Object.entries(request.config.catalogs ?? {});
  require(pairs.length > 0 && pairs.length <= 20, "Configure 1–20 target catalogs first");
  const sources = new Set(pairs.map(([, source]) => source));
  const catalogs = Object.fromEntries(pairs.map(([target, source]) => {
    checkedPath(target, true);
    checkedPath(source);
    const targetEntry = tree.get(target);
    const sourceEntry = tree.get(source);
    require(!sources.has(target) && target.endsWith(".json") && source.endsWith(".json")
      && targetEntry && sourceEntry, "Invalid source/target JSON catalog pair");
    return [target, { before: loadJson(api.text(targetEntry)), source: loadJson(api.text(sourceEntry)) }];
  }));
  return parse(requestSchema.shape.data, { catalogs }, "Invalid translation catalogs");
}

function collect(api: GitHub, event: Event, request: Request, tree: Map<string, BlobEntry>): Request["data"] | null {
  switch (request.task) {
    case "review":
    case "shadow":
    case "evidence": {
      const allowAnyBase = request.task !== "shadow" && process.env.REVIEW_ALL_BASE_BRANCHES === "true";
      const pr = selectPr(api, event, allowAnyBase ? null : request.default);
      return pr ? reviewContext(api, request, pr) : null;
    }
    case "slash":
      return event.action === "created" ? slashContext(api, event, request, tree) : null;
    case "triage": {
      const issue = event.issue;
      if (!issue || event.action !== "opened" || issue.state !== "open") return null;
      if (Date.now() - Date.parse(api.userCreated(issue.user.login)) < (request.config.triage_min_days ?? 30) * days) {
        return null;
      }
      request.number = issue.number;
      const labels = issue.labels?.map((label) => label.name) ?? [];
      return { ...compact(issue), labels, files: sourceExcerpt(api, tree, request.config.context_paths ?? ["README.md"]),
        related_items: triageRelatedItems(api, issue) };
    }
    case "audit":
      return auditContext(api, event, request, tree);
    case "i18n-missing":
    case "i18n-quality":
      return catalogContext(api, request, tree);
    case "smoke":
      return {};
  }
}

export function prepare(): void {
  const task = parse(tasks, env("TASK"), "Unknown task");
  const profile = parse(profiles, process.env.PROFILE || "custom", "Unknown model profile");
  const workflowModel = process.env.CUSTOM_MODEL ?? "";
  require(!workflowModel || (profile === "custom" && modelId.safeParse(workflowModel).success),
    "Invalid model for the selected profile");
  require(events[task].includes(env("GITHUB_EVENT_NAME")), "Task is not supported for this event");
  const event = loadJson(readFileSync(env("GITHUB_EVENT_PATH"), "utf8")) as Event;
  const api = new GitHub(env("GITHUB_REPOSITORY"));
  const baseBranch = event.repository.default_branch;
  require(env("GITHUB_REF") === `refs/heads/${baseBranch}`, "Run from the repository's trusted default branch");
  const revision = parse(sha, env("GITHUB_SHA"), "Invalid source revision");
  const needsRepositoryModel = profile === "custom" && !workflowModel;
  const tree = task !== "smoke" || needsRepositoryModel ? api.files(revision) : undefined;
  const configEntry = tree?.get(checkedPath(env("CONFIG_PATH")));
  const config = configEntry
    ? parse(policy, loadJson(api.text(configEntry)), "Invalid repository config")
    : {};
  const customModel = workflowModel || (needsRepositoryModel ? config.model ?? "" : "");
  require(profile !== "custom" || customModel,
    "Set model in the repository config or workflow inputs, or select a built-in profile");
  const request: Request = {
    task, profile, custom_model: customModel, repo: api.repo, default: baseBranch, revision,
    shared_sha: env("SHARED_SHA"), run_id: env("GITHUB_RUN_ID"), config_blob: configEntry?.sha ?? null, config, data: {},
  };
  if (tree && task !== "smoke") {
    const data = collect(api, event, request, tree);
    if (!data) return;
    request.data = data;
    const overlay = request.config.prompts?.[task];
    if (overlay && task !== "evidence") {
      const entry = tree.get(checkedPath(overlay));
      require(entry, "Configured Markdown prompt does not exist");
      request.overlay = api.text(entry, 12_000);
      request.overlay_blob = entry.sha;
    }
    const override = request.config.prompt_overrides?.[task];
    if (override && task !== "evidence") {
      const entry = tree.get(checkedPath(override));
      require(entry, "Configured Markdown prompt override does not exist");
      request.prompt_override = api.text(entry, 16_000);
      require(request.prompt_override.trim(), "Configured Markdown prompt override is empty");
      request.prompt_override_blob = entry.sha;
    }
  }
  const { diff: _diff, ...metadata } = request.data;
  require(byteCount(JSON.stringify({ ...request, data: metadata })) <= contextLimit,
    "Request metadata exceeds the context budget");
  saveState("request.json", parse(requestSchema, request, "Invalid prepared request"));
  output("ready", "true");
}
