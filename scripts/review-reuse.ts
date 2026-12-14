import { answerSchemas } from "./contracts";
import type { Request } from "./contracts";
import { GitHub } from "./github";
import type { Comment } from "./github";
import { privateKey } from "./review-diff";
import { byteCount, clearState, digest, env, InputError, loadJson, output, readRequest, saveState, summary } from "./runtime";
import { validate } from "./validate";

const cacheLine = /^<!-- staticfish:review:([0-9a-f]{40}):([0-9a-f]{40}) -->\n<!-- staticfish:review-cache:v2:([0-9a-f]{64}):([A-Za-z0-9+/]+={0,2}) -->\n/;
const incrementalLine = /^<!-- staticfish:review-incremental:v2:([A-Za-z0-9+/]+={0,2}) -->\n/;
type Review = ReturnType<typeof answerSchemas.review.parse>;

function encode(value: unknown) {
  return Buffer.from(Bun.gzipSync(Buffer.from(JSON.stringify(value)))).toString("base64");
}

function decode(value: string) {
  try {
    return loadJson(Buffer.from(Bun.gunzipSync(Buffer.from(value, "base64"))).toString());
  } catch {
    throw new InputError("Invalid review cache");
  }
}

function latestReview(comments: Comment[], appId: number): Comment | undefined {
  const candidates = comments.filter((comment) => comment.user.type === "Bot"
    && comment.performed_via_github_app?.id === appId
    && /^<!-- staticfish:review:[0-9a-f]{40}:[0-9a-f]{40} -->\n/.test(comment.body));
  candidates.sort((a, b) => {
    const aTime = Date.parse(a.updated_at ?? "");
    const bTime = Date.parse(b.updated_at ?? "");
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return bTime - aTime;
    return b.id - a.id;
  });
  // GitHub timestamps have second precision. Do not choose between ambiguous
  // simultaneous updates, which could discard findings from the newer report.
  if (candidates.length > 1 && candidates[0]!.updated_at
    && candidates[0]!.updated_at === candidates[1]!.updated_at) return;
  return candidates[0];
}

function sections(diff: string): Map<string, string> | undefined {
  if (!diff.startsWith("diff --git ")) return;
  const result = new Map<string, string>();
  for (const section of diff.split(/(?=^diff --git )/m)) {
    const header = digest(section.split("\n", 1)[0]!).slice(0, 32);
    if (result.has(header)) return;
    result.set(header, section);
  }
  return result;
}

function incrementalFingerprint(request: Request): string {
  const { diff, head, base, previous_reviews, ...inputs } = request.data;
  return digest(JSON.stringify({
    version: 1, repo: request.repo, number: request.number, base_ref: request.base_ref ?? request.default,
    implementation: request.shared_sha, profile: request.profile, custom_model: request.custom_model,
    config: request.config, config_blob: request.config_blob, overlay: request.overlay,
    prompt_override: request.prompt_override, inputs,
  }));
}

export function reviewFingerprint(request: Request): string {
  // History helps find fixes during a fresh review. It naturally changes after
  // publication, so it isn't a property of the code being reviewed.
  const { head, base, previous_reviews, ...inputs } = request.data;
  return digest(JSON.stringify({
    version: 1, repo: request.repo, number: request.number, base_ref: request.base_ref ?? request.default,
    implementation: request.shared_sha, profile: request.profile, custom_model: request.custom_model,
    config: request.config, config_blob: request.config_blob, overlay: request.overlay,
    prompt_override: request.prompt_override, inputs,
  }));
}

export function reviewHistory(body: string): string {
  const match = cacheLine.exec(body);
  if (!match) return body.replace(/^<!-- staticfish:review-(?:cache|incremental):v1:[^\n]+ -->\n/gm, "");
  return `<!-- staticfish:review:${match[1]}:${match[2]} -->\n`
    + body.slice(match[0].length).replace(incrementalLine, "");
}

export function reviewCacheLine(request: Request, result: unknown, visibleComment: string): string {
  if ((request.data.omitted_files ?? 0) > 0) return "";
  const answer = answerSchemas.review.safeParse(result);
  if (!answer.success || privateKey.test(answer.data.body)) return "";
  const line = `<!-- staticfish:review-cache:v2:${reviewFingerprint(request)}:${encode(answer.data)} -->\n`;
  const files = sections(request.data.diff ?? "");
  const incremental = files ? `<!-- staticfish:review-incremental:v2:${encode({
    fingerprint: incrementalFingerprint(request),
    files: [...files].map(([header, patch]) => [header, digest(patch)]),
  })} -->\n` : "";
  // Avoid exceeding the comment limit when the formatted report is already large.
  if (byteCount(visibleComment) + byteCount(line) > 65_536) return "";
  return byteCount(visibleComment) + byteCount(line) + byteCount(incremental) <= 65_536 ? line + incremental : line;
}

