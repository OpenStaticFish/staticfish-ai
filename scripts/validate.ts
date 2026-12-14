import { isDeepStrictEqual } from "node:util";
import { structuredPatch } from "diff";
import { catalogBatches, mergeCatalog } from "./catalog-batches";
import { answerSchemas, textLimit } from "./contracts";
import type { Plan, Request } from "./contracts";
import { byteCount, checkedPath, digest, parse, require } from "./runtime";

function display(text: string, limit: number, safeMarkdown = false): string {
  require(text.trim(), "Output text is blank");
  require(byteCount(text) <= limit, `Output text exceeds ${limit} UTF-8 bytes`);
  require(!/[\x00-\x08\x0b-\x1f\x7f]/.test(text), "Output text contains a control character");
  if (safeMarkdown) {
    return text.replace(/[\\[<&]/g, "\\$&")
      .replace(/@(?=[a-z0-9_-])|#(?=[0-9])|\b(?:https?|ftp)(?=:\/\/)|\bwww(?=\.)/gi, "$&\u200b");
  }
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("@", "&#64;");
}

function catalogLeaves(value: unknown, path: string[] = [], leaves = new Map<string, unknown>()) {
  require(value && typeof value === "object" && !Array.isArray(value), "Catalogs must contain JSON objects");
  for (const [key, entry] of Object.entries(value) as [string, unknown][]) {
    const current = [...path, key];
    if (entry && typeof entry === "object" && !Array.isArray(entry) && Object.keys(entry).length) {
      catalogLeaves(entry, current, leaves);
    } else {
      leaves.set(JSON.stringify(current), entry);
    }
  }
  return leaves;
}

function placeholders(text: string) {
  return Array.from(text.matchAll(/(?<!\\)\{([A-Za-z_][\w.-]*)\s*(?:\}|,)|%(\d+\$)?[sdif]/g),
    (match) => match[1] ?? match[0]).sort();
}

function preservesExisting(before: unknown, after: unknown): boolean {
  if (before && typeof before === "object" && !Array.isArray(before)) {
    return Boolean(after && typeof after === "object" && !Array.isArray(after)
      && Object.entries(before).every(([key, value]) => Object.hasOwn(after, key)
        && preservesExisting(value, (after as Record<string, unknown>)[key])));
  }
  return isDeepStrictEqual(before, after);
}

export function changedCatalog(before: unknown, source: unknown, after: unknown, mode: "i18n-missing" | "i18n-quality"): boolean {
  const old = catalogLeaves(before);
  const english = catalogLeaves(source);
  const next = catalogLeaves(after);
  if (mode === "i18n-missing") {
    require(preservesExisting(before, after),
      "Missing-key mode changed an existing translation");
  } else {
    require(old.size === next.size && [...old.keys()].every((key) => next.has(key)),
      "Quality mode must preserve catalog structure");
  }
  let changed = false;
  for (const [path, value] of next) {
    if (old.has(path) && isDeepStrictEqual(old.get(path), value)) continue;
    const original = english.get(path);
    require(typeof value === "string" && value.trim() && typeof original === "string"
      && isDeepStrictEqual(placeholders(value), placeholders(original)),
    "Changed translation is not an English source key or changes its placeholders");
    changed = true;
  }
  return changed;
}

function validateReview(request: Request, result: unknown): Plan {
  if (result !== null && typeof result === "object" && !Array.isArray(result)
    && Object.keys(result).every((key) => ["incomplete", "reason", "prior_review", "incremental_review"].includes(key))
    && (result as { incomplete?: unknown }).incomplete === true
    && typeof (result as { reason?: unknown }).reason === "string") {
    const item = result as { reason: string; prior_review?: unknown; incremental_review?: unknown };
    const reason = display(item.reason, 1000);
    let body = `## Incomplete review\n\n${reason}\n\nNo approval was produced. Do not merge based on this review.`;
    const reports: ReturnType<typeof answerSchemas.review.parse>[] = [];
    if (item.prior_review) {
      const prior = parse(answerSchemas.review, item.prior_review, "Invalid previous review");
      reports.push(prior);
      body += `\n\n## Preserved previous review\n\n${display(prior.body, textLimit, request.config.safe_markdown)}`;
    }
    if (item.incremental_review) {
      const next = parse(answerSchemas.review, item.incremental_review, "Invalid incremental review");
      require(next.reviewed_sha === request.head, "Review response does not match the pinned head");
      reports.push(next);
      body += `\n\n## Review of changed patch sections\n\n${display(next.body, textLimit, request.config.safe_markdown)}`;
    }
    if (request.config.review_verdict_json) body += `\n\n## Machine Readable Verdict\n\n\`\`\`json\n${JSON.stringify({
      reviewed_sha: request.head,
      critical_issues: reports.length ? reports.reduce((n, report) => n + report.critical, 0) : null,
      high_priority_issues: reports.length ? reports.reduce((n, report) => n + report.high, 0) : null,
      medium_priority_issues: reports.length ? reports.reduce((n, report) => n + report.medium, 0) : null,
      overall_confidence_score: 0, recommendation: "DO NOT MERGE", incomplete: true,
    }, null, 2)}\n\`\`\``;
    return { kind: "review", body, gate: request.config.review_gate != null, passes: false, incomplete: true };
  }
  if ((request.data.omitted_files ?? 0) > 0) {
    return validateReview(request, { incomplete: true,
      reason: "One or more changed files were omitted from the review input.", incremental_review: result });
  }
  const { body, reviewed_sha, recommendation, confidence, critical, high, medium } =
    parse(answerSchemas.review, result, "Invalid review verdict");
  require(reviewed_sha === request.head, "Review response does not match the pinned head");
  const gate = request.config.review_gate;
  const findingsPass = gate != null && typeof gate === "object"
    ? confidence >= gate.min_confidence && critical === 0
      && (gate.block_at === "critical" || high === 0)
      && (gate.block_at !== "medium" || medium === 0)
    : recommendation === "MERGE" && !critical && !high && !medium && confidence >= (gate ?? 0);
  let markdown = display(body, textLimit, request.config.safe_markdown);
  if (/^Binary files .* differ$/m.test(request.data.diff ?? "")) {
    markdown += "\n\nImage changes: metadata only; visual contents were not inspected.";
  }
  if (/^diff --git .* b\/apps\/docs\/i18n\/[^/]+\/code\.json$/m.test(request.data.diff ?? "")) {
    markdown += "\n\nDocumentation catalogues: structural checks and samples, not exhaustive translation or ICU validation.";
  }
  const required = request.config.review_required_workflows ?? [];
  const ciPasses = required.every((path) => request.review_ci?.[path] === "success");
  if (required.length) {
    const checks = required.map((path) => `- \`${checkedPath(path)}\`: ${request.review_ci?.[path] ?? "unverified"}`);
    markdown = `${markdown.trimEnd()}\n\n## Required CI for this head and base\n\n${checks.join("\n")}`
      + (ciPasses ? "" : "\n\nRequired CI has not passed. Do not merge.");
  }
  if (request.config.review_verdict_json) {
    require(!/```|~~~|reviewed_sha/i.test(body), "Put the verdict fields outside the Markdown body; use no fences");
    const verdict = {
      reviewed_sha,
      critical_issues: critical,
      high_priority_issues: high,
      medium_priority_issues: medium,
      overall_confidence_score: confidence,
      recommendation: ciPasses ? recommendation : "DO NOT MERGE",
    };
    markdown = `${markdown.trimEnd()}\n\n## Machine Readable Verdict\n\n\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\``;
  }
  return { kind: "review", body: markdown, gate: gate != null, passes: findingsPass && ciPasses };
}

export function triageLabels(catalog: Record<string, Record<string, string>>, proposed: string[], existing: string[]): string[] {
  const suggestions = new Set(proposed);
  const current = new Set(existing);
  return Object.entries(catalog).flatMap(([family, members]) => {
    const names = Object.keys(members);
    const wanted = names.filter((name) => suggestions.has(name) && !current.has(name));
    if (family === "topics") return wanted;
    return wanted.length === 1 && !names.some((name) => current.has(name)) ? wanted : [];
  });
}

function validateAudit(request: Request, result: unknown): Plan {
  const { title, body, path, line, severity } = parse(answerSchemas.audit, result, "Invalid audit response");
  checkedPath(path);
  const file = request.data.files?.[path];
  require(typeof file === "string" && file.length > 0 && line <= file.replace(/(?:\r\n|\n|\r)$/, "").split(/\r\n|\n|\r/).length,
    "Audit citation is not in the supplied files");
  const safeTitle = display(title, 150);
  require(!safeTitle.includes("\n"), "Issue title must be a single line");
  return {
    kind: "audit", title: `[Audit][${severity}] ${safeTitle}`, body: `\`${path}:${line}\`\n\n${display(body, 16_000)}`,
    key: digest(`${path}\n${safeTitle.toLowerCase()}`).slice(0, 20),
  };
}

function validateEdit(request: Request, path: string, result: unknown): Plan {
  checkedPath(path, true);
  const { file } = request.data;
  require(file !== undefined && request.comment_id, "Missing edit context");
  const { body, content } = parse(answerSchemas.edit, result, "Expected the explanation and complete file contents");
  require(content && byteCount(content) <= textLimit && !content.includes("\0"), "Invalid edited file");
  if (content === file) return { kind: "skip" };
  const diff = structuredPatch("before", "after", file, content, undefined, undefined, { context: 3 });
  require(diff.hunks.length <= (request.config.slash_max_hunks ?? 1), "Edit exceeds the permitted number of hunks");
  return {
    kind: "patch", body: display(body, 12_000), title: `Proposed edit to ${path}`,
    changes: { [path]: content }, key: String(request.comment_id),
  };
}

function validateCatalogs(request: Request, mode: "i18n-missing" | "i18n-quality", result: unknown): Plan {
  const { body, catalogs } = parse(answerSchemas.catalogs, result, "Invalid catalog response");
  const allowed = request.data.catalogs ?? {};
  const changes: Record<string, string> = {};
  for (const [path, proposed] of Object.entries(catalogs)) {
    checkedPath(path, true);
    const catalog = Object.hasOwn(allowed, path) ? allowed[path] : undefined;
    require(catalog, "Translation proposed outside the configured catalogs");
    if (changedCatalog(catalog.before, catalog.source, proposed, mode)) {
      changes[path] = `${JSON.stringify(proposed, null, 2)}\n`;
    }
  }
  if (!Object.keys(changes).length) return { kind: "skip" };
  return { kind: "patch", body: display(body, 12_000), title: `${mode}: update catalogs`,
    changes, key: request.revision };
}

function validateCatalogBatches(request: Request, mode: "i18n-missing" | "i18n-quality", result: unknown): Plan {
  require(result !== null && typeof result === "object" && !Array.isArray(result)
    && Object.keys(result).length === 1 && Object.hasOwn(result, "catalog_batches")
    && Array.isArray((result as { catalog_batches?: unknown }).catalog_batches), "Invalid catalog batch results");
  const results = (result as { catalog_batches: unknown[] }).catalog_batches;
  const batches = catalogBatches(request);
  require(results.length === batches.length, "Incomplete catalog batch results");
  const originals = request.data.catalogs ?? {};
  const merged = structuredClone(originals);
  for (let index = 0; index < batches.length; index++) {
    const batch = batches[index]!;
    const answer = results[index];
    const plan = answerSchemas.skip.safeParse(answer).success ? { kind: "skip" as const }
      : validateCatalogs(batch, mode, answer);
    if (plan.kind !== "patch") continue;
    for (const [path, content] of Object.entries(plan.changes)) {
      const target = merged[path];
      const subset = batch.data.catalogs?.[path];
      require(target && subset && target.before && typeof target.before === "object" && !Array.isArray(target.before),
        "Invalid catalog batch target");
      mergeCatalog(target.before as Record<string, unknown>, subset.source, JSON.parse(content));
    }
  }
  const changes: Record<string, string> = {};
  for (const [path, catalog] of Object.entries(merged)) {
    const original = originals[path]!;
    if (changedCatalog(original.before, original.source, catalog.before, mode)) {
      changes[path] = `${JSON.stringify(catalog.before, null, 2)}\n`;
    }
  }
  if (!Object.keys(changes).length) return { kind: "skip" };
  return { kind: "patch", body: `Updated translations across ${batches.length} validated batches.`,
    title: `${mode}: update catalogs`, changes, key: request.revision };
}

export function validate(request: Request, result: unknown): Plan {
  const task = request.task;
  if (task === "review" || task === "shadow") return validateReview(request, result);
  if ((task === "i18n-missing" || task === "i18n-quality") && request.data.catalog_batched) {
    return validateCatalogBatches(request, task, result);
  }
  if (answerSchemas.skip.safeParse(result).success) return { kind: "skip" };
  if (task === "triage" && request.data.label_catalog) {
    const { body, labels } = parse(answerSchemas.triage, result, "Expected a catalog label decision");
    require(labels.length <= 100, "Too many labels in triage response");
    const selected = triageLabels(request.data.label_catalog, labels, []);
    if (!body.trim() && !selected.length) return { kind: "skip" };
    return { kind: "triage", body: body.trim() ? display(body, 12_000, request.config.safe_markdown) : "", labels: selected };
  }
  if (task === "triage" || (task === "slash" && !request.edit_path)) {
    const { body } = parse(answerSchemas.comment, result, "Expected only a Markdown body");
    return { kind: "comment", body: display(body, 12_000, request.config.safe_markdown) };
  }
  if (task === "audit") return validateAudit(request, result);
  if (task === "slash" && request.edit_path) return validateEdit(request, request.edit_path, result);
  require(task === "i18n-missing" || task === "i18n-quality", "Invalid inference task");
  return validateCatalogs(request, task, result);
}
