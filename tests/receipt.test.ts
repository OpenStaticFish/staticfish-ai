import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Request } from "../scripts/contracts";
import { GitHub } from "../scripts/github";
import { completed, identity, receipt } from "../scripts/receipt";
import { squash } from "../scripts/squash";
import { validate } from "../scripts/validate";
import { approved } from "../scripts/verify";

const base = "b".repeat(40);
const head = "a".repeat(40);
const shared = "org/ai";
const workflow = ".github/workflows/review.yml";
const r = {
  repo: "org/test", default: "main", revision: base, shared_sha: "d".repeat(40), run_id: "8",
  task: "review", profile: "custom", custom_model: "model", number: 2, base, head, base_ref: "main",
  config_blob: "c".repeat(40), data: {}, config: { review_verdict_json: true,
    review_gate: { min_confidence: 0, block_at: "high" } },
} satisfies Request;
const settings = { BOT_ID: "42", REVIEW_WORKFLOW: workflow, SHARED_REPOSITORY: shared };
const saved = Object.fromEntries(Object.keys(settings).map(k => [k, process.env[k]]));
beforeEach(() => { Object.assign(process.env, settings); });
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

class Api extends GitHub {
  constructor() { super(r.repo); }
  run = { path: workflow, run_attempt: 1, status: "completed", conclusion: "success",
    event: "pull_request_target", head_sha: base, referenced_workflows: [
      { path: `${shared}/.github/workflows/run.yml@refs/heads/main`, sha: r.shared_sha },
    ] };
  pr = { state: "open", base: { sha: base, ref: "main", repo: { full_name: r.repo } },
    head: { sha: head, repo: { full_name: r.repo } }, mergeable_state: "clean", mergeable: true,
    merge_commit_sha: "1".repeat(40) };
  ci = { id: 9, run_attempt: 1, status: "completed", conclusion: "success", event: "pull_request",
    head_sha: head, pull_requests: [{ number: 2, head: { sha: head }, base: { sha: base } }] };
  branch = { protected: true };
  reports: { user: { id: number }; body: string }[] = [];
  statuses: { context: string; description: string; state: string; creator: { id: number }; target_url: string }[] = [];
  writes: unknown[] = [];
  change = () => {};
  publish(high = 0, critical = 0) {
    const plan = validate(r, { body: "Review", reviewed_sha: head, recommendation: "DO NOT MERGE",
      confidence: 0, high, medium: 12, critical });
    if (plan.kind !== "review") throw Error();
    const body = `<!-- staticfish:review:${base}:${head} -->\n<!-- staticfish:run:8:2:${r.config_blob} -->\n${plan.body}`;
    this.reports.push({ user: { id: 42 }, body });
    this.statuses.unshift({ context: "ai-review", description: receipt(r, body, "1"), state: "success",
      creator: { id: 42 }, target_url: `https://github.com/${r.repo}/actions/runs/8` });
    return this;
  }
  override list<T>(path: string): T[] {
    if (path.includes("/statuses")) return this.statuses as T[];
    if (path.includes("/comments")) return this.reports as T[];
    throw Error(path);
  }
  override get<T>(path: string): T {
    if (path === "/actions/runs/8/attempts/1") return this.run as T;
    if (path === "/actions/runs/9") return this.ci as T;
    if (path.startsWith("/actions/runs?")) return { workflow_runs: [{ ...this.ci, path: "tests.yml" }] } as T;
    if (path === "/branches/main") { this.change(); return this.branch as T; }
    if (path === "/pulls/2") return this.pr as T;
    if (path === "/git/ref/heads/main") return { object: { sha: base } } as T;
    throw Error(path);
  }
  override squash(number: number, sha: string) { this.writes.push({ number, sha }); return true; }
}

