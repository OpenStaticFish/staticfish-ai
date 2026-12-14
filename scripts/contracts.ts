import { z } from "zod";

export const tasks = z.enum([
  "review", "shadow", "evidence", "triage", "slash", "audit", "i18n-missing", "i18n-quality", "smoke",
]);
export type Task = z.infer<typeof tasks>;

export const profiles = z.enum(["chattybox-review", "chattybox-default", "zigcraft", "custom"]);
export const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/);
export const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const textLimit = 24_000;
export const contextLimit = 240_000;

const paths = z.array(z.string());
const percentage = z.number().int().min(0).max(100);
const id = z.number().int().positive();
const strings = z.record(z.string(), z.string());
export const labelCatalog = z.record(z.string(), strings);
const jsonCheck = z.json();
type JsonValue = z.infer<typeof jsonCheck>;
// Validate without normalizing catalog objects; even unusual keys are existing translations.
const jsonValue = z.custom<JsonValue>((value) => jsonCheck.safeParse(value).success);
const catalog = z.custom<Record<string, JsonValue>>((value) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && jsonCheck.safeParse(value).success);

export const policy = z.object({
  model: modelId.optional(),
  review_gate: z.union([percentage, z.strictObject({
    min_confidence: percentage,
    block_at: z.enum(["medium", "high", "critical"]),
  })]).nullish(),
  review_verdict_json: z.boolean().optional(),
  review_authors: paths.optional(),
  review_required_workflows: paths.optional(),
  review_max_batches: z.number().int().min(1).max(20).optional(),
  review_max_calls: z.number().int().min(1).max(40).optional(),
  review_max_input_bytes: z.number().int().min(1000).max(4000000).optional(),
  safe_markdown: z.boolean().optional(),
  triage_min_days: z.number().int().min(0).max(3650).optional(),
  triage_label_catalog: z.string().optional(),
  context_paths: paths.optional(),
  slash_edit_paths: paths.optional(),
  slash_max_hunks: z.number().int().min(1).max(20).optional(),
  audit_paths: paths.optional(),
  audit_label: z.string().optional(),
  catalogs: strings.optional(),
  prompts: strings.optional(),
  prompt_overrides: strings.optional(),
});
export type Policy = z.infer<typeof policy>;

// Preserve the request artifact's field names so the jobs agree on the wire format.
export const requestSchema = z.object({
  task: tasks,
  profile: profiles,
  custom_model: z.string(),
  repo: z.string(),
  default: z.string(),
  revision: sha,
  shared_sha: sha,
  run_id: z.string().regex(/^\d+$/),
  config: policy,
  config_blob: sha.nullable(),
  overlay: z.string().optional(),
  overlay_blob: sha.optional(),
  prompt_override: z.string().optional(),
  prompt_override_blob: sha.optional(),
  number: id.optional(),
  head: sha.optional(),
  base: sha.optional(),
  base_ref: z.string().min(1).optional(),
  full_review: z.boolean().optional(),
  incremental_prior: z.object({
    body: z.string(), reviewed_sha: sha,
    recommendation: z.enum(["MERGE", "MERGE WITH FIXES", "DO NOT MERGE"]),
    confidence: percentage, critical: percentage, high: percentage, medium: percentage,
  }).optional(),
  actor: z.string().optional(),
  comment_id: id.optional(),
  comment_digest: z.string().optional(),
  issue_digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  edit_path: z.string().optional(),
  review_ci: z.record(z.string(), z.enum(["success", "pending", "failed", "unverified"])).optional(),
  data: z.object({
    title: z.string().optional(),
    body: z.string().optional(),
    base: sha.optional(),
    head: sha.optional(),
    evidence: z.array(z.record(z.string(), z.json())).optional(),
    diff: z.string().optional(),
    previous_reviews: paths.optional(),
    labels: paths.optional(),
    label_catalog: labelCatalog.optional(),
    omitted_files: z.number().int().nonnegative().optional(),
    related_items: z.array(z.record(z.string(), z.json())).optional(),
    instruction: z.string().optional(),
    path: z.string().optional(),
    file: z.string().optional(),
    files: strings.optional(),
    target: z.string().optional(),
    open_titles: paths.optional(),
    catalogs: z.record(z.string(), z.object({ before: jsonValue, source: jsonValue })).optional(),
    catalog_batched: z.boolean().optional(),
  }),
});
export type Request = z.infer<typeof requestSchema>;

export const answerSchemas = {
  skip: z.strictObject({ skip: z.literal(true) }),
  review: z.strictObject({
    body: z.string(),
    reviewed_sha: sha,
    recommendation: z.enum(["MERGE", "MERGE WITH FIXES", "DO NOT MERGE"]),
    confidence: percentage,
    critical: percentage,
    high: percentage,
    medium: percentage,
  }),
  comment: z.strictObject({ body: z.string() }),
  triage: z.strictObject({ body: z.string(), labels: paths }),
  audit: z.strictObject({
    title: z.string(),
    body: z.string(),
    path: z.string(),
    line: id,
    severity: z.enum(["Critical", "High", "Medium", "Low"]),
  }),
  edit: z.strictObject({ body: z.string(), content: z.string() }),
  catalogs: z.strictObject({ body: z.string(), catalogs: z.record(z.string(), catalog) }),
};

export type Plan =
  | { kind: "skip" }
  | { kind: "review"; body: string; gate: boolean; passes: boolean; incomplete?: boolean }
  | { kind: "comment"; body: string }
  | { kind: "triage"; body: string; labels: string[] }
  | { kind: "audit"; title: string; body: string; key: string }
  | { kind: "patch"; title: string; body: string; key: string; changes: Record<string, string> };
