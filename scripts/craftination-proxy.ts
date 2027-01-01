import { createHash } from "node:crypto";

// Pin the exact approved URL bytes without publishing the private hostname.
const endpoint = "7277bf3818f4f91a802d0a2a27835f36e81a9ed1b284bf28ef21956a622eb225";

export function eligible(e: NodeJS.ProcessEnv) {
  return e.GITHUB_REPOSITORY_ID === "1100057461" && e.GITHUB_REPOSITORY_OWNER_ID === "255501654"
    && e.REVIEW_ENVIRONMENT === "staticfish" && e.TASK === "review"
    && (e.GITHUB_EVENT_NAME === "workflow_dispatch" || e.GITHUB_EVENT_NAME === "pull_request_target")
    && !!e.PROXY_KEY?.trim();
}

export function validProxy(e: NodeJS.ProcessEnv) {
  return eligible(e) && !!e.PROXY_BASE_URL
    && createHash("sha256").update(e.PROXY_BASE_URL, "utf8").digest("hex") === endpoint;
}

if (import.meta.main && !validProxy(process.env)) {
  console.error("Craftination review proxy configuration rejected");
  process.exitCode = 1;
}
