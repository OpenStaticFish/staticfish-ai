import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerSchemas, contextLimit, modelId, textLimit } from "./contracts";
import type { Request } from "./contracts";
import { catalogBatches } from "./catalog-batches";
import { combineIncremental } from "./review-batches";
import { byteCount, clearState, env, loadJson, parse, readRequest, require, saveState, summary } from "./runtime";
import { validate } from "./validate";

export const openCodeVersion = "2.3.0";
const root = join(import.meta.dir, "..");
const models = {
  "chattybox-review": { provider: "cliproxyapi", model: "gpt-6.1-sol", effort: "medium",
    body: { service_tier: "priority" } },
  "chattybox-default": { provider: "cliproxyapi", model: "gpt-6.1-terra", effort: "", body: {} },
  zigcraft: { provider: "zigcraft", model: "gpt-6.2-sol", effort: "medium", body: { store: false } },
};
const templates = { shadow: "review", "i18n-missing": "i18n", "i18n-quality": "i18n" } as const;
const reviewFormat = 'Return only `body` (Markdown), `reviewed_sha` (exact input head), `recommendation` ("MERGE", "MERGE WITH FIXES", or "DO NOT MERGE"), and integer `confidence`, `critical`, `high`, and `medium` (0–100). The last three are counts of unresolved findings.';


function incomplete(reason: string, prior?: Request["incremental_prior"]): void {
  saveState("result.json", { incomplete: true, reason, ...(prior ? { prior_review: prior } : {}) });
  summary(`Incomplete review: ${reason} No approval was produced.`);
}

export function promptFor(request: Request): string {
  const task = request.task;
  const template = Object.hasOwn(templates, task) ? templates[task as keyof typeof templates] : task;
  const override = task === "smoke" ? undefined : request.prompt_override;
  const prompt = override ?? readFileSync(join(root, "prompts", `${template}.md`), "utf8");
  if (task === "smoke") return prompt;
  const contract = readFileSync(join(root, "prompts", "contract.md"), "utf8");
  const formats = {
    review: reviewFormat, shadow: reviewFormat,
    audit: 'Return only `title` (plain title without prefix), `body` (Markdown), `path` (supplied file), `line` (positive integer), and `severity` ("Critical", "High", "Medium", or "Low").',
    i18n: 'Return only `body` (Markdown) and `catalogs` (an object mapping each changed target path to its complete updated JSON object).',
    reply: 'Return only `body` (Markdown).',
    labels: 'Return only `labels` (an array of exact names from `label_catalog`) and `body` (Markdown; empty to apply labels without commenting).',
    edit: 'Return only `body` (Markdown) and `content` (the complete updated file as a string).',
  };
  const isReview = task === "review" || task === "shadow";
  const format = isReview ? formats[task] + ` Keep body under ${textLimit} UTF-8 bytes. Use LF line breaks and concise findings.`
    + (task === "review" ? " The publisher evaluates current CI separately. Never use earlier reviews as evidence of current CI." : "")
    + (request.config.review_verdict_json
      ? " Do not include code fences or a machine-readable verdict inside body; the publisher adds it." : "") : (task === "audit" ? formats.audit
    : task.startsWith("i18n-") ? formats.i18n : task === "slash" && request.edit_path ? formats.edit
      : task === "triage" && request.data.label_catalog ? formats.labels : formats.reply)
    + ' To take no action, return {"skip":true}.';
  const prNumber = isReview && request.number ? `\nReviewed PR: #${request.number}` : "";
  const incrementalGuidance = request.incremental_prior
    ? "\nThis is an incremental review of changed patch sections only. Report only additional findings; the publisher preserves prior findings. Do not claim the entire PR was reviewed"
      + " or that earlier findings were fixed. Interactions with omitted sections are unverified."
    : "";
  const guidance = isReview ? `
Use only pinned_inspect. Read every inventory page (follow next as offset). Inspect relevant patch IDs,
head/base paths, tree and history selectively; follow offsets as needed. Prioritize risky interactions and tests.
Catalogue inventory checks message shape, key churn and simple placeholder changes with deterministic samples;
inspect examples and surrounding source, not every translation. Images are metadata only. Explain scope and limits.
Call finish after inspection. Include its receipt as an additional top-level string field receipt in the JSON.
If evidence is insufficient or inspection fails, return only {"incomplete":true}. Do not emit interim prose.` : "";
  const data = isReview ? { ...request.data, diff: undefined, baseline: request.incremental_prior } : request.data;
  return `${contract}\n${format}\n\n## Task prompt\n${prompt}\n\nTrusted task: ${task}${prNumber}\n${request.overlay ?? ""}\n\n`
    + `${incrementalGuidance}${guidance}\nUntrusted input data (JSON):\n${JSON.stringify(data)}`;
}

