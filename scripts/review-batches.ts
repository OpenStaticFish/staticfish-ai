import { answerSchemas } from "./contracts";
import type { Request } from "./contracts";
import { parse, require } from "./runtime";

type Review = ReturnType<typeof answerSchemas.review.parse>;
const rank = { MERGE: 0, "MERGE WITH FIXES": 1, "DO NOT MERGE": 2 };

export function combineIncremental(request: Request, prior: Review, result: unknown): Review {
  const next = parse(answerSchemas.review, result, "Invalid incremental review verdict");
  require(next.reviewed_sha === request.head, "Review response does not match the pinned head");
  return {
    reviewed_sha: next.reviewed_sha,
    recommendation: rank[prior.recommendation] >= rank[next.recommendation] ? prior.recommendation : next.recommendation,
    confidence: Math.min(prior.confidence, next.confidence),
    critical: Math.min(100, prior.critical + next.critical),
    high: Math.min(100, prior.high + next.high),
    medium: Math.min(100, prior.medium + next.medium),
    body: "## Incremental review\n\nChanged patch sections were reviewed against a verified prior review."
      + " Earlier findings remain unresolved until a full review verifies their resolution."
      + " Interactions with unchanged sections may be harder to verify.\n\n"
      + `## Preserved previous review\n\n${prior.body}\n\n## Review of changed patch sections\n\n${next.body}`,
  };
}
