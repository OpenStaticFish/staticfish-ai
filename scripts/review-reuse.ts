import { answerSchemas } from "./contracts";
import type { Request } from "./contracts";
import { GitHub } from "./github";
import type { Comment } from "./github";
import { privateKey } from "./review-diff";
import { byteCount, clearState, digest, env, InputError, loadJson, output, readRequest, saveState, summary } from "./runtime";
import { validate } from "./validate";

const cacheLine = /^<!-- staticfish:review:([0-9a-f]{40}):([0-9a-f]{40}) -->\n<!-- staticfish:review-cache:v1:([0-9a-f]{64}):([A-Za-z0-9+/]+={0,2}) -->\n/;
type Review = ReturnType<typeof answerSchemas.review.parse>;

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
  return body.replace(cacheLine, (_, base, head) => `<!-- staticfish:review:${base}:${head} -->\n`);
}

export function reviewCacheLine(request: Request, result: unknown, visibleComment: string): string {
  const answer = answerSchemas.review.safeParse(result);
  if (!answer.success || privateKey.test(answer.data.body)) return "";
  const encoded = Buffer.from(JSON.stringify(answer.data)).toString("base64");
  const line = `<!-- staticfish:review-cache:v1:${reviewFingerprint(request)}:${encoded} -->\n`;
  // Avoid exceeding the comment limit when the formatted report is already large.
  return byteCount(visibleComment) + byteCount(line) <= 65_536 ? line : "";
}

export function findReusableReview(request: Request, comments: Comment[], appId: number): Review | undefined {
  if (request.task !== "review" || !request.number || !request.base || !request.head
    || !Number.isSafeInteger(appId) || appId <= 0) return;
  const fingerprint = reviewFingerprint(request);
  for (const comment of comments.toReversed()) {
    if (comment.user.type !== "Bot" || comment.performed_via_github_app?.id !== appId) continue;
    const match = cacheLine.exec(comment.body);
    if (!match || match[3] !== fingerprint) continue;
    try {
      const prior = answerSchemas.review.safeParse(loadJson(Buffer.from(match[4]!, "base64").toString("utf8")));
      if (!prior.success || prior.data.reviewed_sha !== match[2] || privateKey.test(prior.data.body)) continue;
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
  const appId = Number(process.env.APP_ID);
  if (!Number.isSafeInteger(appId) || appId <= 0) {
    console.log("StaticFish review reuse: publishing App ID unavailable; running fresh inference");
    return;
  }
  const repo = env("GITHUB_REPOSITORY");
  if (request.task !== "review" || !request.number || request.repo !== repo || request.run_id !== env("GITHUB_RUN_ID")) return;
  let comments: Comment[];
  try {
    comments = new GitHub(repo).list<Comment>(`/issues/${request.number}/comments?per_page=100`);
  } catch (error) {
    if (!(error instanceof InputError || error instanceof SyntaxError)) throw error;
    console.log("StaticFish review reuse: previous comments unavailable; running fresh inference");
    return;
  }
  const review = findReusableReview(request, comments, appId);
  if (!review) {
    console.log("StaticFish review reuse: no verified matching review; running fresh inference");
    return;
  }
  saveState("result.json", review);
  output("reused", "true");
  console.log("StaticFish review reuse: verified matching review; skipping inference");
  summary("Reused the code findings from a verified StaticFish App review. Publication refreshes CI evidence and evaluates the merge gate.");
}
