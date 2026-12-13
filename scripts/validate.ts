import { isDeepStrictEqual } from "node:util";
import { structuredPatch } from "diff";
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

export function changedCatalog(before: unknown, source: unknown, after: unknown, mode: "i18n-missing" | "i18n-quality"): boolean {
  const old = catalogLeaves(before);
  const english = catalogLeaves(source);
  const next = catalogLeaves(after);
  if (mode === "i18n-missing") {
    require([...old].every(([key, value]) => next.has(key) && isDeepStrictEqual(next.get(key), value)),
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
  const { body, reviewed_sha, recommendation, confidence, critical, high, medium } =
    parse(answerSchemas.review, result, "Invalid review verdict");
  require(reviewed_sha === request.head, "Review response does not match the pinned head");
  const gate = request.config.review_gate;
  const passes = gate != null && typeof gate === "object"
    ? confidence >= gate.min_confidence && critical === 0
      && (gate.block_at === "critical" || high === 0)
      && (gate.block_at !== "medium" || medium === 0)
    : recommendation === "MERGE" && !critical && !high && !medium && confidence >= (gate ?? 0);
  let markdown = display(body, textLimit, request.config.safe_markdown);
  if (request.config.review_verdict_json) {
    require(!/```|~~~|reviewed_sha/i.test(body), "Put the verdict fields outside the Markdown body; use no fences");
    const verdict = {
      reviewed_sha,
      critical_issues: critical,
      high_priority_issues: high,
      medium_priority_issues: medium,
      overall_confidence_score: confidence,
      recommendation,
    };
    markdown = `${markdown.trimEnd()}\n\n## Machine Readable Verdict\n\n\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\``;
  }
  return { kind: "review", body: markdown, gate: gate != null, passes };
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

export function validate(request: Request, result: unknown): Plan {
  const task = request.task;
  if (task === "review" || task === "shadow") return validateReview(request, result);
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
