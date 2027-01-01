import { expect, test } from "bun:test";
import workflow from "../.github/workflows/run.yml";
import { diagnose } from "../scripts/oidc-diagnostic";

const settings = {
  TASK: "review", GITHUB_REPOSITORY: "Acme/Project", GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/dev", DEFAULT_BRANCH: "dev", REVIEW_WORKFLOW: ".github/workflows/staticfish-review.yml",
  EXPECTED_OWNER_ID: "42", EXPECTED_REPOSITORY_ID: "73", EXPECTED_ENVIRONMENT: "staticfish",
  EXPECTED_AUDIENCE: "urn:probe:review", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "sensitive-request",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/token?api-version=1",
};
const claims = {
  iss: "https://token.actions.githubusercontent.com", aud: "urn:probe:review",
  sub: "repo:Acme@42/Project@73:environment:staticfish", repository_id: "73", repository_owner_id: "42",
  environment: "staticfish", event_name: "workflow_dispatch", ref: "refs/heads/dev",
  workflow_ref: "Acme/Project/.github/workflows/staticfish-review.yml@refs/heads/dev",
  job_workflow_ref: "OpenStaticFish/staticfish-ai/.github/workflows/run.yml@refs/heads/main",
};

function response(data: unknown) {
  return Response.json({ value: `header.${Buffer.from(JSON.stringify(data)).toString("base64url")}.signature` });
}

test("review diagnostics use the runner endpoint on both events without PR or provider inputs", async () => {
  for (const event of ["pull_request_target", "workflow_dispatch"]) {
    const lines: string[] = [];
    const ok = await diagnose({ ...settings, GITHUB_EVENT_NAME: event }, async (url, init) => {
      expect(url.searchParams.get("audience")).toBe(settings.EXPECTED_AUDIENCE);
      expect(url.searchParams.get("api-version")).toBe("1");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer sensitive-request");
      return response({ ...claims, event_name: event, extra: "never print" });
    }, line => lines.push(line));
    expect(ok).toBe(true);
    expect(lines.sort()).toEqual(Object.keys(claims).map(key => `${key}: PASS`).sort());
  }
});

test("every identity mismatch fails and prints only fixed field names and results", async () => {
  for (const key of Object.keys(claims)) {
    const lines: string[] = [];
    expect(await diagnose(settings, async () => response({ ...claims, [key]: "sensitive-value" }),
      line => lines.push(line))).toBe(false);
    expect(lines.sort()).toEqual(Object.keys(claims).map(k => `${k}: ${k === key ? "FAIL" : "PASS"}`).sort());
  }
});

test("invalid inputs never send a request; transport and parsing errors stay private", async () => {
  let count = 0;
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const fail = async () => { count++; throw Error("sensitive-request"); };
  for (const change of [{ TASK: "shadow" }, { EXPECTED_AUDIENCE: "" }, { EXPECTED_REPOSITORY_ID: "" },
    { EXPECTED_SUB: "repo:Acme/Project:environment:staticfish" }, { EXPECTED_OWNER_ID: "0" },
    { GITHUB_REF: "refs/heads/other" }, { GITHUB_EVENT_NAME: "pull_request" }, { EXPECTED_ENVIRONMENT: "" },
    { ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.githubusercontent.com.example.org" }]) {
    expect(await diagnose({ ...settings, ...change }, fail, log)).toBe(false);
  }
  expect(count).toBe(0);
  expect(await diagnose(settings, fail, log)).toBe(false);
  expect(await diagnose(settings, async () => Response.json({ value: "sensitive-jwt" }), log)).toBe(false);
  expect(lines.every(line => /^(configuration|oidc_request): FAIL$/.test(line))).toBe(true);
});

test("diagnostics can run only checkout, Bun setup and claim comparison within infer", () => {
  const { prepare, receipt, infer, publish } = workflow.jobs;
  expect(workflow.on.workflow_call.inputs["oidc-diagnostic"].default).toBe(false);
  for (const job of [prepare, receipt, publish]) expect(job.if).toContain("!inputs.oidc-diagnostic");
  expect(infer.if).toContain("inputs.oidc-diagnostic ||");
  expect(infer.permissions["id-token"]).toBe("write");
  const steps = infer.steps.filter((s: { if?: string }) => !s.if?.includes("!inputs.oidc-diagnostic"));
  expect(steps).toHaveLength(3);
  expect(steps[0].uses).toStartWith("actions/checkout@");
  expect(steps[1].uses).toStartWith("oven-sh/setup-bun@");
  expect(steps[2].run).toBe("bun --no-env-file scripts/oidc-diagnostic.ts");
  expect(JSON.stringify(steps)).not.toContain("secrets.");
  const normal = infer.steps.find((s: { id?: string }) => s.id === "tailnet");
  expect(normal.with.audience).not.toContain("oidc-audience");
  expect(JSON.stringify(infer.steps)).toContain("vars.STATICFISH_PROXY_URL || secrets.PROXY_BASE_URL");
});
