import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gh } from "./github";
import type { PullRequest } from "./github";
import { env, InputError, readRequest, require } from "./runtime";

export const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

export function sensitivePath(path: string): boolean {
  const parts = path.toLowerCase().split("/");
  return parts.some((part) => /^(?:\.\.|\.git|\.ssh|\.npmrc|\.netrc|\.pypirc|\.aws|\.gnupg|\.docker|\.kube|secrets|prometheus-secrets|credentials|runtime|id_(?:rsa|ed25519|ecdsa|dsa))$|^\.(?:env|terraform)/.test(part))
    || /\.(?:vault|tfvars|tfstate|tfplan|pem|key|p12|pfx|kdbx|sqlite3?|db|jar|zip|tgz|gz)(?:\.|$)|-evidence\.json$/.test(parts.at(-1)!);
}

export function filterDiff(diff: string) {
  const sections = diff.split(/(?=^diff --git )/m);
  const patches = sections.filter((section) => {
    // Reject quoted and ambiguous path headers. Check both sides of a rename.
    const paths = /^diff --git a\/([A-Za-z0-9_@./-]+) b\/([A-Za-z0-9_@./-]+)\r?\n/.exec(section);
    return paths && !sensitivePath(paths[1]!) && !sensitivePath(paths[2]!)
      && (/^@@ /m.test(section) || (/^Binary files .* differ$/m.test(section)
        && /\.(png|ico|jpe?g|webp|gif|avif)$/i.test(paths[2]!)))
      && !privateKey.test(section) && !section.includes("\0");
  });
  return { diff: patches.join(""), omitted_files: sections.length - patches.length };
}

function complete(diff: string, pr: PullRequest): boolean {
  let files = 0;
  let inHunk = false;
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      files++;
      inHunk = false;
    } else if (line.startsWith("@@ ")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions++;
    else if (inHunk && line.startsWith("-")) deletions++;
  }
  return files > 0 && files === pr.changed_files && additions === pr.additions && deletions === pr.deletions;
}

export function pinnedDiff(repo: string, base: string, head: string, pr: PullRequest): string {
  try {
    const diff = gh(`repos/${repo}/compare/${base}...${head}`, { headers: ["Accept: application/vnd.github.diff"] });
    if (diff && complete(diff, pr)) return diff;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
  }

  // GitHub's compare response can be truncated or refuse a large diff. Compute it
  // from the pinned commits in a bare repository, without checking out PR code.
  const directory = mkdtempSync(join(env("RUNNER_TEMP"), "staticfish-diff-"));
  try {
    return fetchPinned(directory, repo, base, head, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function snapshot(): void {
  const request = readRequest();
  require(["review", "shadow"].includes(request.task) && request.repo === env("GITHUB_REPOSITORY")
    && request.run_id === env("GITHUB_RUN_ID") && request.base && request.head, "Invalid snapshot target");
  const directory = mkdtempSync(join(env("RUNNER_TEMP"), "staticfish-objects-"));
  fetchPinned(directory, request.repo, request.base, request.head, false);
  // Only a trusted path crosses the step boundary, never repository content.
  appendFileSync(env("GITHUB_ENV"), `REVIEW_OBJECTS=${directory}\n`);
}

function fetchPinned(directory: string, repo: string, base: string, head: string, patch: boolean): string {
  require(/^[\w.-]+\/[\w.-]+$/.test(repo), "Invalid GitHub repository");
  const gitEnv = {
    PATH: env("PATH"), HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  function git(args: string[], message: string, stdout: "pipe" | number = "pipe", authorization?: string): string {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: directory, stdin: null, stdout, stderr: "ignore", timeout: 240_000,
      env: authorization ? { ...gitEnv, STATICFISH_GIT_AUTH: authorization } : gitEnv,
    });
    require(result.success, message);
    return result.stdout?.toString() ?? "";
  }
  git(["init", "--bare", "--template="], "Could not initialize pinned diff repository");
  const authorization = `Authorization: Basic ${Buffer.from(`x-access-token:${env("GH_TOKEN")}`).toString("base64")}`;
  git(["--config-env=http.https://github.com/.extraheader=STATICFISH_GIT_AUTH", "-c", "http.followRedirects=false",
    "fetch", "--no-tags", "--no-recurse-submodules", `https://github.com/${repo}.git`, base, head],
  "Could not fetch the pinned PR commits", "pipe", authorization);
  const mergeBase = git(["merge-base", "--all", base, head], "Could not find the pinned PR merge base").trim();
  require(/^[0-9a-f]{40}$/.test(mergeBase), "Pinned PR has multiple merge bases; cannot verify the diff");
  if (!patch) return mergeBase;
  const path = join(directory, "review.diff");
  const fd = openSync(path, "wx", 0o600);
  try {
    git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--find-renames", mergeBase, head, "--"],
      "Could not compute the pinned PR diff", fd);
  } finally {
    closeSync(fd);
  }
  const diff = readFileSync(path, "utf8");
  require(diff, "Pinned PR diff is empty");
  return diff;
}
