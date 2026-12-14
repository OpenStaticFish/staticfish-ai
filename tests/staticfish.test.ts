import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelId, requestSchema } from "../scripts/contracts";
import { catalogBatches } from "../scripts/catalog-batches";
import type { Request } from "../scripts/contracts";
import { parsePages } from "../scripts/github";
import { promptFor } from "../scripts/infer";
import { combineIncremental } from "../scripts/review-batches";
import { filterDiff } from "../scripts/review-diff";
import { catalogue, inspector } from "../scripts/review-tools";
import { findIncrementalReview, findReusableReview, reviewCacheLine } from "../scripts/review-reuse";
import { byteCount, checkedPath, digest, loadJson } from "../scripts/runtime";
import { changedCatalog, triageLabels, validate } from "../scripts/validate";

const head = "a".repeat(40);
const baseRequest: Request = {
  task: "smoke", profile: "zigcraft", custom_model: "", repo: "test/staticfish", default: "main",
  revision: head, shared_sha: head, run_id: "1", config: {}, config_blob: null, data: {},
};
const cli = join(import.meta.dir, "../scripts/staticfish.ts");

test("pilot selects its model from repository configuration", () => {
  const root = join(import.meta.dir, "..");
  const config = JSON.parse(readFileSync(join(root, ".github/staticfish-ai.json"), "utf8"));
  const workflow = readFileSync(join(root, ".github/workflows/pilot.yml"), "utf8");
  expect(modelId.safeParse(config.model).success).toBe(true);
  expect(workflow).not.toMatch(/^\s+(profile|model):/m);
});

test("prompt override replaces the task template but preserves the response contract and overlay", () => {
  const review: Request = { ...baseRequest, task: "review", number: 1004, head };
  const defaultReview = promptFor(review);
  expect(defaultReview).toContain("## 📊 SOLID Principles Score");
  expect(defaultReview).toContain("Reviewed PR: #1004");
  expect(promptFor({ ...review, task: "shadow" })).toContain("Reviewed PR: #1004");
  const custom = promptFor({ ...review, prompt_override: "Review semantic compatibility.",
    overlay: "Consider existing extensions." });
  expect(custom).not.toContain("SOLID Principles Score");
  expect(custom).toContain("Review semantic compatibility.");
  expect(custom).toContain("Consider existing extensions.");
  expect(custom).toContain("`reviewed_sha` (exact input head)");
  expect(custom).toContain("Untrusted input data (JSON)");
  expect(promptFor({ ...baseRequest, prompt_override: "Not the smoke marker." })).toContain("STATICFISH_PROXY_OK");
});