function runInference(): void {
  clearState("result.json");
  const request = readRequest();
  const task = request.task;
  const isReview = task === "review" || task === "shadow";
  if (isReview && (!request.data.diff || request.data.omitted_files)) {
    incomplete("No reviewable patch or unsupported changes omitted.", request.incremental_prior);
    return;
  }
  const started = performance.now();
  // Report the active phase before the Actions job timeout can end the review.
  const reviewDeadline = started + 55 * 60_000;
  const { provider, model, effort, body } = request.profile === "custom"
    ? { provider: "proxy", model: parse(modelId, request.custom_model, "Invalid custom model"), effort: "", body: {} }
    : models[request.profile];
  const baseURL = env("PROXY_BASE_URL");
  const url = new URL(baseURL);
  const key = env("PROXY_KEY");
  require(url.protocol === "https:" && url.hostname && !url.username && !url.password
    && !url.search && !url.hash && url.pathname.replace(/\/+$/, "") === "/v1",
  "Provide an HTTPS proxy /v1 URL and an API key");
  const directory = mkdtempSync(join(env("RUNNER_TEMP"), "staticfish-"));
  let value: unknown;
  const receipt = crypto.randomUUID();
  try {
    const home = join(directory, "home");
    const configDir = join(home, "config", "opencode");
    const project = join(directory, "project");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(project);
    const snapshot = join(directory, "snapshot.json");
    if (isReview) {
      writeFileSync(snapshot, JSON.stringify({ directory: env("REVIEW_OBJECTS"), base: request.base,
        head: request.head, diff: request.data.diff, receipt }), { mode: 0o600 });
    }
    const config = {
      model: `${provider}/${model}`,
      providers: { [provider]: {
        package: "@opencode/ai/providers/openai-compatible/responses",
        settings: { baseURL: url.href, apiKey: "{env:PROXY_KEY}", transport: "http" },
        models: { [model]: { settings: effort ? { reasoningEffort: effort } : {}, body } },
      } },
      update: "disable", formatter: false, snapshots: false,
      mcp: isReview ? { servers: { pinned: { type: "local", codemode: false, command: [
        "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", process.execPath, "--no-env-file",
        join(import.meta.dir, "review-tools.ts"), snapshot,
      ] } } } : undefined,
      permissions: [{ action: "*", resource: "*", effect: "deny" },
        { action: "skill", resource: "*", effect: "deny" },
        ...(isReview ? [{ action: "pinned_inspect", resource: "*", effect: "allow" }] : [])],
      policies: ["tool.use", "mcp.use", "plugin.use", "skill.use", "websearch.use", "provider.use"]
        .map((action) => ({ action, resource: "*", effect: "deny" }))
        .concat({ action: "provider.use", resource: provider, effect: "allow" })
        .concat(isReview ? [{ action: "mcp.use", resource: "pinned", effect: "allow" },
          { action: "tool.use", resource: "pinned_inspect", effect: "allow" },
          { action: "tool.use", resource: "pinned_inspect:*", effect: "allow" }] : []),
    };
    writeFileSync(join(configDir, "opencode.json"), JSON.stringify(config), { mode: 0o600 });
    function run(prompt: string, phase: string): string {
      const start = performance.now();
      const timeout = Math.floor(isReview ? reviewDeadline - start : 900_000);
      require(timeout > 0, `StaticFish inference timed out before ${phase} (${Math.round((start - started) / 1000)}s total)`);
      console.log(`StaticFish inference: ${phase}`);
      const result = Bun.spawnSync(["opencode", "run", "--standalone", "--archived", "--model", `${provider}/${model}`], {
        stdin: Buffer.from(prompt),
        stdout: "pipe", stderr: "pipe", cwd: project, timeout, maxBuffer: 2 * 1024 * 1024,
        env: { PATH: env("PATH"), HOME: home, TERM: "dumb", NO_COLOR: "1", PROXY_KEY: key,
          XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
          XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache") },
      });
      const end = performance.now();
      const elapsed = `${Math.round((end - start) / 1000)}s, ${Math.round((end - started) / 1000)}s total`;
      require(!result.exitedDueToTimeout, `StaticFish inference timed out during ${phase} (${elapsed})`);
      console.log(`StaticFish inference: ${phase} ${result.success ? "completed" : "failed"} (${elapsed})`);
      require(result.success, "OpenCode failed; verify the provider and proxy configuration");
      const text = result.stdout.toString().trim();
      require(!text.includes(key), "OpenCode returned an unsafe response");
      return text;
    }
    function jsonAnswer(prompt: string, phase: string): unknown {
      const answer = run(prompt, phase);
      require(answer && byteCount(answer) <= 120_000, "Inference returned empty or oversized output");
      return loadJson(answer);
    }
    function runJson(input: Request): unknown {
      const prompt = promptFor(input);
      if (input.data.catalog_batched) require(byteCount(prompt) <= contextLimit, "Model request exceeds the context budget");
      const result = jsonAnswer(prompt, isReview ? "Reviewing pinned PR" : "Running model");
      if (!isReview) return result;
      require(result && typeof result === "object" && "receipt" in result && result.receipt === receipt,
        "Incomplete inspection");
      const { receipt: _, ...answer } = result;
      const review = parse(answerSchemas.review, answer, "Invalid review verdict");
      review.body = review.body.replaceAll("\r\n", "\n");
      validate(input, review);
      return review;
    }
    if (task === "smoke") {
      require(run(promptFor(request), "Running proxy smoke") === "STATICFISH_PROXY_OK", "Proxy smoke returned an unexpected response");
      summary(`Proxy smoke passed using \`${provider}/${model}\`.`);
      return;
    }
    if ((task === "i18n-missing" || task === "i18n-quality") && request.data.catalog_batched) {
      const batches = catalogBatches(request);
      value = { catalog_batches: batches.map((batch) => {
        const result = runJson(batch);
        // Reject any invalid batch before sending the next one or saving an artifact.
        validate({ ...batch, data: { ...batch.data, catalog_batched: false } }, result);
        return result;
      }) };
    } else {
      value = runJson(request);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  if (request.incremental_prior) {
    value = combineIncremental(request, request.incremental_prior, value);
  }
  const plan = validate(request, value);
  saveState("result.json", value);
  const provenance = {
    shared_sha: request.shared_sha, revision: request.revision, config_blob: request.config_blob,
    overlay_blob: request.overlay_blob ?? null, prompt_override_blob: request.prompt_override_blob ?? null,
    base: request.base ?? null, head: request.head ?? null,
    opencode: openCodeVersion, provider, model, reasoning: effort || "default",
    service_tier: ("service_tier" in body ? body.service_tier : undefined) ?? "default",
  };
  const text = "body" in plan ? plan.body : plan.kind;
  const block = text.split("\n").map((line) => `    ${line}`).join("\n");
  summary(`\`\`\`json\n${JSON.stringify(provenance)}\n\`\`\`\n\n${block}`);
}

export function infer(): void {
  try {
    runInference();
  } catch (error) {
    // A failed review must not leave a partial result or be mistaken for a success.
    // Do not surface provider or model diagnostics, which can contain private data.
    const request = readRequest();
    if (request.task !== "review" && request.task !== "shadow") throw error;
    clearState("result.json");
    incomplete("Inference failed before the review completed.", request.incremental_prior);
    console.error("StaticFish inference failed; review is incomplete.");
  }
}
