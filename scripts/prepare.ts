import { readFileSync } from "node:fs";
import { contextLimit, labelCatalog, localeId, modelId, policy, profiles, requestSchema, sha, tasks, textLimit } from "./contracts";
import type { Request, Task } from "./contracts";
import { GitHub, issueText, writePermissions } from "./github";
import type { BlobEntry, Comment, Issue, PullRequest, Subject } from "./github";
import { privateKey, sensitivePath } from "./review-diff";
import { byteCount, checkedPath, digest, env, InputError, loadJson, output, parse, require, saveState,
  summary, within } from "./runtime";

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
  if (pr.draft || pr.locked || pr.state !== "open" || pr.user.type !== "User" || pr.user.login === "dependabot[bot]"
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
  const excerpt = (text: string, limit: number) => privateKey.test(text) ? "[Redacted]" : text.slice(0, limit);
  return { title: excerpt(subject.title, 300), body: excerpt(subject.body ?? "", 10_000) };
}

function relatedIssues(api: GitHub, body: string): NonNullable<Request["data"]["related_items"]> {
  const repo = api.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const closing = new RegExp(`\\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\\s+(?:#|${repo}#|https://github\\.com/${repo}/issues/)([1-9]\\d{0,9})(?!\\d)`, "gi");
  const numbers = [...new Set(Array.from(body.matchAll(closing), (match) => match[1]!))].slice(0, 8);
  return numbers.map((number): NonNullable<Request["data"]["related_items"]>[number] => {
    const issue = api.maybeGet<Issue>(`/issues/${number}`);
    if (!issue || issue.pull_request) return { number: Number(number), access: "unverified" };
    const { title, body } = compact(issue);
    return { number: Number(number), state: issue.state, title, body: body.slice(0, 4000),
      body_incomplete: body === "[Redacted]" || (issue.body?.length ?? 0) > 4000 };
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
          const { title, body } = compact(item);
          related.push({
            number: item.number, title, body: body.slice(0, 1_500),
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
  if (request.task !== "review") {
    const { workflow_runs } = api.get<{ workflow_runs: {
      id: number; name: string; status: string; conclusion: string | null; head_sha: string;
    }[] }>(`/actions/runs?event=pull_request&head_sha=${head}&per_page=30`);
    const runs = workflow_runs.filter((run) => run.head_sha === head)
      .map(({ id, name, status, conclusion }) => ({ run: id, name: name.slice(0, 160), status, conclusion, run_head: head }));
    data.evidence = [...runs, ...data.evidence];
    if (request.task === "evidence") return data;
  }

  const authors = new Set(request.config.review_authors ?? ["staticfish-ai[bot]"]);
  let comments: Comment[];
  try {
    comments = api.list<Comment>(`/issues/${number}/comments?per_page=100`);
  } catch (error) {
    if (!(error instanceof InputError || error instanceof SyntaxError)) throw error;
    console.log("StaticFish review history: previous comments unavailable");
    comments = [];
  }
  const previousReviews = comments
    .filter((comment) => authors.has(comment.user.login) && !privateKey.test(comment.body)
      && !comment.body.includes("\n## Incomplete review\n")
      && (comment.body.includes("<!-- staticfish:review:") || /review/i.test(comment.body)))
    .slice(-2)
    .map((comment) => comment.body.replace(/<!-- staticfish:(?:review-|run:)[^\n]* -->/g, "").slice(0, 8000));
  return { ...data, previous_reviews: previousReviews,
    labels: pr.labels?.map((label) => label.name),
    related_items: relatedIssues(api, pr.body ?? "") };
}

function sourceExcerpt(api: GitHub, tree: Map<string, BlobEntry>, paths: string[]): Record<string, string> {
  const prefixes = paths.map((path) => checkedPath(path));
  const entries: [string, string][] = [];
  let size = 0;
  for (const path of [...tree.keys()].sort()) {
    if (entries.length >= 30) break;
    const entry = tree.get(path)!;
    const excerptLimit = Math.min(textLimit, 100_000 - size);
    if (excerptLimit < 30) break;
    const explicit = prefixes.includes(path);
    const fileLimit = explicit ? 64_000 : excerptLimit;
    if (!prefixes.some((prefix) => within(path, prefix))
      || (!explicit && path.split("/").some((part) => part.startsWith(".")))
      || sensitivePath(path) || entry.size > fileLimit) {
      continue;
    }
    try {
      const content = api.text(entry, fileLimit);
      if (privateKey.test(content) || content.includes("\0")) continue;
      const excerpt = entry.size <= excerptLimit ? content
        : new TextDecoder().decode(Buffer.from(content).subarray(0, excerptLimit - 30)).replace(/\uFFFD$/, "")
          + "\n[File excerpt truncated]";
      entries.push([path, excerpt]);
      size += byteCount(excerpt);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  return Object.fromEntries(entries);
}

function slashContext(api: GitHub, event: Event, request: Request, tree: Map<string, BlobEntry>): Request["data"] | null {
  const { comment, issue } = event;
  require(comment && issue, "Missing issue comment context");
  const command = /^\/(?:oc|opencode|staticfish)\s+(\S.*)/is.exec(comment.body);
  if (!command?.[1] || issue.state !== "open" || issue.locked || comment.user.type !== "User"
    || privateKey.test(command[1]) || !writePermissions.has(api.permission(comment.user.login))) {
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
  if (!/^edit(?:\s|$)/.test(instruction) || request.config.slash_edit_paths?.length === 0) {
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

export function catalogPairs(config: Request["config"], locale: string): [string, string][] {
  const pairs = Object.entries(config.catalogs ?? {});
  require(pairs.length > 0 && pairs.length <= 20, "Configure 1–20 target catalogs first");
  if (!locale && !pairs.some(([target]) => target.includes("{locale}"))) return pairs;
  require(localeId.safeParse(locale).success && config.locales?.includes(locale),
    "Select a target locale from the configured locales");
  const targets = new Set<string>();
  return pairs.map(([pattern, source]) => {
    require(pattern.includes("{locale}"), "All locale catalog targets must contain {locale}");
    const target = checkedPath(pattern.replaceAll("{locale}", locale), true);
    require(!targets.has(target), "Duplicate expanded catalog target");
    targets.add(target);
    return [target, source];
  });
}

function catalogContext(api: GitHub, request: Request, tree: Map<string, BlobEntry>): Request["data"] {
  const locale = process.env.CATALOG_LOCALE ?? "";
  const pairs = catalogPairs(request.config, locale);
  if (locale) request.locale = locale;
  const sources = new Set(pairs.map(([, source]) => source));
  const catalogs = Object.fromEntries(pairs.map(([target, source]) => {
    checkedPath(target, true);
    checkedPath(source);
    const targetEntry = tree.get(target);
    const sourceEntry = tree.get(source);
    require(!sources.has(target) && target.endsWith(".json") && source.endsWith(".json")
      && targetEntry && sourceEntry, "Invalid source/target JSON catalog pair");
    // The full pinned originals stay in the artifact, not in a single model request.
    const catalogLimit = 6_000_000;
    return [target, { before: loadJson(api.text(targetEntry, catalogLimit)), source: loadJson(api.text(sourceEntry, catalogLimit)) }];
  }));
  require(byteCount(JSON.stringify(catalogs)) <= 20_000_000, "Translation catalogs exceed the artifact size limit");
  return parse(requestSchema.shape.data, { catalogs, catalog_batched: true }, "Invalid translation catalogs");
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
      if (!issue || event.action !== "opened" || issue.state !== "open" || issue.locked || issue.user.type !== "User") return null;
      if (Date.now() - Date.parse(api.userCreated(issue.user.login)) < (request.config.triage_min_days ?? 30) * days) {
        return null;
      }
      request.number = issue.number;
      request.issue_digest = digest(issueText(issue));
      const labels = issue.labels?.map((label) => label.name) ?? [];
      const path = request.config.triage_label_catalog;
      const entry = path ? tree.get(checkedPath(path)) : undefined;
      require(!path || entry, "Triage label catalog does not exist");
      const label_catalog = entry
        ? parse(labelCatalog, loadJson(api.text(entry)), "Invalid triage label catalog") : undefined;
      return { ...compact(issue), labels, label_catalog,
        files: sourceExcerpt(api, tree, request.config.context_paths ?? ["README.md"]),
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

export function promptPaths({ task, config }: Request, tree: Map<string, BlobEntry>) {
  const fallback = task === "shadow" ? "review" : task;
  const overlay = config.prompts?.[task] ?? config.prompts?.[fallback];
  const override = config.prompt_overrides?.[task] ?? config.prompt_overrides?.[fallback];
  // Explicit mappings (including append-only prompts) retain their original meaning.
  if (overlay !== undefined || override !== undefined) return { overlay, override };
  const path = `.github/staticfish/${task}.md`;
  const shared = `.github/staticfish/${task.startsWith("i18n-") ? "i18n" : fallback}.md`;
  return { overlay, override: tree.has(path) ? path : tree.has(shared) ? shared : undefined };
}

export function trustedRequest(api: GitHub, task: Task, baseBranch: string, revision: string) {
  const profile = parse(profiles, process.env.PROFILE || "custom", "Unknown model profile");
  const workflowModel = process.env.CUSTOM_MODEL ?? "";
  require(!workflowModel || modelId.safeParse(workflowModel).success,
    "Invalid model for the selected profile");
  const tree = task !== "smoke" || !workflowModel ? api.files(revision) : undefined;
  const configEntry = tree?.get(checkedPath(env("CONFIG_PATH")));
  const config = configEntry
    ? parse(policy, loadJson(api.text(configEntry)), "Invalid repository config")
    : {};
  let model = workflowModel || config.model;
  if (!model) {
    const shared = new GitHub(env("SHARED_REPOSITORY"));
    const entry = shared.get<BlobEntry>("/contents/.github/staticfish-ai.json");
    const sharedConfig = parse(policy, loadJson(shared.text(entry)), "Invalid shared repository config");
    model = sharedConfig.model;
  }
  require(model, "Set model in the shared repository config, caller config, or workflow inputs");
  const request: Request = {
    task, profile, custom_model: model, repo: api.repo, default: baseBranch, revision,
    shared_sha: env("SHARED_SHA"), run_id: env("GITHUB_RUN_ID"), config_blob: configEntry?.sha ?? null, config, data: {},
  };
  if (tree && task !== "smoke") {
    const { overlay, override } = promptPaths(request, tree);
    if (overlay) {
      const entry = tree.get(checkedPath(overlay));
      require(entry, "Configured Markdown prompt does not exist");
      request.overlay = api.text(entry, 12_000);
      request.overlay_blob = entry.sha;
    }
    if (override) {
      const entry = tree.get(checkedPath(override));
      require(entry, "Configured Markdown prompt override does not exist");
      request.prompt_override = api.text(entry, 16_000);
      require(request.prompt_override.trim(), "Configured Markdown prompt override is empty");
      request.prompt_override_blob = entry.sha;
    }
  }
  return { request, tree };
}

export function prepare(): void {
  const task = parse(tasks, env("TASK"), "Unknown task");
  require(events[task].includes(env("GITHUB_EVENT_NAME")), "Task is not supported for this event");
  const event = loadJson(readFileSync(env("GITHUB_EVENT_PATH"), "utf8")) as Event;
  const api = new GitHub(env("GITHUB_REPOSITORY"));
  const baseBranch = event.repository.default_branch;
  require(env("GITHUB_REF") === `refs/heads/${baseBranch}`, "Run from the repository's trusted default branch");
  const revision = parse(sha, env("GITHUB_SHA"), "Invalid source revision");
  const { request, tree } = trustedRequest(api, task, baseBranch, revision);
  if (tree && task !== "smoke") {
    const data = collect(api, event, request, tree);
    if (!data) return;
    if (task === "evidence") {
      summary(`Exact PR head: \`${request.head}\`. Up to 30 Actions PR runs and up to 12 linked metadata entries. `
        + "Run SHAs do not establish capture SHAs or prove attachment contents. Missing checks are unverified."
        + `\n\n\`\`\`json\n${JSON.stringify(data.evidence).replaceAll("`", "\\u0060")}\n\`\`\``);
      return;
    }
    request.data = data;
  }
  const { catalogs: _catalogs, ...metadata } = request.data;
  require(task === "review" || task === "shadow" || byteCount(JSON.stringify({ ...request, data: metadata })) <= contextLimit,
    "Request metadata exceeds the context budget");
  saveState("request.json", parse(requestSchema, request, "Invalid prepared request"));
  if (task === "review" && request.config.review_gate != null) output("gate", "true");
  output("ready", "true");
}