export function findIncrementalReview(request: Request, comments: Comment[], appId: number):
  { prior: Review; diff: string } | undefined {
  if (request.task !== "review" || !request.number || !request.base || !request.head
    || (request.data.omitted_files ?? 0) > 0 || !Number.isSafeInteger(appId) || appId <= 0) return;
  const current = sections(request.data.diff ?? "");
  if (!current) return;
  const latest = latestReview(comments, appId);
  for (const comment of latest ? [latest] : []) {
    const match = cacheLine.exec(comment.body);
    if (!match) return;
    const extra = incrementalLine.exec(comment.body.slice(match[0].length));
    if (!extra) return;
    try {
      const cache = decode(extra[1]!) as
        { fingerprint?: unknown; files?: unknown };
      if (cache.fingerprint !== incrementalFingerprint(request) || !Array.isArray(cache.files)) return;
      const old = new Map<string, string>();
      let invalid = false;
      for (const pair of cache.files) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string"
          || typeof pair[1] !== "string" || !/^[0-9a-f]{64}$/.test(pair[1]) || old.has(pair[0])) {
          invalid = true;
          break;
        }
        old.set(pair[0], pair[1]);
      }
      // A removed patch may contain fixes or interactions absent from the current diff.
      if (invalid || [...old.keys()].some((header) => !current.has(header))) return;
      const prior = answerSchemas.review.safeParse(decode(match[4]!));
      if (!prior.success || prior.data.reviewed_sha !== match[2] || privateKey.test(prior.data.body)) return;
      validate({ ...request, head: prior.data.reviewed_sha }, prior.data);
      const changed = [...current].filter(([header, patch]) => old.get(header) !== digest(patch))
        .map(([, patch]) => patch).join("");
      if (changed) return { prior: prior.data, diff: changed };
    } catch (error) {
      if (!(error instanceof InputError || error instanceof SyntaxError || error instanceof TypeError)) throw error;
    }
  }
}

export function findReusableReview(request: Request, comments: Comment[], appId: number): Review | undefined {
  if (request.task !== "review" || !request.number || !request.base || !request.head
    || (request.data.omitted_files ?? 0) > 0 || !Number.isSafeInteger(appId) || appId <= 0) return;
  const fingerprint = reviewFingerprint(request);
  const latest = latestReview(comments, appId);
  for (const comment of latest ? [latest] : []) {
    const match = cacheLine.exec(comment.body);
    if (!match || match[3] !== fingerprint) return;
    try {
      const prior = answerSchemas.review.safeParse(decode(match[4]!));
      if (!prior.success || prior.data.reviewed_sha !== match[2] || privateKey.test(prior.data.body)) return;
      const review = { ...prior.data, reviewed_sha: request.head };
      // Refresh the standard Markdown metadata line. Findings and citations are unchanged.
      review.body = review.body.replace(/^- \*\*Reviewed Commit SHA:\*\* `[0-9a-f]{40}`$/m,
        `- **Reviewed Commit SHA:** \`${request.head}\``);
      validate(request, review);
      return review;
    } catch (error) {
      if (!(error instanceof InputError || error instanceof SyntaxError)) throw error;
    }
  }
}

export function reuseReview(): void {
  clearState("result.json");
  const request = readRequest();
  if (request.full_review) {
    console.log("StaticFish review reuse: explicit full review requested");
    return;
  }
  const appId = Number(process.env.APP_ID);
  if (!Number.isSafeInteger(appId) || appId <= 0) {
    console.log("StaticFish review reuse: publishing App ID unavailable; no verified baseline");
    noBaseline(request);
    return;
  }
  const repo = env("GITHUB_REPOSITORY");
  if (request.task !== "review" || !request.number || request.repo !== repo || request.run_id !== env("GITHUB_RUN_ID")) return;
  let comments: Comment[];
  try {
    comments = new GitHub(repo).list<Comment>(`/issues/${request.number}/comments?per_page=100`);
  } catch (error) {
    if (!(error instanceof InputError || error instanceof SyntaxError)) throw error;
    console.log("StaticFish review reuse: previous comments unavailable; no verified baseline");
    noBaseline(request);
    return;
  }
  const review = findReusableReview(request, comments, appId);
  if (!review) {
    const incremental = findIncrementalReview(request, comments, appId);
    if (incremental) {
      saveState("request.json", { ...request, incremental_prior: incremental.prior,
        data: { ...request.data, diff: incremental.diff } });
      console.log("StaticFish review reuse: verified baseline; reviewing changed patch sections incrementally");
      return;
    }
    console.log("StaticFish review reuse: no verified matching review; starting one pinned review session");
    return;
  }
  saveState("result.json", review);
  output("reused", "true");
  console.log("StaticFish review reuse: verified matching review; skipping inference");
  summary("Reused the code findings from a verified StaticFish App review. Publication refreshes CI evidence and evaluates the merge gate.");
}

function noBaseline(request: Request): void {
  if (request.full_review) return;
  const reason = "Unable to verify the publishing App or review history.";
  saveState("result.json", { incomplete: true, reason });
  output("reused", "true");
  summary(`Incomplete review: ${reason}`);
}
