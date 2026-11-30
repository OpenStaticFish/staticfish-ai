import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gh } from "./github";
import type { PullRequest } from "./github";
import { env, InputError, require } from "./runtime";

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
  require(/^[\w.-]+\/[\w.-]+$/.test(repo), "Invalid GitHub repository");
  const directory = mkdtempSync(join(env("RUNNER_TEMP"), "staticfish-diff-"));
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
  try {
    git(["init", "--bare", "--template="], "Could not initialize pinned diff repository");
    const authorization = `Authorization: Basic ${Buffer.from(`x-access-token:${env("GH_TOKEN")}`).toString("base64")}`;
    git(["--config-env=http.https://github.com/.extraheader=STATICFISH_GIT_AUTH", "-c", "http.followRedirects=false",
      "fetch", "--no-tags", "--no-recurse-submodules", `https://github.com/${repo}.git`, base, head],
    "Could not fetch the pinned PR commits", "pipe", authorization);
    const mergeBase = git(["merge-base", "--all", base, head], "Could not find the pinned PR merge base").trim();
    require(/^[0-9a-f]{40}$/.test(mergeBase), "Pinned PR has multiple merge bases; cannot verify the diff");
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
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
