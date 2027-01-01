import { textLimit } from "./contracts";
import { env, InputError, loadJson, require } from "./runtime";

export interface Actor {
  login: string;
  type: string;
}

export interface Subject {
  number: number;
  title: string;
  body: string | null;
  state: string;
  locked?: boolean;
  user: Actor;
  labels?: { name: string }[];
}

export function issueText(issue: Issue): string {
  return JSON.stringify([issue.title, issue.body ?? ""]);
}

export interface Issue extends Subject {
  pull_request?: unknown;
}

interface IssueSearchResult extends Issue {
  html_url: string;
  pull_request?: { merged_at?: string | null };
}

interface Branch {
  ref: string;
  sha: string;
  repo: { full_name: string } | null;
}

export interface PullRequest extends Subject {
  draft: boolean;
  head: Branch;
  base: Branch;
  changed_files: number;
  additions: number;
  deletions: number;
}

export interface Comment {
  id: number;
  user: Actor;
  body: string;
  updated_at?: string;
  performed_via_github_app?: { id: number } | null;
}

export interface BlobEntry {
  path: string;
  mode: string;
  sha: string;
  size: number;
}

export const writePermissions = new Set(["admin", "maintain", "write"]);

interface Options {
  token?: string;
  body?: unknown;
  method?: string;
  headers?: string[];
  pages?: boolean;
  missingOk?: boolean;
}

export function gh(endpoint: string, options: Options = {}): string | null {
  const args = ["gh", "api", endpoint];
  // Request a record per line; older gh versions do not support --slurp.
  if (options.pages) args.push("--paginate", "--jq", ".[] | @json");
  if (options.method) args.push("--method", options.method);
  for (const header of options.headers ?? []) args.push("-H", header);
  if (options.body !== undefined) args.push("--input", "-");
  const result = Bun.spawnSync(args, {
    env: options.token ? { ...process.env, GH_TOKEN: options.token } : process.env,
    stdin: options.body === undefined ? null : Buffer.from(JSON.stringify(options.body)),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (!result.success) {
    if (options.missingOk && result.stderr.toString().includes("(HTTP 404)")) return null;
    throw new InputError("GitHub API request failed; check repository, installation, and token permissions");
  }
  return result.stdout.toString();
}

export function parsePages<T>(text: string): T[] {
  return text.trim().split("\n").filter(Boolean).map((line) => loadJson(line) as T);
}

export class GitHub {
  constructor(readonly repo: string) {}

  get<T>(path: string): T {
    const token = path.startsWith("/actions/") ? process.env.ACTIONS_READ_TOKEN : undefined;
    return loadJson(gh(`repos/${this.repo}${path}`, token ? { token } : {})!) as T;
  }

  maybeGet<T>(path: string): T | null {
    const text = gh(`repos/${this.repo}${path}`, { missingOk: true });
    return text === null ? null : loadJson(text) as T;
  }

  list<T>(path: string): T[] {
    return parsePages<T>(gh(`repos/${this.repo}${path}`, { pages: true })!);
  }

  searchIssues(keywords: string[], type: "issue" | "pull-request", state: "open" | "closed"): IssueSearchResult[] {
    const terms = keywords.map((keyword) => `"${keyword}"`).join(" OR ");
    const query = `repo:${this.repo} is:${type} is:${state} in:title,body (${terms})`;
    const params = new URLSearchParams({ q: query, advanced_search: "true", per_page: "6" });
    return (loadJson(gh(`search/issues?${params}`)!) as { items: IssueSearchResult[] }).items;
  }

  write(path: string, body: unknown, method = "POST"): void {
    gh(`repos/${this.repo}${path}`, { body, method });
  }

  squash(number: number, head: string): boolean {
    const result = gh(`repos/${this.repo}/pulls/${number}/merge`, {
      method: "PUT", body: { sha: head, merge_method: "squash" }, token: env("MERGE_TOKEN"),
    });
    return (loadJson(result!) as { merged: boolean }).merged === true;
  }

  head(branch: string): string {
    const path = branch.split("/").map(encodeURIComponent).join("/");
    return this.get<{ object: { sha: string } }>(`/git/ref/heads/${path}`).object.sha;
  }

  files(revision: string): Map<string, BlobEntry> {
    const tree = this.get<{ truncated: boolean; tree: BlobEntry[] }>(`/git/trees/${revision}?recursive=1`);
    require(!tree.truncated, "Repository tree is too large for a complete snapshot");
    return new Map(tree.tree.filter((entry) => ["100644", "100755"].includes(entry.mode))
      .map((entry) => [entry.path, entry]));
  }

  text(entry: BlobEntry, limit = textLimit): string {
    require(entry.size <= limit, "Repository file exceeds the configured context limit");
    const blob = this.get<{ content: string }>(`/git/blobs/${entry.sha}`);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(blob.content, "base64"));
  }

  permission(login: string): string {
    return this.get<{ permission: string }>(`/collaborators/${encodeURIComponent(login)}/permission`).permission;
  }

  userCreated(login: string): string {
    return (loadJson(gh(`users/${encodeURIComponent(login)}`)!) as { created_at: string }).created_at;
  }
}
