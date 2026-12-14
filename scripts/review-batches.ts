import { answerSchemas } from "./contracts";
import type { Request } from "./contracts";
import { byteCount, parse, require } from "./runtime";
import { validate } from "./validate";

type Review = ReturnType<typeof answerSchemas.review.parse>;
type Verdict = Omit<Review, "body" | "reviewed_sha">;
export type ReviewPass =
  | { kind: "batch"; index: number; total: number }
  | { kind: "summary"; reviews: Review[]; verdict: Verdict; round: number; index: number; total: number };

function jsonBytes(value: unknown): number {
  return byteCount(JSON.stringify(value));
}

function pack<T>(items: Iterable<T>, budget: number, cost: (item: T) => number): T[][] {
  const groups: T[][] = [];
  let group: T[] = [];
  let size = 0;
  for (const item of items) {
    const bytes = cost(item);
    require(bytes <= budget, "Review input cannot fit in a model request with this PR metadata");
    if (size + bytes > budget) {
      groups.push(group);
      group = [];
      size = 0;
    }
    group.push(item);
    size += bytes;
  }
  if (group.length) groups.push(group);
  return groups;
}

function* fileSections(diff: string): Generator<string> {
  let start = 0;
  for (const { index } of diff.matchAll(/^diff --git /gm)) {
    if (index > start) yield diff.slice(start, index);
    start = index;
  }
  if (start < diff.length) yield diff.slice(start);
}

function* excerpts(diff: string, budget: number): Generator<string> {
  for (const file of fileSections(diff)) {
    if (jsonBytes(file) - 2 <= budget) {
      yield file;
      continue;
    }
    const header = file.slice(0, 4096).split("\n", 1)[0];
    let hunk = "";
    let line = 1;
    let start = 0;
    while (start < file.length) {
      const atLineStart = start === 0 || file[start - 1] === "\n";
      const anchor = atLineStart && file.startsWith("@@ ", start) ? "" : hunk;
      const prefix = start ? `StaticFish continuation: ${header}; patch line ${line}`
        + `${atLineStart ? "" : " (mid-line)"}\n${anchor}` : "";
      const remaining = budget - (jsonBytes(prefix) - 2);
      require(remaining >= 16, "Review patch context cannot fit in a model request");
      let low = start;
      let high = Math.min(start + remaining, file.length);
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (jsonBytes(file.slice(start, middle)) - 2 <= remaining) low = middle;
        else high = middle - 1;
      }
      let end = low;
      if (end < file.length) {
        const window = file.slice(start, end);
        const hunkBoundary = window.lastIndexOf("\n@@ ");
        const boundary = hunkBoundary >= window.length / 2 ? hunkBoundary : window.lastIndexOf("\n");
        if (boundary >= window.length / 2) end = start + boundary + 1;
        // Keep surrogate pairs together when a single patch line exceeds the budget.
        if (/[\uDC00-\uDFFF]/.test(file[end]!)) end--;
      }
      const text = file.slice(start, end);
      yield prefix + text;
      for (const match of text.matchAll(/^(?:@@ [^\n]*\n)|\n/gm)) {
        if (match[0].startsWith("@@ ") && (match.index > 0 || atLineStart)) {
          hunk = match[0].slice(0, 4096).trimEnd() + "\n";
        }
        line++;
      }
      start = end;
    }
  }
}

export function reviewBatches(diff: string, budget: number): string[] {
  return pack(excerpts(diff, budget), budget, (excerpt) => jsonBytes(excerpt) - 2)
    .map((sections) => sections.join(""));
}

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

function conservativeVerdict(reviews: Review[]): Verdict {
  const verdict: Verdict = { recommendation: "MERGE", confidence: 100, critical: 0, high: 0, medium: 0 };
  for (const review of reviews) {
    if (rank[review.recommendation] > rank[verdict.recommendation]) verdict.recommendation = review.recommendation;
    verdict.confidence = Math.min(verdict.confidence, review.confidence);
    verdict.critical = Math.max(verdict.critical, review.critical);
    verdict.high = Math.max(verdict.high, review.high);
    verdict.medium = Math.max(verdict.medium, review.medium);
  }
  return verdict;
}

export function reviewInBatches(request: Request, batches: string[], budget: number,
  run: (request: Request, pass: ReviewPass) => unknown): Review {
  function review(input: Request, pass: ReviewPass): Review {
    const result = run(input, pass);
    validate(request, result);
    return parse(answerSchemas.review, result, "Invalid review verdict");
  }

  let reviews = batches.map((diff, index) =>
    review({ ...request, data: { ...request.data, diff } }, { kind: "batch", index: index + 1, total: batches.length }));
  const metadata = { ...request, data: { ...request.data, diff: undefined } };
  let round = 0;
  while (reviews.length > 1) {
    round++;
    const groups = pack(reviews, budget, (result) => jsonBytes(result) + 1);
    require(groups.length < reviews.length, "Review reports cannot be consolidated within a model request");
    const total = groups.filter((group) => group.length > 1).length;
    let index = 0;
    reviews = groups.map((group) => {
      if (group.length === 1) return group[0]!;
      const verdict = conservativeVerdict(group);
      const result = review(metadata, { kind: "summary", reviews: group, verdict, round, index: ++index, total });
      require(rank[result.recommendation] >= rank[verdict.recommendation] && result.confidence <= verdict.confidence
        && result.critical >= verdict.critical && result.high >= verdict.high && result.medium >= verdict.medium,
      "Consolidated verdict is less conservative than its batch reviews");
      return result;
    });
  }
  return reviews[0]!;
}
