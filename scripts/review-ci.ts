import type { Request } from "./contracts";
import type { GitHub } from "./github";
import { checkedPath, InputError } from "./runtime";

interface WorkflowRun {
  id: number;
  path: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  pull_requests?: { number: number; head: { sha: string }; base: { sha: string } }[];
}

export function reviewCi(api: GitHub, request: Request): NonNullable<Request["review_ci"]> {
  const paths = (request.config.review_required_workflows ?? []).map((path) => checkedPath(path));
  let runs: WorkflowRun[];
  try {
    const response = api.get<{ workflow_runs: WorkflowRun[] }>(
      `/actions/runs?event=pull_request&head_sha=${request.head}&per_page=100`);
    runs = response.workflow_runs;
  } catch (error) {
    if (!(error instanceof InputError || error instanceof SyntaxError)) throw error;
    console.log("StaticFish review CI: workflow run evidence unavailable");
    runs = [];
  }

  const currentHead = runs.filter((run) => run.head_sha === request.head).sort((a, b) => b.id - a.id);
  const exactPair = (run: WorkflowRun) => run.pull_requests?.some((pr) =>
    pr.number === request.number && pr.head.sha === request.head && pr.base.sha === request.base);
  console.log(`StaticFish review CI: ${currentHead.filter(exactPair).length} workflow run(s) verified for this head and base`);
  return Object.fromEntries(paths.map((path) => {
    // An unverified or pending latest run must not fall back to an earlier success.
    const latest = currentHead.find((run) => run.path === path);
    const status = !latest || !exactPair(latest) ? "unverified" : latest.status !== "completed" ? "pending"
      : latest.conclusion === "success" ? "success" : "failed";
    return [path, status];
  }));
}
