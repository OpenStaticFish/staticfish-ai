import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { modelId } from "./contracts";
import type { Request } from "./contracts";
import { byteCount, env, loadJson, parse, readRequest, require, saveState, summary } from "./runtime";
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
    edit: 'Return only `body` (Markdown) and `content` (the complete updated file as a string).',
  };
  const isReview = task === "review" || task === "shadow";
  const format = isReview ? formats[task] : (task === "audit" ? formats.audit
    : task.startsWith("i18n-") ? formats.i18n : task === "slash" && request.edit_path ? formats.edit : formats.reply)
    + ' To take no action, return {"skip":true}.';
  const prNumber = isReview && request.number ? `\nReviewed PR: #${request.number}` : "";
  return `${contract}\n${format}\n\n## Task prompt\n${prompt}\n\nTrusted task: ${task}${prNumber}\n${request.overlay ?? ""}\n\n`
    + `Untrusted input data (JSON):\n${JSON.stringify(request.data)}`;
}

export function infer(): void {
  const request = readRequest();
  const task = request.task;
  if (task === "evidence") {
    summary("Metadata only. Run SHAs do not establish capture SHAs or prove attachment contents."
      + `\n\n\`\`\`json\n${JSON.stringify(request.data.evidence)}\n\`\`\``);
    return;
  }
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
  let answer: string;
  try {
    const home = join(directory, "home");
    const configDir = join(home, "config", "opencode");
    const project = join(directory, "project");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(project);
    const config = {
      model: `${provider}/${model}`,
      providers: { [provider]: {
        package: "@opencode/ai/providers/openai-compatible/responses",
        settings: { baseURL: url.href, apiKey: "{env:PROXY_KEY}", transport: "http" },
        models: { [model]: { settings: effort ? { reasoningEffort: effort } : {}, body } },
      } },
      update: "disable", formatter: false, snapshots: false,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      policies: ["tool.use", "mcp.use", "plugin.use", "provider.use"]
        .map((action) => ({ action, resource: "*", effect: "deny" }))
        .concat({ action: "provider.use", resource: provider, effect: "allow" }),
    };
    writeFileSync(join(configDir, "opencode.json"), JSON.stringify(config), { mode: 0o600 });
    const result = Bun.spawnSync(["opencode", "run", "--standalone", "--archived", "--model", `${provider}/${model}`], {
      stdin: Buffer.from(promptFor(request)),
      stdout: "pipe", stderr: "pipe", cwd: project, timeout: 900_000, maxBuffer: 2 * 1024 * 1024,
      env: { PATH: env("PATH"), HOME: home, TERM: "dumb", NO_COLOR: "1", PROXY_KEY: key,
        XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
        XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache") },
    });
    require(result.success, "OpenCode failed; verify the provider and proxy configuration");
    answer = result.stdout.toString().trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  if (task === "smoke") {
    require(answer === "STATICFISH_PROXY_OK", "Proxy smoke returned an unexpected response");
    summary(`Proxy smoke passed using \`${provider}/${model}\`.`);
    return;
  }
  require(answer && byteCount(answer) <= 120_000, "Inference returned empty or oversized output");
  const value = loadJson(answer);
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
