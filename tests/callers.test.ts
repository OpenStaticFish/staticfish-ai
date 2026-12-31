import { expect, test } from "bun:test";
import verifier from "../.github/workflows/verify.yml";
import { GitHub } from "../scripts/github";
import type { Request } from "../scripts/contracts";
import { catalogPairs, promptPaths } from "../scripts/prepare";
import { validate } from "../scripts/validate";
import { verified } from "../scripts/verify";

const head = "a".repeat(40);
const base = "b".repeat(40);
const blob = "c".repeat(40);
const request: Request = {
  task: "review", profile: "custom", custom_model: "shared", repo: "owner/repo", default: "main",
  revision: base, shared_sha: base, run_id: "7", config: {}, config_blob: blob, data: {}, head,
};

test("shadow uses review Markdown unless explicitly configured, without doubling existing overlays", () => {
  const path = ".github/staticfish/review.md";
  const tree = new Map([[path, { path, sha: blob, size: 42, mode: "100644" }]]);
  expect(promptPaths({ ...request, task: "shadow" }, tree).override).toBe(path);
  expect(promptPaths({ ...request, config: { prompts: { review: path } } }, tree))
    .toEqual({ overlay: path, override: undefined });
  expect(promptPaths({ ...request, config: { prompt_overrides: { review: "custom.md" } } }, tree).override)
    .toBe("custom.md");
  expect(promptPaths(request, new Map()).override).toBeUndefined();
});

test("locale expansion scopes dashboard and docs together and rejects ambiguous or unauthorized targets", () => {
  const config = { locales: ["fr", "pt-BR"], catalogs: {
    "dashboard/{locale}.json": "dashboard/en.json", "docs/{locale}/code.json": "docs/en/code.json",
  } };
  expect(catalogPairs(config, "pt-BR")).toEqual([
    ["dashboard/pt-BR.json", "dashboard/en.json"], ["docs/pt-BR/code.json", "docs/en/code.json"],
  ]);
  for (const locale of ["", "../fr", "en", "de"]) expect(() => catalogPairs(config, locale)).toThrow();
  expect(() => catalogPairs({ ...config, catalogs: {
    "{locale}/fr.json": "en.json", "fr/{locale}.json": "en.json",
  } }, "fr")).toThrow("Duplicate");
  expect(catalogPairs({ catalogs: { "fr.json": "en.json" } }, "")).toEqual([["fr.json", "en.json"]]);
  const plan = validate({ ...request, task: "i18n-missing", locale: "fr", data: {
    catalog_batched: true, catalogs: { "fr.json": { before: {}, source: { greeting: "Hi" } } },
  } }, { catalog_batches: [{ body: "Added greeting", catalogs: { "fr.json": { greeting: "Salut" } } }] });
  expect(plan).toMatchObject({ kind: "patch", key: `fr-${base}` });
});

test("verification accepts a runner label without requiring existing callers to set one", () => {
  const { runner } = verifier.on.workflow_call.inputs;
  expect(runner).toMatchObject({ type: "string", default: "ubuntu-24.04" });
  expect(runner.required).not.toBe(true);
  expect(verifier.jobs.verify["runs-on"]).toBe("${{ inputs.runner }}");
});

const target = { head, base, blob, bot: 42, number: 3, workflow: ".github/workflows/review.yml",
  gate: { min_confidence: 60, block_at: "high" as const } };

class Fixture extends GitHub {
  status = { context: "ai-merge-gate", creator: { id: 42 }, state: "success",
    target_url: `https://github.com/${this.repo}/actions/runs/7` };
  run = { path: target.workflow, status: "completed", conclusion: "success", event: "workflow_dispatch" };
  branch = { sha: base, repo: { full_name: this.repo } };
  verdict = { reviewed_sha: head, recommendation: "MERGE WITH FIXES", confidence: 60, critical: 0, high: 0, medium: 1 };
  override get<T>(path: string): T {
    if (path === "/actions/runs/7") return this.run as T;
    if (path === "/pulls/3") return { state: "open", base: this.branch, head: { ...this.branch, sha: head } } as T;
    throw new Error(path);
  }
  override list<T>(path: string): T[] {
    if (path.startsWith("/commits/")) return [this.status, { ...this.status, creator: { id: 42 }, state: "success" }] as T[];
    const plan = validate({ ...request, config: { review_verdict_json: true } }, { ...this.verdict, body: "Review" });
    if (plan.kind !== "review") throw new Error("Expected review");
    return [{ user: { id: 42 }, body: `<!-- staticfish:review:${base}:${head} -->\n`
      + `<!-- staticfish:run:7:3:${blob} -->\n${plan.body}` }] as T[];
  }
}

test("gate checks exact PR, revision, policy, App, run and severity even with a successful status", () => {
  const api = new Fixture(request.repo);
  expect(verified(api, target)).toBe(true);
  for (const mismatch of [{ base: head }, { head: base }, { number: 4 }, { blob: base }]) {
    expect(verified(api, { ...target, ...mismatch })).toBe(false);
  }
  api.verdict.high = 1;
  expect(() => verified(api, target)).toThrow("configured gate");
  api.verdict.high = 0;
  api.branch.sha = head;
  expect(() => verified(api, target)).toThrow("PR changed");
  api.run.conclusion = "failure";
  expect(() => verified(api, target)).toThrow("review failed");
  api.run.path = ".github/workflows/other.yml";
  expect(() => verified(api, target)).toThrow("Unexpected review workflow");
  api.status.creator.id = 77;
  expect(() => verified(api, target)).toThrow("Untrusted");
  api.status.state = "pending";
  expect(verified(api, target)).toBe(false);
});
