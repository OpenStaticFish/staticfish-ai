import { expect, test } from "bun:test";
import required from "../.github/workflows/craftination-required-review.yml";
import workflow from "../.github/workflows/run.yml";
import { eligible, validProxy } from "../scripts/craftination-proxy";

test("required workflow only delegates current Craftination pull requests to read-only verification", () => {
  expect(required.on).toBe("pull_request");
  expect(required.permissions).toEqual({ actions: "read", contents: "read", "pull-requests": "read", statuses: "read" });
  expect(required.jobs).toEqual({
    review: {
      if: "github.event.repository.id == 1100057461",
      uses: "OpenStaticFish/staticfish-ai/.github/workflows/verify.yml@main",
      with: {
        "reuse-review": true, "bot-id": 362172316, profile: "zigcraft",
        "review-workflow": ".github/workflows/staticfish-review.yml",
        "pr-number": "${{ github.event.pull_request.number }}",
        "head-sha": "${{ github.event.pull_request.head.sha }}",
        "base-sha": "${{ github.event.pull_request.base.sha }}",
      },
    },
  });
  expect(JSON.stringify(required)).not.toMatch(/secrets|checkout|run\.yml|id-token/);
});

test("dedicated environment and identity are mandatory; generic credentials cannot satisfy the guard", () => {
  const env = { TASK: "review", REVIEW_ENVIRONMENT: "staticfish", GITHUB_REPOSITORY_ID: "1100057461",
    GITHUB_REPOSITORY_OWNER_ID: "255501654", GITHUB_EVENT_NAME: "workflow_dispatch", PROXY_KEY: "fixture" };
  expect(eligible(env)).toBe(true);
  expect(eligible({ ...env, GITHUB_EVENT_NAME: "pull_request_target" })).toBe(true);
  for (const change of [{ TASK: "smoke" }, { REVIEW_ENVIRONMENT: "" }, { GITHUB_REPOSITORY_ID: "1" },
    { GITHUB_REPOSITORY_OWNER_ID: "2" }, { GITHUB_EVENT_NAME: "pull_request" },
    { PROXY_KEY: " ", CLI_PROXY_API_KEY: "fallback" }]) {
    expect(eligible({ ...env, ...change })).toBe(false);
  }
  for (const url of ["", "https://example.invalid/v1", "https://example.invalid/v1\n"]) {
    expect(validProxy({ ...env, PROXY_BASE_URL: url,
      EXPECTED_DIGEST: new Bun.CryptoHasher("sha256").update(url).digest("hex") })).toBe(false);
  }
});

test("proxy validation precedes enrollment and inference with no caller, generic or diagnostic credential path", () => {
  const call = workflow.on.workflow_call;
  expect(call.inputs["craftination-review-proxy"].default).toBe(false);
  expect(JSON.stringify(call.secrets)).not.toContain("CRAFTINATION_REVIEW_PROXY");
  const steps: { if?: string; env?: Record<string, string>; id?: string; run?: string }[] = workflow.jobs.infer.steps;
  const guards = steps.filter(step => step.run?.includes("scripts/craftination-proxy.ts"));
  expect(guards).toHaveLength(2);
  expect(steps.indexOf(guards[0]!)).toBeLessThan(steps.findIndex(step => step.id === "tailnet"));
  expect(guards[1]!.run).toBe("bun --no-env-file scripts/craftination-proxy.ts\nbun --no-env-file scripts/staticfish.ts infer\n");
  for (const step of guards) {
    expect(step.if).toBe("!inputs.oidc-diagnostic && inputs.craftination-review-proxy");
    expect(step.env?.PROXY_BASE_URL).toBe("${{ secrets.CRAFTINATION_REVIEW_PROXY_URL }}");
    expect(step.env?.PROXY_KEY).toBe("${{ secrets.CRAFTINATION_REVIEW_PROXY_KEY }}");
  }
  const generic = steps.filter(step => step.run?.includes("staticfish.ts infer") && !guards.includes(step));
  expect(generic).toHaveLength(1);
  expect(generic[0]!.if).toContain("!inputs.craftination-review-proxy");
});