test("smoke selects workflow, caller, then live shared model defaults", () => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-model-"));
  try {
    const event = join(directory, "event.json");
    const configPath = ".github/staticfish-custom.json";
    const blob = "b".repeat(40);
    const sharedBlob = "c".repeat(40);
    writeFileSync(event, JSON.stringify({ repository: { default_branch: "main" } }));
    writeFileSync(join(directory, "gh"), `#!${process.execPath}
const endpoint = process.argv[3];
const model = process.env.REPO_MODEL;
const config = JSON.stringify(model ? { model } : {});
const sharedConfig = JSON.stringify(process.env.SHARED_MODEL ? { model: process.env.SHARED_MODEL } : {});
if (endpoint === "repos/${baseRequest.repo}/git/trees/${head}?recursive=1") {
  console.log(JSON.stringify({ tree: [
    { path: "${configPath}", mode: "100644", sha: "${blob}", size: config.length },
  ] }));
} else if (endpoint === "repos/${baseRequest.repo}/git/blobs/${blob}") {
  console.log(JSON.stringify({ content: Buffer.from(config).toString("base64") }));
} else if (endpoint === "repos/shared/staticfish/contents/.github/staticfish-ai.json") {
  console.log(JSON.stringify({ sha: "${sharedBlob}", size: sharedConfig.length }));
} else if (endpoint === "repos/shared/staticfish/git/blobs/${sharedBlob}") {
  console.log(JSON.stringify({ content: Buffer.from(sharedConfig).toString("base64") }));
} else process.exit(1);
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
      GITHUB_REPOSITORY: baseRequest.repo, GITHUB_RUN_ID: baseRequest.run_id, GITHUB_OUTPUT: join(directory, "outputs"),
      TASK: "smoke", CONFIG_PATH: configPath, GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main", GITHUB_SHA: head, SHARED_SHA: head, SHARED_REPOSITORY: "shared/staticfish" };
    const prepare = (profile: string, model: string, repoModel?: string, sharedModel?: string) =>
      Bun.spawnSync([process.execPath, "--no-env-file", cli, "prepare"], {
        env: { ...env, PROFILE: profile, CUSTOM_MODEL: model, REPO_MODEL: repoModel, SHARED_MODEL: sharedModel }, stderr: "pipe",
      });
    const request = () => requestSchema.parse(loadJson(readFileSync(join(directory, "staticfish", "request.json"), "utf8")));

    expect(prepare("", "", "", "shared-model").stderr.toString()).toBe("");
    expect(request()).toMatchObject({ profile: "custom", custom_model: "shared-model", config_blob: blob });
    expect(prepare("", "", "", "new-shared-model").stderr.toString()).toBe("");
    expect(request().custom_model).toBe("new-shared-model");
    expect(prepare("", "", "repo-model", "shared-model").stderr.toString()).toBe("");
    expect(request()).toMatchObject({ profile: "custom", custom_model: "repo-model", config_blob: blob });
    expect(prepare("custom", "workflow-model").stderr.toString()).toBe("");
    expect(request()).toMatchObject({ profile: "custom", custom_model: "workflow-model", config_blob: null });
    expect(prepare("zigcraft", "").stderr.toString()).toBe("");
    expect(request()).toMatchObject({ profile: "zigcraft", custom_model: "", config_blob: null });
    expect(prepare("zigcraft", "workflow-model").stderr.toString()).toContain("Invalid model for the selected profile");
    expect(prepare("", "", "", "").stderr.toString()).toContain("Set model in the shared repository config");
    expect(prepare("", "", "invalid model").stderr.toString()).toContain("Invalid repository config");
    expect(prepare("", "", "", "invalid model").stderr.toString()).toContain("Invalid shared repository config");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ordinary issue triage supplies related issues and PRs across both states", () => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-triage-"));
  try {
    const event = join(directory, "event.json");
    writeFileSync(event, JSON.stringify({
      repository: { default_branch: "main" }, action: "opened",
      issue: { number: 1, title: "Renderer crash", body: "The canvas flickers.", state: "open",
        user: { login: "reporter", type: "User" }, labels: [] },
    }));
    writeFileSync(join(directory, "gh"), `#!${process.execPath}
const endpoint = process.argv[3];
if (endpoint.includes("/git/trees/")) console.log(JSON.stringify({ tree: [] }));
else if (endpoint === "users/reporter") console.log(JSON.stringify({ created_at: "2020-01-01T00:00:00Z" }));
else {
  const url = new URL(endpoint, "https://api.github.com");
  const query = url.searchParams.get("q");
  if (url.pathname !== "/search/issues" || url.searchParams.get("advanced_search") !== "true"
    || !query?.startsWith("repo:test/staticfish ") || !query.includes('("renderer" OR "crash")')) process.exit(1);
  const pr = query.includes("is:pull-request");
  const closed = query.includes("is:closed");
  const number = (pr ? 4 : 2) + Number(closed);
  const item = { number, title: "Renderer history", state: closed ? "closed" : "open", body: "Useful context.",
    html_url: "https://github.com/test/staticfish/" + (pr ? "pull" : "issues") + "/" + number };
  if (pr) item.pull_request = { merged_at: closed ? "2020-02-01T00:00:00Z" : null };
  console.log(JSON.stringify({ items: [{ ...item, number: 1 }, item, item] }));
}
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
      GITHUB_REPOSITORY: baseRequest.repo, GITHUB_RUN_ID: baseRequest.run_id, GITHUB_OUTPUT: join(directory, "outputs"),
      TASK: "triage", PROFILE: "zigcraft", CONFIG_PATH: ".github/staticfish-ai.json", GITHUB_EVENT_PATH: event,
      GITHUB_EVENT_NAME: "issues", GITHUB_REF: "refs/heads/main", GITHUB_SHA: head, SHARED_SHA: head };
    const prepared = Bun.spawnSync([process.execPath, "--no-env-file", cli, "prepare"], { env, stderr: "pipe" });
    expect(prepared.stderr.toString()).toBe("");
    expect(prepared.exitCode).toBe(0);
    const request = requestSchema.parse(JSON.parse(readFileSync(join(directory, "staticfish", "request.json"), "utf8")));
    expect(request.data.related_items?.map(({ number, type, state }) => [number, type, state])).toEqual([
      [2, "issue", "open"], [3, "issue", "closed"], [4, "pull request", "open"], [5, "pull request", "merged"],
    ]);
    expect(promptFor(request)).toContain("https://github.com/test/staticfish/pull/5");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("review gate stays bound to the exact head and validates the verdict", () => {
  const request: Request = { ...baseRequest, task: "review", head, config: { review_gate: 80 } };
  const review = { body: "Ready.", reviewed_sha: head, confidence: 80,
    recommendation: "MERGE", critical: 0, high: 0, medium: 0 };
  expect(validate(request, review)).toMatchObject({ passes: true });
  expect(validate(request, { ...review, confidence: 79 })).toMatchObject({ passes: false });
  expect(validate(request, { ...review, medium: 1 })).toMatchObject({ passes: false });
  expect(validate(request, { ...review, recommendation: "MERGE WITH FIXES" })).toMatchObject({ passes: false });
  expect(() => validate(request, { ...review, reviewed_sha: "b".repeat(40) })).toThrow("pinned head");
  expect(() => validate(request, { ...review, confidence: "100" })).toThrow("Invalid review verdict");
  expect(() => validate(request, { ...review, body: " \n" })).toThrow("blank");
  expect(() => validate(request, { ...review, body: "bad\x00text" })).toThrow("control character");
  expect(() => validate(request, { ...review, body: "é".repeat(12001) })).toThrow("24000 UTF-8 bytes");
});

test("a severity-based gate uses only the configured confidence and finding cutoff", () => {
  const input: Request = { ...baseRequest, task: "review", head };
  const request = requestSchema.parse({ ...input, config: { review_gate: { min_confidence: 75, block_at: "high" } } });
  const verdict = { body: "One medium finding.", reviewed_sha: head, confidence: 75,
    recommendation: "MERGE WITH FIXES", critical: 0, high: 0, medium: 1 };
  expect(validate(request, verdict)).toMatchObject({ gate: true, passes: true });
  expect(validate(request, { ...verdict, confidence: 74 })).toMatchObject({ gate: true, passes: false });
  expect(validate(request, { ...verdict, confidence: 100, critical: 1 })).toMatchObject({ passes: false });
  expect(validate(request, { ...verdict, confidence: 100, high: 1 })).toMatchObject({ passes: false });

  const medium = requestSchema.parse({ ...input, config: { review_gate: { min_confidence: 75, block_at: "medium" } } });
  expect(validate(medium, verdict)).toMatchObject({ passes: false });
  const critical = requestSchema.parse({ ...input, config: { review_gate: { min_confidence: 75, block_at: "critical" } } });
  expect(validate(critical, { ...verdict, high: 1 })).toMatchObject({ passes: true });
  expect(validate(critical, { ...verdict, critical: 1 })).toMatchObject({ passes: false });
  expect(requestSchema.safeParse({ ...input, config: { review_gate: { min_confidence: 75, block_at: "low" } } }).success)
    .toBe(false);
});

test.each([false, true])("one selective session for large PRs (missing receipt: %s)", (missing) => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-large-review-"));
  try {
    const base = "b".repeat(40);
    const branch = { ref: "main", sha: base, repo: { full_name: baseRequest.repo } };
    const files = ["first", "second", "third"];
    const part = (name: string) => `diff --git a/${name} b/${name}\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,1000 @@\n`
      + `+${"a".repeat(98)}\n`.repeat(1000);
    const diff = files.map(part).join("");
    const pr = { number: 2, title: "Large change", state: "open", draft: false, user: { login: "maintainer", type: "User" },
      changed_files: files.length, additions: 3000, deletions: 0, base: branch,
      head: { ...branch, ref: "feature", sha: head } };
    const event = join(directory, "event.json");
    writeFileSync(event, JSON.stringify({ repository: { default_branch: "main" }, pull_request: pr }));
    writeFileSync(join(directory, "fixture.diff"), diff);
    writeFileSync(join(directory, "gh"), `#!/bin/sh
case "$2" in
  */git/trees/*) printf '{"tree":[]}\\n' ;;
  */pulls/2) printf '%s\\n' '${JSON.stringify(pr)}' ;;
  */compare/${base}...${head}) cat '${directory}/fixture.diff' ;;
  */issues/2/comments*) exit 0 ;;
  */actions/runs*) printf '{"workflow_runs":[]}\\n' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    writeFileSync(join(directory, "opencode"), `#!${process.execPath}
const prompt = await Bun.stdin.text();
const data = JSON.parse(prompt.split("Untrusted input data (JSON):\\n").at(-1));
const config = await Bun.file(process.env.XDG_CONFIG_HOME + "/opencode/opencode.json").json();
const command = config.mcp.servers.pinned.command;
const snapshot = await Bun.file(command.at(-1)).json();
if (data.diff || !snapshot.diff.includes("a/third") || process.env.GH_TOKEN || command[1] !== "-i"
  || config.permissions.filter(p => p.effect === "allow").map(p => p.action).join() !== "pinned_inspect") process.exit(1);
await Bun.write("${directory}/calls", (await Bun.file("${directory}/calls").text().catch(() => "")) + "x");
console.log(JSON.stringify({ body: "Needs a fix.", reviewed_sha: "${head}", recommendation: "MERGE WITH FIXES",
  receipt: ${missing} ? undefined : snapshot.receipt, confidence: 85, critical: 0, high: 0, medium: 1 }));
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
      GITHUB_REPOSITORY: baseRequest.repo, GITHUB_RUN_ID: baseRequest.run_id, GITHUB_OUTPUT: join(directory, "outputs"),
      TASK: "review", PROFILE: "zigcraft", CONFIG_PATH: ".github/staticfish-ai.json", GITHUB_EVENT_PATH: event,
      GITHUB_EVENT_NAME: "pull_request_target", GITHUB_REF: "refs/heads/main", GITHUB_SHA: base, SHARED_SHA: head,
      GITHUB_STEP_SUMMARY: join(directory, "summary"), PROXY_BASE_URL: "https://test.invalid/v1",
      REVIEW_OBJECTS: directory, PROXY_KEY: "fixture-proxy-key", GH_TOKEN: "fixture-github-token" };
    const command = [process.execPath, "--no-env-file", cli];
    const prepared = Bun.spawnSync([...command, "prepare"], { env, stderr: "pipe" });
    expect(prepared.stderr.toString()).toBe("");
    expect(prepared.exitCode).toBe(0);
    const work = join(directory, "staticfish");
    const request = JSON.parse(readFileSync(join(work, "request.json"), "utf8"));
    expect(request.data.diff).toBe(diff);
    const inferred = Bun.spawnSync([...command, "infer"], { env, stderr: "pipe" });
    const progress = inferred.stdout.toString();
    expect(progress).toContain("Reviewing pinned PR");
    expect(readFileSync(join(directory, "calls"), "utf8")).toBe("x");
    expect(progress).not.toContain("diff --git");
    expect(progress).not.toContain("Needs a fix.");
    expect(progress).not.toContain("fixture-proxy-key");
    if (missing) {
      expect(inferred.exitCode).toBe(0);
      expect(inferred.stderr.toString()).toContain("review is incomplete");
      expect(JSON.parse(readFileSync(join(work, "result.json"), "utf8"))).toMatchObject({ incomplete: true });
    } else {
      expect(inferred.stderr.toString()).toBe("");
      expect(inferred.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(join(work, "result.json"), "utf8")))
        .toMatchObject({ body: "Needs a fix.", reviewed_sha: head, recommendation: "MERGE WITH FIXES", medium: 1 });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["pull_request_target", "workflow_dispatch"])("publishing a review after a base sync (%s)", (eventName) => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-review-reuse-"));
  try {
    const base = "b".repeat(40);
    const nextBase = "c".repeat(40);
    const nextHead = "d".repeat(40);
    const configBlob = "e".repeat(40);
    const configPath = ".github/staticfish-ai.json";
    const workflow = ".github/workflows/ci.yml";
    const config = JSON.stringify({ review_gate: 80, review_required_workflows: [workflow], review_verdict_json: true });
    const event = join(directory, "event.json");
    const fixture = join(directory, "fixture.json");
    const comments = join(directory, "comments.json");
    const output = join(directory, "outputs");
    const writes = join(directory, "writes.jsonl");
    const inference = join(directory, "inference");
    const result = join(directory, "staticfish", "result.json");
    const diff = "diff --git a/doc b/doc\n--- a/doc\n+++ b/doc\n@@ -1 +1 @@\n-old\n+new\n";
    const branch = { ref: "main", sha: base, repo: { full_name: baseRequest.repo } };
    const pr = { number: 2, title: "Doc change", body: "", state: "open", draft: false, user: { login: "maintainer", type: "User" },
      changed_files: 1, additions: 1, deletions: 1, base: branch, head: { ...branch, ref: "feature", sha: head } };
    const runFor = (id: number, target: typeof pr, conclusion: string) => ({
      id, path: workflow, status: "completed", conclusion, head_sha: target.head.sha,
      pull_requests: [{ number: target.number, head: { sha: target.head.sha }, base: { sha: target.base.sha } }],
    });
    writeFileSync(comments, "[]");
    writeFileSync(join(directory, "gh"), `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const endpoint = process.argv[3].split("?")[0];
const { pr, diff, runs } = JSON.parse(readFileSync(${JSON.stringify(fixture)}, "utf8"));
const commentsPath = ${JSON.stringify(comments)};
const comments = JSON.parse(readFileSync(commentsPath, "utf8"));
if (process.argv.includes("--input")) {
  const data = await Bun.stdin.json();
  appendFileSync(${JSON.stringify(writes)}, JSON.stringify({ endpoint, ...data }) + "\\n");
  if (data.body) {
    const existing = comments.find((comment) => endpoint.endsWith("/comments/" + comment.id));
    if (existing) existing.body = data.body;
    else comments.push({ id: comments.length + 1, user: { login: "staticfish-ai[bot]", type: "Bot" },
      performed_via_github_app: { id: 123 }, body: data.body });
    writeFileSync(commentsPath, JSON.stringify(comments));
  }
} else if (endpoint.includes("/git/trees/")) {
  console.log(JSON.stringify({ tree: [{ path: "${configPath}", sha: "${configBlob}", mode: "100644", size: ${config.length} }] }));
} else if (endpoint.endsWith("/git/blobs/${configBlob}")) {
  console.log(JSON.stringify({ content: "${Buffer.from(config).toString("base64")}" }));
} else if (endpoint.endsWith("/pulls/2")) console.log(JSON.stringify(pr));
else if (endpoint.includes("/compare/")) console.log(diff.trimEnd());
else if (endpoint.endsWith("/actions/runs")) console.log(JSON.stringify({ workflow_runs: runs }));
else if (endpoint.endsWith("/issues/2/comments")) comments.forEach((comment) => console.log(JSON.stringify(comment)));
else process.exit(1);
`, { mode: 0o700 });
    writeFileSync(join(directory, "opencode"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
const prompt = await Bun.stdin.text();
const data = JSON.parse(prompt.split("Untrusted input data (JSON):\\n").at(-1));
appendFileSync(${JSON.stringify(inference)}, "one call\\n");
const config = await Bun.file(process.env.XDG_CONFIG_HOME + "/opencode/opencode.json").json();
const {receipt} = await Bun.file(config.mcp.servers.pinned.command.at(-1)).json();
console.log(JSON.stringify({ receipt, body: "- **Reviewed Commit SHA:** \`" + data.head + "\`\\n\\nReady.",
  reviewed_sha: data.head, recommendation: "MERGE", confidence: 90, critical: 0, high: 0, medium: 0 }));
`, { mode: 0o700 });

    function start(target: typeof pr, patch: string, runs: ReturnType<typeof runFor>[], runId: string) {
      writeFileSync(fixture, JSON.stringify({ pr: target, diff: patch, runs }));
      writeFileSync(event, JSON.stringify({ repository: { default_branch: "main" },
        pull_request: eventName === "pull_request_target" ? target : undefined }));
      writeFileSync(output, "");
      return (step: string, extraEnv?: NodeJS.ProcessEnv) => {
        const response = Bun.spawnSync([process.execPath, "--no-env-file", cli, step], {
          env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
            GITHUB_REPOSITORY: baseRequest.repo, GITHUB_RUN_ID: runId, GITHUB_OUTPUT: output, GITHUB_EVENT_PATH: event,
            GITHUB_EVENT_NAME: eventName, GITHUB_REF: "refs/heads/main", GITHUB_SHA: target.base.sha, SHARED_SHA: head,
            TASK: "review", PROFILE: "zigcraft", CONFIG_PATH: configPath, PR_NUMBER: "2", HEAD_SHA: target.head.sha,
            REVIEW_OBJECTS: directory, APP_ID: "123", APP_BOT: "staticfish-ai[bot]", GITHUB_STEP_SUMMARY: join(directory, "summary"),
            PROXY_BASE_URL: "https://test.invalid/v1", PROXY_KEY: "fixture-proxy-key", ...extraEnv },
        });
        return { status: response.exitCode, log: response.stdout.toString(), error: response.stderr.toString() };
      };
    }

    const oldRun = runFor(10, pr, "success");
    let step = start(pr, diff, [oldRun], "1");
    expect(step("prepare", { FULL_REVIEW: "true" }).status).toBe(0);
    expect(JSON.parse(readFileSync(join(directory, "staticfish", "request.json"), "utf8")).full_review)
      .toBe(eventName === "workflow_dispatch");
    expect(step("prepare").status).toBe(0);
    expect(step("pending").status).toBe(0);
    const pendingWrites = readFileSync(writes, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(pendingWrites.at(-2)).toMatchObject({ context: "ai-review", state: "pending" });
    expect(pendingWrites.at(-1)).toMatchObject({ context: "ai-merge-gate", state: "pending" });
    expect(step("reuse").log).toContain("no verified matching review");
    expect(Bun.file(result).size).toBe(0);
    expect(step("infer", { PROXY_KEY: "" }).status).toBe(0);
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ incomplete: true });
    expect(step("infer").status).toBe(0);
    expect(step("plan").status).toBe(0);
    expect(step("publish").status).toBe(0);

    const synced = { ...pr, base: { ...pr.base, sha: nextBase }, head: { ...pr.head, sha: nextHead } };
    const staleBase = runFor(11, { ...synced, base: pr.base }, "success");
    step = start(synced, diff, [staleBase, oldRun], "2");
    expect(step("prepare").status).toBe(0);
    expect(step("reuse", { APP_ID: "456" }).log).toContain("no verified matching review");
    expect(step("reuse", { PROXY_KEY: "", PROXY_BASE_URL: "" }).log).toContain("skipping inference");
    expect(readFileSync(output, "utf8")).toContain("reused=true");
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ reviewed_sha: nextHead, recommendation: "MERGE" });
    expect(step("plan").status).toBe(0);
    expect(step("publish").error).toContain("did not pass the configured AI merge gate");
    let published = readFileSync(writes, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(published.at(-3).body).toContain(`Reviewed \`${nextHead}\` against \`${nextBase}\`.`);
    expect(published.at(-3).body).toContain('"recommendation": "DO NOT MERGE"');
    expect(published.at(-1)).toMatchObject({ endpoint: `repos/${baseRequest.repo}/statuses/${nextHead}`,
      context: "ai-merge-gate", state: "failure" });

    for (const conclusion of ["failure", "success"]) {
      step = start(synced, diff, [runFor(12, synced, conclusion), staleBase], "3");
      expect(step("prepare").status).toBe(0);
      expect(step("reuse").log).toContain("skipping inference");
      expect(step("plan").status).toBe(0);
      expect(step("publish").status).toBe(conclusion === "success" ? 0 : 1);
      published = readFileSync(writes, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(published.at(-1)).toMatchObject({ state: conclusion });
    }
    expect(readFileSync(inference, "utf8")).toBe("one call\n");

    step = start(synced, diff.replace("+new", "+different"), [], "4");
    expect(step("prepare").status).toBe(0);
    expect(step("reuse").log).toContain("reviewing changed patch sections incrementally");
    expect(step("infer").status).toBe(0);
    expect(readFileSync(inference, "utf8")).toBe("one call\none call\n");
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ reviewed_sha: nextHead, recommendation: "MERGE" });
    expect(step("plan").status).toBe(0);
    expect(step("publish").status).toBe(1);
    const incrementalWrites = readFileSync(writes, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(incrementalWrites.at(-3).body).toContain("Preserved previous review");
    expect(incrementalWrites.at(-3).body).toContain("staticfish:review-incremental:v2:");
    expect(incrementalWrites.at(-1)).toMatchObject({ context: "ai-merge-gate", state: "failure" });
    const beforeIncomplete = JSON.parse(readFileSync(comments, "utf8")) as { body: string }[];
    writeFileSync(result, JSON.stringify({ incomplete: true, reason: "Usage limit reached." }));
    expect(step("plan").status).toBe(0);
    expect(step("publish").status).toBe(1);
    const afterIncomplete = JSON.parse(readFileSync(comments, "utf8")) as { body: string }[];
    const failures = readFileSync(writes, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(failures.at(-2)).toMatchObject({ context: "ai-review", state: "failure" });
    expect(failures.at(-1)).toMatchObject({ context: "ai-merge-gate", state: "failure" });
    expect(afterIncomplete).toHaveLength(beforeIncomplete.length + 1);
    expect(afterIncomplete.some(({ body }) => body === beforeIncomplete.at(-1)!.body)).toBe(true);
    expect(step("reuse").log).toContain("no verified matching review");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

test("incomplete reviews cannot pass any gate or emit an approving verdict", () => {
  const request: Request = { ...baseRequest, task: "review", head,
    config: { review_gate: { min_confidence: 0, block_at: "critical" }, review_verdict_json: true } };
  const plan = validate(request, { incomplete: true, reason: "Usage limit reached." });
  expect(plan).toMatchObject({ kind: "review", passes: false, incomplete: true });
  if (plan.kind !== "review") throw new Error("Expected review");
  expect(plan.body).toContain('"recommendation": "DO NOT MERGE"');
  expect(plan.body).toContain('"incomplete": true');
  expect(reviewCacheLine(request, { incomplete: true, reason: "Usage limit reached." }, "")).toBe("");
  const omitted = { ...request, data: { ...request.data, omitted_files: 1 } };
  const modelAnswer = { body: "Ready.", reviewed_sha: head, recommendation: "MERGE", confidence: 100,
    critical: 0, high: 0, medium: 0 };
  expect(validate(omitted, modelAnswer)).toMatchObject({ kind: "review", passes: false, incomplete: true });
  expect(reviewCacheLine(omitted, modelAnswer, "")).toBe("");
});

test("reusable review is bound to the target and all code review inputs", () => {
  const base = "b".repeat(40);
  const request: Request = { ...baseRequest, task: "review", number: 2, head, base,
    data: { diff: "patch", files: { README: "base context" }, evidence: [{ run: "1" }] } };
  const review = { body: "Ready.", reviewed_sha: head, recommendation: "MERGE" as const,
    confidence: 90, critical: 0, high: 0, medium: 0 };
  const prefix = `<!-- staticfish:review:${base}:${head} -->\n`;
  const cache = reviewCacheLine(request, review, prefix + review.body);
  const comment = { id: 1, user: { type: "Bot", login: "staticfish-ai[bot]" },
    performed_via_github_app: { id: 123 }, body: prefix + cache + review.body };
  expect(findReusableReview(request, [comment], 123)).toEqual(review);
  expect(findReusableReview(request, [{ ...comment, body: prefix + review.body }], 123)).toBeUndefined();
  const invalidCache = cache.replace(/:[A-Za-z0-9+/=]+ -->/, ":e30= -->");
  expect(findReusableReview(request, [{ ...comment, body: prefix + invalidCache + review.body }], 123)).toBeUndefined();
  for (const changed of [
    { repo: "test/another-repo" }, { number: 3 }, { base_ref: "release" }, { profile: "chattybox-review" as const },
    { config: { review_gate: 90 } }, { shared_sha: base }, { overlay: "New guidance" }, { prompt_override: "New prompt" },
    { data: { ...request.data, files: { README: "changed context" } } },
    { data: { ...request.data, evidence: [{ run: "2" }] } },
  ]) {
    expect(findReusableReview({ ...request, ...changed }, [comment], 123)).toBeUndefined();
  }
});

test("incremental reuse requires a verified compatible baseline and retains only changed sections", () => {
  const base = "b".repeat(40);
  const patch = (name: string, value: string) =>
    `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+${value}\n`;
  const request: Request = { ...baseRequest, task: "review", number: 2, head, base,
    data: { diff: patch("one", "first") + patch("two", "same"), files: { README: "context" } } };
  const prior = { body: "Unresolved finding.", reviewed_sha: head, recommendation: "DO NOT MERGE" as const,
    confidence: 80, critical: 0, high: 1, medium: 0 };
  const prefix = `<!-- staticfish:review:${base}:${head} -->\n`;
  const comment = { id: 1, user: { type: "Bot", login: "staticfish-ai[bot]" },
    performed_via_github_app: { id: 123 }, body: prefix + reviewCacheLine(request, prior, prefix) };
  const current: Request = { ...request, head: "c".repeat(40),
    data: { ...request.data, diff: patch("one", "updated") + patch("two", "same") } };
  expect(findIncrementalReview(current, [comment], 123)).toEqual({ prior, diff: patch("one", "updated") });
  expect(findIncrementalReview(current, [comment], 456)).toBeUndefined();
  expect(findIncrementalReview({ ...current, shared_sha: base }, [comment], 123)).toBeUndefined();
  expect(findIncrementalReview({ ...current, data: { ...current.data, diff: patch("one", "updated") } }, [comment], 123))
    .toBeUndefined();
  expect(findIncrementalReview({ ...current, data: { ...current.data, files: { README: "changed" } } }, [comment], 123))
    .toBeUndefined();
  const plan = validate({ ...current, config: { review_gate: { min_confidence: 0, block_at: "critical" },
    review_verdict_json: true } }, { incomplete: true, reason: "Incremental.",
    prior_review: prior, incremental_review: { ...prior, body: "New finding.", reviewed_sha: current.head } });
  expect(plan).toMatchObject({ kind: "review", passes: false, incomplete: true });
  if (plan.kind !== "review") throw new Error("Expected review");
  expect(plan.body).toContain("Unresolved finding.");
  expect(plan.body).toContain("New finding.");
  expect(plan.body).toContain('"high_priority_issues": 2');
  const combined = combineIncremental(current, prior, { ...prior, body: "New finding.", reviewed_sha: current.head });
  expect(combined).toMatchObject({ recommendation: "DO NOT MERGE", high: 2, reviewed_sha: current.head });
  expect(combined.body).toContain("Unresolved finding.");
  expect(combined.body).toContain("New finding.");
  expect(validate({ ...current, config: { review_gate: 75 } }, combined)).toMatchObject({ passes: false });
  const clean = { ...prior, body: "No findings.", recommendation: "MERGE" as const, high: 0 };
  const cleanCombined = combineIncremental(current, clean,
    { ...clean, body: "Changed section is clear.", reviewed_sha: current.head });
  expect(validate({ ...current, config: { review_gate: 75 } }, cleanCombined)).toMatchObject({ passes: true });
  expect(combineIncremental(current, { ...clean, confidence: 76 },
    { ...clean, confidence: 95, reviewed_sha: current.head }).confidence).toBe(76);
  const newPrefix = `<!-- staticfish:review:${base}:${current.head} -->\n`;
  const newComment = { ...comment, body: newPrefix + reviewCacheLine(current, combined, newPrefix) };
  const next: Request = { ...current, head: "d".repeat(40),
    data: { ...current.data, diff: patch("one", "updated") + patch("two", "newer") } };
  expect(findIncrementalReview(next, [newComment], 123)).toEqual({ prior: combined, diff: patch("two", "newer") });
  const incomplete = { ...comment, id: 2, body: newPrefix + "Incomplete review." };
  expect(findIncrementalReview(next, [comment, incomplete], 123)).toBeUndefined();
  expect(findReusableReview(request, [comment, incomplete], 123)).toBeUndefined();
  const oldUpdated = { ...comment, updated_at: "2026-12-14T00:00:02Z" };
  const newerCreated = { ...incomplete, updated_at: "2026-12-14T00:00:01Z" };
  expect(findIncrementalReview(current, [oldUpdated, newerCreated], 123)).toEqual({
    prior, diff: patch("one", "updated"),
  });
  expect(findIncrementalReview(current, [oldUpdated, { ...newerCreated, updated_at: oldUpdated.updated_at }], 123))
    .toBeUndefined();
});

test("catalogue analysis checks shape, duplicates, churn, placeholders and samples", () => {
  expect(catalogue('{"a":{"message":"Hello {name}"},"b":{"message":"Before"}}',
    '{"a":{"message":"Hello {user}"},"c":{"message":"New"}}')).toMatchObject({
    added: 1, removed: 1, changed: 1, placeholderChanges: 1,
  });
  expect(() => catalogue("{}", '{"a":{},"a":{"message":"x"}}')).toThrow();
  expect(() => catalogue("{}", '{"a":{"message":false}}')).toThrow();
});

test("truncated compare responses fall back to the full diff from the pinned merge base", () => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-pinned-diff-"));
  try {
    const repo = join(directory, "repo");
    mkdirSync(repo);
    function git(...args: string[]): string {
      const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
        { cwd: repo, stderr: "pipe" });
      if (!result.success) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    }
    git("init", "--template=");
    writeFileSync(join(repo, "demo"), "original\n");
    writeFileSync(join(repo, ".env"), "secret fixture");
    writeFileSync(join(repo, "unsafe"), "-----BEGIN PRIVATE KEY-----");
    git("add", "demo", ".env", "unsafe");
    git("update-index", "--add", "--cacheinfo", "120000", git("hash-object", "-w", "demo"), "link");
    git("commit", "-m", "Common ancestor");
    const ancestor = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "demo"), "PR change one\nPR change two\n");
    git("commit", "-m", "PR change", "--", "demo");
    const pinnedHead = git("rev-parse", "HEAD");
    git("switch", "--detach", ancestor);
    writeFileSync(join(repo, "demo"), "Base branch moved\n");
    git("commit", "-am", "Base branch change");
    const base = git("rev-parse", "HEAD");

    const branch = { ref: "main", sha: base, repo: { full_name: baseRequest.repo } };
    const pr = { number: 2, title: "Test", state: "open", draft: false, user: { login: "maintainer", type: "User" },
      changed_files: 1, additions: 2, deletions: 1, base: branch,
      head: { ...branch, ref: "feature", sha: pinnedHead } };
    const event = join(directory, "event.json");
    writeFileSync(event, JSON.stringify({ repository: { default_branch: "main" }, pull_request: pr }));
    writeFileSync(join(directory, "gh"), `#!/bin/sh
case "$2" in
  */git/trees/*) printf '{"tree":[]}\\n' ;;
  */pulls/2) printf '%s\\n' '${JSON.stringify(pr)}' ;;
  */compare/*) printf 'diff --git a/demo b/demo\\n' ;;
  */actions/runs*) printf '{"workflow_runs":[]}\\n' ;;
  */issues/2/comments*) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    writeFileSync(join(directory, "git"), `#!${process.execPath}
const args = process.argv.slice(2).map((arg) =>
  arg === "https://github.com/${baseRequest.repo}.git" ? ${JSON.stringify(repo)} : arg);
const result = Bun.spawnSync([${JSON.stringify(Bun.which("git"))}, ...args],
  { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
process.exit(result.exitCode);
`, { mode: 0o700 });
    const result = Bun.spawnSync([process.execPath, "--no-env-file", cli, "prepare"], {
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
        GITHUB_REPOSITORY: baseRequest.repo, GITHUB_RUN_ID: baseRequest.run_id, GITHUB_OUTPUT: join(directory, "outputs"),
        TASK: "review", PROFILE: "zigcraft", CONFIG_PATH: ".github/staticfish-ai.json", GITHUB_EVENT_PATH: event,
        GITHUB_EVENT_NAME: "pull_request_target", GITHUB_REF: "refs/heads/main", GITHUB_SHA: base, SHARED_SHA: head,
        GH_TOKEN: "fixture-github-token" },
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    const request = JSON.parse(readFileSync(join(directory, "staticfish", "request.json"), "utf8"));
    expect(request.data.diff.trim()).toBe(git("diff", ancestor, pinnedHead));
    const snapshot = { directory: repo, base, head: pinnedHead, diff: request.data.diff, receipt: "proof" };
    const inspect = inspector(snapshot);
    expect(() => inspect({ view: "finish" })).toThrow();
    expect(inspect({ view: "inventory" }).rows).toMatchObject([{ file: "demo" }]);
    expect(() => inspect({ view: "finish" })).toThrow();
    expect(inspect({ view: "history" }).text).toContain("PR change");
    expect(inspect({ view: "head", path: "demo" }).text).toContain("PR change one");
    expect(inspect({ view: "base", path: "demo" }).text).toContain("Base branch moved");
    for (const path of ["link", ".env", "unsafe", "../demo", "/etc/passwd", "HEAD:demo", ".git/config"]) {
      expect(() => inspect({ view: "head", path })).toThrow();
    }
    expect(inspect({ view: "patch", id: 0 }).text).toContain("+PR change two");
    expect(inspect({ view: "finish" })).toEqual({ receipt: "proof" });
    const file = join(directory, "snapshot.json");
    writeFileSync(file, JSON.stringify(snapshot));
    const calls = ["inventory", "patch", "finish"].map((view, id) => JSON.stringify({
      jsonrpc: "2.0", id, method: "tools/call", params: { name: "inspect", arguments: { view, id: 0 } },
    }));
    const server = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../scripts/review-tools.ts"), file],
      { env: { PATH: "/usr/bin:/bin" }, stdin: Buffer.from(calls.join("\n") + "\n") });
    expect(server.stderr.toString()).toBe("");
    expect(server.exitCode).toBe(0);
    expect(server.stdout.toString()).toContain("proof");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("machine-readable verdict is opt-in and uses the validated fields without enabling the gate", () => {
  const request: Request = { ...baseRequest, task: "review", head };
  const review = { body: "A fix is needed.\n", reviewed_sha: head, confidence: 78,
    recommendation: "MERGE WITH FIXES", critical: 0, high: 0, medium: 1 };
  expect(validate(request, review)).toMatchObject({ body: review.body, gate: false });
  expect(validate({ ...request, config: { review_gate: 80, review_verdict_json: false } }, review))
    .toMatchObject({ body: review.body, gate: true, passes: false });

  const enabled = { ...request, config: { review_verdict_json: true } };
  const verdict = { reviewed_sha: head, critical_issues: 0, high_priority_issues: 0,
    medium_priority_issues: 1, overall_confidence_score: 78, recommendation: "MERGE WITH FIXES" };
  const body = `A fix is needed.\n\n## Machine Readable Verdict\n\n\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\``;
  expect(validate(enabled, review)).toMatchObject({ body, gate: false, passes: false });
  expect(validate({ ...enabled, task: "shadow" }, review)).toMatchObject({ body });
  expect(() => validate(enabled, { ...review, reviewed_sha: "b".repeat(40) })).toThrow("pinned head");
});

test("duplicate response keys fail, including escaped and nested keys", () => {
  expect(() => loadJson('{"confidence":100,"confidence":20}')).toThrow("Duplicate JSON keys");
  expect(() => loadJson('{"result":{"a":1,"\\u0061":2}}')).toThrow("Duplicate JSON keys");
  expect(loadJson('[{"a":1},{"a":2}]')).toEqual([{ a: 1 }, { a: 2 }]);
});

test("GitHub pagination reads JSON records without --slurp", () => {
  expect(parsePages('{"id":1,"body":"line one\\nline two"}\n{"id":2}\n'))
    .toEqual([{ id: 1, body: "line one\nline two" }, { id: 2 }]);
  expect(parsePages("")).toEqual([]);
});

test("catalog modes preserve existing keys and placeholders", () => {
  const english = { welcome: "Hello {name}", nested: { count: "{count} visits" } };
  const before = { welcome: "Bonjour {name}" };
  const after = { ...before, nested: { count: "{count} visites" } };
  expect(changedCatalog(before, english, after, "i18n-missing")).toBe(true);
  expect(() => changedCatalog(before, english, { ...after, welcome: "Salut {name}" }, "i18n-missing"))
    .toThrow("existing translation");
  expect(() => changedCatalog(before, english, after, "i18n-quality")).toThrow("catalog structure");
  expect(() => changedCatalog(before, english, { welcome: "Salut {other}" }, "i18n-quality")).toThrow("placeholders");
});

test("catalog proposals preserve keys that match JavaScript Object properties", () => {
  const before = { ["__proto__"]: "Bonjour" };
  const source = { ["__proto__"]: "Hello", constructor: "Constructor" };
  const path = "locales/fr.json";
  const request: Request = { ...baseRequest, task: "i18n-missing", data: { catalogs: { [path]: { before, source } } } };
  const plan = validate(request, { body: "Added translation.", catalogs: {
    [path]: { ...before, constructor: "Constructeur" },
  } });
  expect(plan.kind).toBe("patch");
  if (plan.kind !== "patch") throw new Error("Expected a patch");
  expect(loadJson(plan.changes[path]!)).toEqual({ ...before, constructor: "Constructeur" });
});

test.each(["i18n-missing", "i18n-quality"] as const)(
  "large %s catalogs are batched, revalidated and merged atomically", (mode) => {
    const directory = mkdtempSync(join(tmpdir(), "staticfish-large-catalog-"));
    try {
      const path = "locales/fr.json";
      const sourcePath = "locales/en.json";
      const sourceStrings = Object.fromEntries(Array.from({ length: 3200 }, (_, i) =>
        [`key${String(i).padStart(4, "0")}`, `Hello {name} ${"é".repeat(45)} ${i}`]));
      const source = { nested: sourceStrings, metadata: { version: 2 }, empty: { welcome: "Hi {name}" } };
      const before = { nested: mode === "i18n-quality"
        ? Object.fromEntries(Object.keys(sourceStrings).map((key) => [key, "Old {name}"]))
        : { key0000: "Déjà {name}" }, metadata: { version: 1 }, empty: {} };
      expect(byteCount(JSON.stringify(source))).toBeGreaterThan(240_000);
      const config = JSON.stringify({ catalogs: { [path]: sourcePath } });
      const blobs = { ["b".repeat(40)]: config, ["c".repeat(40)]: JSON.stringify(before),
        ["d".repeat(40)]: JSON.stringify(source) };
      const entries = [
        { path: ".github/staticfish-ai.json", sha: "b".repeat(40), size: byteCount(config), mode: "100644" },
        { path, sha: "c".repeat(40), size: byteCount(JSON.stringify(before)), mode: "100644" },
        { path: sourcePath, sha: "d".repeat(40), size: byteCount(JSON.stringify(source)), mode: "100644" },
      ];
      writeFileSync(join(directory, "blobs.json"), JSON.stringify(blobs));
      writeFileSync(join(directory, "event.json"), JSON.stringify({ repository: { default_branch: "main" } }));
      writeFileSync(join(directory, "gh"), `#!${process.execPath}
const endpoint = process.argv[3];
if (endpoint.includes("/git/trees/")) console.log(JSON.stringify({ tree: ${JSON.stringify(entries)} }));
else if (endpoint.includes("/git/blobs/")) {
  const blobs = await Bun.file(${JSON.stringify(join(directory, "blobs.json"))}).json();
  const content = blobs[endpoint.split("/").at(-1)];
  if (!content) process.exit(1);
  console.log(JSON.stringify({ content: Buffer.from(content).toString("base64") }));
} else process.exit(1);
`, { mode: 0o700 });
      writeFileSync(join(directory, "opencode"), `#!${process.execPath}
const prompt = await Bun.stdin.text();
if (Buffer.byteLength(prompt) > 240000) process.exit(1);
const counter = ${JSON.stringify(join(directory, "counter"))};
const count = (await Bun.file(counter).exists() ? Number(await Bun.file(counter).text()) : 0) + 1;
await Bun.write(counter, String(count));
if (await Bun.file(${JSON.stringify(join(directory, "fail"))}).exists() && count === 2) process.exit(1);
const data = JSON.parse(prompt.split("Untrusted input data (JSON):\\n").at(-1));
const [path, pair] = Object.entries(data.catalogs)[0];
const translate = (value) => Object.fromEntries(Object.entries(value).map(([key, item]) =>
  [key, typeof item === "string" ? "Traduit " + item : translate(item)]));
const updated = translate(${mode === "i18n-missing" ? "pair.source" : "pair.before"});
console.log(JSON.stringify({ body: "Translated.", catalogs: { [path]: updated } }));
`, { mode: 0o700 });
      const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
        GITHUB_REPOSITORY: baseRequest.repo, GITHUB_RUN_ID: baseRequest.run_id, GITHUB_OUTPUT: join(directory, "outputs"),
        TASK: mode, PROFILE: "zigcraft", CONFIG_PATH: ".github/staticfish-ai.json",
        GITHUB_EVENT_PATH: join(directory, "event.json"), GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main", GITHUB_SHA: head, SHARED_SHA: head,
        GITHUB_STEP_SUMMARY: join(directory, "summary"), PROXY_BASE_URL: "https://test.invalid/v1",
        PROXY_KEY: "fixture-proxy-key" };
      const command = [process.execPath, "--no-env-file", cli];
      const prepared = Bun.spawnSync([...command, "prepare"], { env, stderr: "pipe" });
      expect(prepared.stderr.toString()).toBe("");
      expect(prepared.exitCode).toBe(0);
      const work = join(directory, "staticfish");
      const request = requestSchema.parse(loadJson(readFileSync(join(work, "request.json"), "utf8")));
      const batches = catalogBatches(request);
      expect(batches.length).toBeGreaterThan(2);
      expect(catalogBatches(request)).toEqual(batches);
      for (const batch of batches) expect(byteCount(promptFor(batch))).toBeLessThanOrEqual(240_000);
      const inferred = Bun.spawnSync([...command, "infer"], { env, stderr: "pipe" });
      expect(inferred.stderr.toString()).toBe("");
      expect(inferred.exitCode).toBe(0);
      const result = loadJson(readFileSync(join(work, "result.json"), "utf8")) as { catalog_batches: unknown[] };
      expect(result.catalog_batches.length).toBe(batches.length);
      expect(() => validate(request, { catalog_batches: result.catalog_batches.slice(1) })).toThrow("Incomplete");
      const plan = validate(request, result);
      expect(plan.kind).toBe("patch");
      if (plan.kind !== "patch") throw new Error("Expected a patch");
      const updated = loadJson(plan.changes[path]!) as typeof before;
      expect(updated.metadata).toEqual(before.metadata);
      expect(updated.nested.key0000).toBe(mode === "i18n-missing" ? "Déjà {name}" : "Traduit Old {name}");
      expect(updated.nested.key3199).toContain("{name}");
      expect(updated.empty).toEqual(mode === "i18n-missing" ? { welcome: "Traduit Hi {name}" } : {});

      // A later failed run must not leave a previous, potentially publishable result behind.
      writeFileSync(join(directory, "counter"), "0");
      writeFileSync(join(directory, "fail"), "");
      const failed = Bun.spawnSync([...command, "infer"], { env, stderr: "pipe" });
      expect(failed.exitCode).toBe(1);
      expect(Bun.file(join(work, "result.json")).size).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

test("catalog batches reject out-of-scope changes, placeholder damage and oversized entries", () => {
  const request: Request = { ...baseRequest, task: "i18n-missing", data: { catalog_batched: true,
    catalogs: { "fr.json": { before: {}, source: { a: "Hello {name}", b: "Welcome" } } } } };
  expect(() => validate(request, { catalog_batches: [{ body: "Bad", catalogs: { "fr.json": { a: "Hi {other}" } } }] }))
    .toThrow("placeholders");
  expect(() => validate(request, { catalog_batches: [{ body: "Bad", catalogs: { "fr.json": { extra: "Extra" } } }] }))
    .toThrow("source key");
  expect(() => validate(request, { skip: true })).toThrow("batch results");
  const oversized: Request = { ...request, data: { ...request.data,
    catalogs: { "fr.json": { before: {}, source: { huge: "x".repeat(60_001) } } } } };
  expect(() => catalogBatches(oversized)).toThrow("too large");
});

test("batches isolate paths and preserve special keys and conflicting metadata", () => {
  const source = JSON.parse(`{"__proto__":{"message":"Hello {name}"},"blocked":{"message":"Hi"},"a":"${"a".repeat(35_000)}","z":"${"z".repeat(35_000)}"}`);
  const before = JSON.parse('{"__proto__":{},"blocked":"keep"}');
  const request: Request = { ...baseRequest, task: "i18n-missing",
    data: { catalog_batched: true, catalogs: { "fr.json": { before, source } } } };
  const batches = catalogBatches(request);
  expect(batches.length).toBe(2);
  expect(JSON.stringify(batches)).not.toContain('"blocked"');
  const results = batches.map((batch) => {
    const partial = batch.data.catalogs!["fr.json"]!.source;
    return { body: "Translated", catalogs: { "fr.json": partial } };
  });
  const plan = validate(request, { catalog_batches: results });
  expect(plan.kind).toBe("patch");
  if (plan.kind !== "patch") throw new Error("Expected a patch");
  const updated = loadJson(plan.changes["fr.json"]!) as Record<string, unknown>;
  expect(updated["__proto__"]).toEqual({ message: "Hello {name}" });
  expect(updated.blocked).toBe("keep");
  expect(Object.hasOwn(updated, "__proto__")).toBe(true);
  const first = batches[0]!.data.catalogs!["fr.json"]!.source;
  expect(() => validate(request, { catalog_batches: [
    { body: "Out of scope", catalogs: { "fr.json": { ...(first as object), z: source.z } } }, results[1],
  ] })).toThrow("source key");
});

test("path rules protect workflows and instructions", () => {
  for (const path of [".github/workflows/ci.yml", "src/../README.md", "src/AGENTS.md", "/etc/passwd"]) {
    expect(() => checkedPath(path, true)).toThrow();
  }
  expect(checkedPath("src/docs/public.md", true)).toBe("src/docs/public.md");
});

test("slash edits are one file and one hunk by default", () => {
  const original = Array.from({ length: 20 }, (_, index) => `line ${index}\n`);
  const request: Request = {
    ...baseRequest, task: "slash", edit_path: "docs/example.md", comment_id: 9, data: { file: original.join("") },
  };
  const changed = original.slice();
  changed[1] = "one edit\n";
  const result = { body: "Changed one line.", content: changed.join("") };
  const plan = validate(request, result);
  expect(plan.kind === "patch" && Object.keys(plan.changes)).toEqual(["docs/example.md"]);
  changed[19] = "another edit\n";
  expect(() => validate(request, { ...result, content: changed.join("") })).toThrow("number of hunks");
});

test("smoke invokes OpenCode with the pinned profile, isolated config, and no GitHub credentials", () => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-test-"));
  try {
    const work = join(directory, "staticfish");
    mkdirSync(work);
    writeFileSync(join(work, "request.json"), JSON.stringify(baseRequest));
    writeFileSync(join(directory, "opencode"), `#!/bin/sh
test -n "$PROXY_KEY" && test -z "$GH_TOKEN" && test -z "$APP_PRIVATE_KEY" || exit 1
test -f "$XDG_CONFIG_HOME/opencode/opencode.json" || exit 1
test "$4" = --model && test "$5" = zigcraft/gpt-6.2-sol || exit 1
read -r prompt
test "$prompt" = 'Reply with exactly STATICFISH_PROXY_OK' || exit 1
printf 'STATICFISH_PROXY_OK\\n'
`, { mode: 0o700 });
    const summary = join(directory, "summary");
    const result = Bun.spawnSync([process.execPath, "--no-env-file", cli, "infer"], {
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
        GITHUB_STEP_SUMMARY: summary, PROXY_BASE_URL: "https://test.invalid/v1", PROXY_KEY: "fixture-proxy-key",
        GH_TOKEN: "fixture-github-token", APP_PRIVATE_KEY: "fixture-app-key" },
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(readFileSync(summary, "utf8")).toContain("zigcraft/gpt-6.2-sol");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("slash edit publication planning rejects a stale base and requests only the permissions it needs", () => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-plan-"));
  try {
    const work = join(directory, "staticfish");
    const output = join(directory, "outputs");
    const comment = "/staticfish edit docs/example.md Change the greeting";
    const request: Request = {
      ...baseRequest, task: "slash", number: 4, comment_id: 5, actor: "maintainer",
      comment_digest: digest(comment), edit_path: "docs/example.md", data: { file: "Hello!\n" },
    };
    mkdirSync(work);
    writeFileSync(join(work, "request.json"), JSON.stringify(request));
    writeFileSync(join(work, "result.json"), JSON.stringify({ body: "Changed greeting.", content: "Hi!\n" }));
    writeFileSync(join(directory, "gh"), `#!/bin/sh
case "$2" in
  */git/ref/heads/main) printf '{"object":{"sha":"%s"}}\\n' "$FIXTURE_HEAD" ;;
  */collaborators/maintainer/permission) printf '{"permission":"write"}\\n' ;;
  */issues/comments/5) printf '%s\\n' '${JSON.stringify({ user: { login: "maintainer" }, body: comment })}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
      GITHUB_REPOSITORY: request.repo, GITHUB_RUN_ID: request.run_id, GITHUB_OUTPUT: output };
    const command = [process.execPath, "--no-env-file", cli, "plan"];
    const stale = Bun.spawnSync(command, { env: { ...env, FIXTURE_HEAD: "b".repeat(40) }, stderr: "pipe" });
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr.toString()).toContain("Default branch advanced");
    expect(Bun.file(output).size).toBe(0);
    const current = Bun.spawnSync(command, { env: { ...env, FIXTURE_HEAD: head }, stderr: "pipe" });
    expect(current.stderr.toString()).toBe("");
    expect(current.exitCode).toBe(0);
    expect(readFileSync(output, "utf8")).toBe("write=true\nissues=read\npulls=write\ncontents=write\nstatuses=\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["workflow_dispatch", "pull_request_target"])("default-branch %s can opt into another PR target", (eventName) => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-pr-prepare-"));
  try {
    const event = join(directory, "event.json");
    const output = join(directory, "outputs");
    const branch = { ref: "release/next", sha: "b".repeat(40), repo: { full_name: baseRequest.repo } };
    const pr = { number: 2, title: "Test", state: "open", draft: false, user: { login: "maintainer", type: "User" },
      changed_files: 1, additions: 0, deletions: 0,
      head: { ...branch, ref: "feature", sha: head }, base: branch };
    const automatic = eventName === "pull_request_target";
    writeFileSync(event, JSON.stringify({ repository: { default_branch: "main" },
      pull_request: automatic ? pr : undefined }));
    writeFileSync(join(directory, "gh"), `#!/bin/sh
case "$2" in
  */git/trees/*) printf '{"tree":[]}\\n' ;;
  */pulls/2) printf '%s\\n' '${JSON.stringify(pr)}' ;;
  */compare/*) printf 'diff --git a/old b/new\\n' ;;
  */actions/runs*) printf '%s\\n' '{"workflow_runs":[{"id":123,"name":"CI","status":"completed","conclusion":"success","head_sha":"${head}"},{"id":456,"head_sha":"${branch.sha}"}]}' ;;
  */issues/2/comments*) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
      GITHUB_REPOSITORY: baseRequest.repo, GITHUB_RUN_ID: baseRequest.run_id, GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: join(directory, "summary"),
      TASK: automatic ? "review" : "evidence", PROFILE: "zigcraft", CONFIG_PATH: ".github/staticfish-ai.json",
      GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: event, GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: head, SHARED_SHA: head, PR_NUMBER: "2", HEAD_SHA: head };
    const command = [process.execPath, "--no-env-file", cli, "prepare"];
    const disabled = Bun.spawnSync(command, { env: { ...env, REVIEW_ALL_BASE_BRANCHES: "false" }, stderr: "pipe" });
    expect(disabled.stderr.toString()).toBe("");
    expect(disabled.exitCode).toBe(0);
    expect(Bun.file(output).size).toBe(0);
    const enabled = Bun.spawnSync(command, { env: { ...env, REVIEW_ALL_BASE_BRANCHES: "true" }, stderr: "pipe" });
    expect(enabled.stderr.toString()).toBe("");
    expect(enabled.exitCode).toBe(0);
    if (!automatic) {
      expect(Bun.file(output).size).toBe(0);
      const summary = readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
      expect(summary).toContain(`Exact PR head: \`${head}\``);
      expect(summary).toContain('"run":123');
      expect(summary).not.toContain('"run":456');
      return;
    }
    expect(readFileSync(output, "utf8")).toBe("ready=true\n");
    const request = JSON.parse(readFileSync(join(directory, "staticfish", "request.json"), "utf8"));
    expect(request).toMatchObject({ base_ref: branch.ref, base: branch.sha, default: "main", head });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([undefined, "release/next"])("advisory PR publication checks the target (%s)", (baseRef) => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-pr-plan-"));
  try {
    const work = join(directory, "staticfish");
    const output = join(directory, "outputs");
    const request: Request = { ...baseRequest, task: "review", number: 2, base: head, head, base_ref: baseRef };
    mkdirSync(work);
    writeFileSync(join(work, "request.json"), JSON.stringify(request));
    writeFileSync(join(work, "result.json"), JSON.stringify({ body: "Ready.", reviewed_sha: head,
      recommendation: "MERGE", confidence: 90, critical: 0, high: 0, medium: 0 }));
    const pr = { state: "open", draft: false, head: { sha: head, repo: { full_name: request.repo } },
      base: { ref: baseRef ?? request.default, sha: head, repo: { full_name: request.repo } } };
    writeFileSync(join(directory, "gh"), `#!/bin/sh
test "$2" = repos/test/staticfish/pulls/2 || exit 1
printf '%s\\n' '${JSON.stringify(pr)}'
`, { mode: 0o700 });
    const result = Bun.spawnSync([process.execPath, "--no-env-file", cli, "plan"], {
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
        GITHUB_REPOSITORY: request.repo, GITHUB_RUN_ID: request.run_id, GITHUB_OUTPUT: output },
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(readFileSync(output, "utf8")).toBe("write=true\nissues=\npulls=write\ncontents=\nstatuses=\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("catalog triage filters out unknown labels, preserves populated families, and stacks topics", () => {
  const catalog = {
    type: { bug: "", enhancement: "" },
    area: { network: "", observability: "" },
    effort: { small: "", large: "" },
    topics: { proxmox: "", pfsense: "", tailscale: "" },
  };
  const request: Request = { ...baseRequest, task: "triage", data: { label_catalog: catalog } };
  const decision = { body: "", labels: ["bug", "network", "observability", "small", "proxmox", "pfsense", "wontfix"] };
  const plan = validate(request, decision);
  expect(plan).toEqual({ kind: "triage", body: "", labels: ["bug", "small", "proxmox", "pfsense"] });
  if (plan.kind !== "triage") throw new Error("Expected triage plan");
  expect(triageLabels(catalog, plan.labels, ["enhancement", "proxmox"])).toEqual(["small", "pfsense"]);
  expect(validate(request, { body: "", labels: ["wontfix"] })).toEqual({ kind: "skip" });
});

test("review excludes sensitive renames, private keys and ambiguous binaries but keeps image metadata", () => {
  const normal = "diff --git a/file.yml b/file.yml\n@@ -1 +1 @@\n-old\n+new\n";
  const diff = normal
    + "diff --git a/.env b/demo.txt\n@@ -1 +1 @@\n-old\n+new\n"
    + "diff --git a/id.txt b/id.txt\n@@ -0,0 +1 @@\n+-----BEGIN PRIVATE KEY-----\n"
    + "diff --git a/image.png b/image.png\nBinary files differ\n";
  expect(filterDiff(diff)).toEqual({ diff: normal, omitted_files: 3 });
  const image = "diff --git a/a.ico b/a.ico\nindex 1234567..1234568\nBinary files a/a.ico and b/a.ico differ\n";
  expect(filterDiff(image)).toEqual({ diff: image, omitted_files: 0 });
  expect(filterDiff(image.replaceAll(".ico", ".exe")).omitted_files).toBe(1);
  const plan = validate({ ...baseRequest, task: "review", head, data: filterDiff(image),
    config: { review_verdict_json: true } }, { reviewed_sha: head, body: "Metadata reviewed.", confidence: 90,
    recommendation: "MERGE", critical: 0, high: 0, medium: 0 });
  expect(plan).toMatchObject({ passes: true });
  if (plan.kind !== "review") throw new Error("Expected review");
  expect(plan.body).toMatch(/metadata only; visual contents were not inspected\.\n\n## Machine Readable Verdict[\s\S]+```$/);
});

test("triage adds only available labels against the live issue and rejects changed issue text", () => {
  const directory = mkdtempSync(join(tmpdir(), "staticfish-triage-publish-"));
  try {
    const work = join(directory, "staticfish");
    mkdirSync(work);
    const request: Request = { ...baseRequest, task: "triage", number: 2, issue_digest: digest('["Disk move",""]'),
      data: { label_catalog: { type: { maintenance: "", bug: "" }, topics: { proxmox: "", pfsense: "", absent: "" } } } };
    writeFileSync(join(work, "request.json"), JSON.stringify(request));
    writeFileSync(join(work, "result.json"), JSON.stringify({ body: "", labels: ["maintenance", "pfsense", "absent"] }));
    writeFileSync(join(directory, "gh"), `#!/bin/sh
case "$2" in
  */issues/2) printf '{"number":2,"title":"%s","state":"open","labels":[{"name":"bug"},{"name":"proxmox"}]}\\n' "$ISSUE_TITLE" ;;
  */labels/pfsense) printf '{"name":"pfsense"}\\n' ;;
  */labels/absent) echo 'HTTP 404' >&2; echo '(HTTP 404)' >&2; exit 1 ;;
  */issues/2/labels) cat >> "$WRITES" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const writes = join(directory, "writes");
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
      GITHUB_REPOSITORY: request.repo, GITHUB_RUN_ID: request.run_id,
      APP_BOT: "staticfish-ai[bot]", WRITES: writes };
    const publish = (title: string) => Bun.spawnSync([process.execPath, "--no-env-file", cli, "publish"], {
      env: { ...env, ISSUE_TITLE: title }, stderr: "pipe",
    });
    expect(publish("Changed title").stderr.toString()).toContain("Issue text changed");
    expect(Bun.file(writes).size).toBe(0);
    expect(publish("Disk move").exitCode).toBe(0);
    expect(JSON.parse(readFileSync(writes, "utf8"))).toEqual({ labels: ["pfsense"] });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