test("reuse includes blocks and ignores failed incomplete repairs, confidence, advisories and test merge churn", () => {
  const api = new Api().publish();
  expect(approved(api, r)).toBe(true);
  api.pr.merge_commit_sha = "9".repeat(40);
  api.statuses.unshift({ ...api.statuses[0]!, description: "", state: "failure" });
  api.reports.push({ user: { id: 42 }, body: "Incomplete review" });
  expect(approved(api, r)).toBe(true);
  api.publish(1);
  expect(completed(api, r)?.passes).toBe(false);
  expect(() => approved(api, r)).toThrow("blocks");
  expect(completed(new Api().publish(0, 1), r)?.passes).toBe(false);
  for (const change of [{ number: 3 }, { head: base }, { revision: head, base: head }, { config_blob: head },
    { shared_sha: head }, { overlay_blob: head }, { prompt_override_blob: head }, { custom_model: "new" }]) {
    expect(completed(api, { ...r, ...change })).toBeUndefined();
  }
  expect(() => identity({ ...r, base_ref: "other" })).toThrow();
});

test("reject edited, impersonated, incomplete, failed and superseded evidence", () => {
  for (const change of [
    (a: Api) => { a.reports[0]!.body += " "; },
    (a: Api) => { a.reports[0]!.user.id++; },
    (a: Api) => { a.statuses[0]!.creator.id++; },
    (a: Api) => { a.run.path = "evil.yml"; },
    (a: Api) => { a.run.run_attempt++; },
    (a: Api) => { a.run.referenced_workflows = []; },
    (a: Api) => { a.run.conclusion = "failure"; },
    (a: Api) => { a.run.event = "pull_request"; },
    (a: Api) => {
      const report = a.reports[0]!;
      report.body = report.body.replace('"reviewed_sha"', '"incomplete":true,"reviewed_sha"');
      a.statuses[0]!.description = receipt(r, report.body, "1");
    },
    (a: Api) => { a.head = () => { a.publish(1); return base; }; },
  ]) {
    const api = new Api().publish();
    change(api);
    expect(() => completed(api, r)).toThrow();
  }
  const api = new Api().publish();
  api.run.status = "in_progress";
  expect(completed(api, r)).toBeUndefined();
});

test("a success status alone cannot authorize required review, including for forks and stale heads", () => {
  const api = new Api().publish();
  api.statuses[0]!.context = "staticfish-verdict";
  expect(approved(api, r)).toBe(false);
  api.publish(1);
  expect(() => approved(api, r)).toThrow("blocks");
  api.pr.head.repo.full_name = "fork/test";
  expect(() => approved(api, r)).toThrow("changed");
  api.pr.head.repo.full_name = r.repo;
  api.pr.head.sha = base;
  expect(() => approved(api, r)).toThrow("changed");
});

test("refresh independent CI against the same immutable verdict", () => {
  const api = new Api().publish();
  const target = { ...r, config: { ...r.config, review_required_workflows: ["tests.yml"] } };
  api.ci.status = "queued";
  expect(approved(api, target)).toBe(false);
  api.ci.status = "completed";
  expect(approved(api, target)).toBe(true);
  api.ci.conclusion = "failure";
  expect(() => approved(api, target)).toThrow("CI failed");
  expect(api.writes).toEqual([]);
});

test("squash waits for clean protection and guards the exact head after regeneration", () => {
  const api = new Api().publish();
  api.pr.mergeable_state = "blocked";
  expect(squash(api, r, 9, 1)).toBe(false);
  api.pr.mergeable_state = "clean";
  api.pr.merge_commit_sha = "2".repeat(40);
  expect(squash(api, r, 9, 1)).toBe(true);
  expect(api.writes).toEqual([{ number: 2, sha: head }]);
});

test("no writes on base/head races, stale CI attempts, unprotected branches or review blocks", () => {
  for (const change of [
    (a: Api) => { a.change = () => { a.pr.base.sha = head; }; },
    (a: Api) => { a.change = () => { a.pr.head.sha = base; }; },
    (a: Api) => { a.ci.run_attempt++; },
    (a: Api) => { a.ci.conclusion = "failure"; },
    (a: Api) => { a.branch.protected = false; },
    (a: Api) => { a.publish(1); },
  ]) {
    const api = new Api().publish();
    change(api);
    expect(() => squash(api, r, 9, 1)).toThrow();
    expect(api.writes).toEqual([]);
  }
});
