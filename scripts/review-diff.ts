import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { env, readRequest, require } from "./runtime";

export const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const imageAsset = /\.(?:png|ico|jpe?g|webp|gif|avif)$/i;
const modelAsset = /\.(?:blend|glb)$/i;

export function sensitivePath(path: string): boolean {
  const parts = path.toLowerCase().split("/");
  return parts.some((part) => /^(?:\.\.|\.git|\.ssh|\.npmrc|\.netrc|\.pypirc|\.aws|\.gnupg|\.docker|\.kube|secrets|prometheus-secrets|credentials|runtime|id_(?:rsa|ed25519|ecdsa|dsa))$|^\.(?:env|terraform)/.test(part))
    || /\.(?:vault|tfvars|tfstate|tfplan|pem|key|p12|pfx|kdbx|sqlite3?|db|jar|zip|tgz|gz)(?:\.|$)|-evidence\.json$/.test(parts.at(-1)!);
}

// Git's -z format supplies literal paths. --no-renames checks both endpoints independently.
export function blockedPatch(stats: string, diff: string): string | undefined {
  if (!diff || !stats) return "The merge-base diff is empty.";
  if (privateKey.test(diff)) return "The patch contains private key material.";
  if (diff.includes("\0")) return "The patch contains binary data.";
  for (const row of stats.split("\0")) {
    if (!row) continue;
    const fields = /^(-\t-|\d+\t\d+)\t(.+)$/.exec(row);
    if (!fields || sensitivePath(fields[2]!)) return "The patch contains a protected or invalid path.";
    if (fields[1] === "-\t-" && !imageAsset.test(fields[2]!) && !modelAsset.test(fields[2]!))
      return "The patch contains an unsupported binary file.";
  }
}

export function snapshot(): void {
  const request = readRequest();
  require(["review", "shadow"].includes(request.task) && request.repo === env("GITHUB_REPOSITORY")
    && request.run_id === env("GITHUB_RUN_ID") && request.base && request.head, "Invalid snapshot target");
  const directory = mkdtempSync(join(env("RUNNER_TEMP"), "staticfish-objects-"));
  const { repo, base, head } = request;
  require(/^[\w.-]+\/[\w.-]+$/.test(repo), "Invalid GitHub repository");
  const gitEnv = {
    PATH: env("PATH"), HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  function git(args: string[], message: string, authorization?: string, stdin?: Buffer) {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: directory, stdin: stdin ?? null, stdout: "pipe", stderr: "ignore", timeout: 240_000,
      env: authorization ? { ...gitEnv, STATICFISH_GIT_AUTH: authorization } : gitEnv,
    });
    require(result.success, message);
    return result.stdout;
  }
  git(["init", "--bare", "--template="], "Could not initialize pinned diff repository");
  const authorization = `Authorization: Basic ${Buffer.from(`x-access-token:${env("GH_TOKEN")}`).toString("base64")}`;
  git(["--config-env=http.https://github.com/.extraheader=STATICFISH_GIT_AUTH", "-c", "http.followRedirects=false",
    "fetch", "--no-tags", "--no-recurse-submodules", `https://github.com/${repo}.git`, base, head],
  "Could not fetch the pinned PR commits", authorization);
  const mergeBase = git(["merge-base", "--all", base, head], "Could not find the pinned PR merge base").toString().trim();
  require(/^[0-9a-f]{40}$/.test(mergeBase), "Pinned PR has multiple merge bases; cannot verify the diff");
  const diff = git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--find-renames", mergeBase, head, "--"],
    "Could not compute pinned diff").toString();
  const stats = git(["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", mergeBase, head, "--"],
    "Could not list changes").toString();
  const blocked = blockedPatch(stats, diff);
  if (blocked) {
    appendFileSync(env("GITHUB_ENV"), `REVIEW_BLOCKED=${blocked}\n`);
    return;
  }
  const project = mkdtempSync(join(env("RUNNER_TEMP"), "staticfish-source-"));
  const directories = new Set([project]);
  function write(path: string, content: string | Buffer) {
    const file = join(project, path);
    require(file.startsWith(`${project}/`), "Invalid snapshot path");
    for (let dir = dirname(file); !directories.has(dir); dir = dirname(dir)) directories.add(dir);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { flag: "wx", mode: 0o400 });
  }
  write("changes.txt", stats.replaceAll("\0", "\n"));
  write("review.diff", diff);
  const history = git(["log", "--format=%H %P %s", `${base}..${head}`], "Could not read pinned history").toString();
  if (!privateKey.test(history)) write("history.txt", history);

  // Export raw regular blobs, never a checkout: no filters, hooks, links or submodules.
  for (const [name, sha] of Object.entries({ base, head })) {
    const tree = git(["ls-tree", "-rz", sha], "Could not list pinned files").toString();
    const files = tree.split("\0").flatMap((entry) => {
      const match = /^100(?:644|755) blob ([a-f0-9]{40})\t([^\r\n]+)$/.exec(entry);
      if (!match) return [];
      const path = match[2]!;
      // Keep both revisions out of the source workspace, even if one blob has no NUL.
      if (modelAsset.test(path)) return [];
      if (sensitivePath(path) || path.split("/").some((part) => !part || part === "."
        || /^(?:\.opencode|\.agents|\.claude|\.gitignore|\.ignore|\.rgignore|opencode\.jsonc?|agents\.md|claude\.md|skill\.md)$/i.test(part))) return [];
      return [{ path, id: match[1]! }];
    });
    const ids = Buffer.from(files.map(({ id }) => id + "\n").join(""));
    const blobs = git(["cat-file", "--batch"], "Could not read pinned files", undefined, ids);
    let offset = 0;
    for (const { path, id } of files) {
      const end = blobs.indexOf(10, offset);
      const header = blobs.toString("ascii", offset, end);
      require(header.startsWith(`${id} blob `), "Invalid Git blob");
      const size = Number(header.split(" ")[2]);
      const content = blobs.subarray(end + 1, end + 1 + size);
      offset = end + size + 2;
      require(offset <= blobs.length, "Truncated Git blob");
      if (!content.includes(0) && !privateKey.test(content.toString())) write(`${name}/${path}`, content);
    }
  }
  for (const dir of directories) chmodSync(dir, 0o500);
  appendFileSync(env("GITHUB_ENV"), `REVIEW_SOURCE=${project}\n`);
}
