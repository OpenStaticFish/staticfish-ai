import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request } from "../scripts/contracts";
import { parsePages } from "../scripts/github";
import { promptFor } from "../scripts/infer";
import { checkedPath, digest, loadJson } from "../scripts/runtime";
import { changedCatalog, validate } from "../scripts/validate";

const head = "a".repeat(40);
const baseRequest: Request = {
  task: "smoke", profile: "zigcraft", custom_model: "", repo: "test/staticfish", default: "main",
  revision: head, shared_sha: head, run_id: "1", config: {}, config_blob: null, data: {},
};
const cli = join(import.meta.dir, "../scripts/staticfish.ts");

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

test("review gate stays bound to the exact head and validates the verdict", () => {
  const request: Request = { ...baseRequest, task: "review", head, config: { review_gate: 80 } };
  const review = { body: "Ready.", reviewed_sha: head, confidence: 80,
    recommendation: "MERGE", critical: 0, high: 0, medium: 0 };
  expect(validate(request, review)).toMatchObject({ passes: true });
  expect(validate(request, { ...review, confidence: 79 })).toMatchObject({ passes: false });
  expect(validate(request, { ...review, medium: 1 })).toMatchObject({ passes: false });
  expect(() => validate(request, { ...review, reviewed_sha: "b".repeat(40) })).toThrow("pinned head");
  expect(() => validate(request, { ...review, confidence: "100" })).toThrow("Invalid review verdict");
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
    const pr = { number: 2, title: "Test", state: "open", draft: false, user: { login: "maintainer" },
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
  */issues/2/comments*) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: directory,
      GITHUB_REPOSITORY: baseRequest.repo, GITHUB_RUN_ID: baseRequest.run_id, GITHUB_OUTPUT: output,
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
      base: { ref: baseRef ?? request.default, sha: head } };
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
