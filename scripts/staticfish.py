#!/usr/bin/env python3
"""Collect trusted context, run isolated inference, and publish validated results."""

import base64
import difflib
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
VERSION = "2.3.0"
PROFILES = {
    "chattybox-review": ("cliproxyapi", "gpt-6.1-sol", "medium", {"service_tier": "priority"}),
    "chattybox-default": ("cliproxyapi", "gpt-6.1-terra", "", {}),
    "zigcraft": ("zigcraft", "gpt-6.2-sol", "medium", {"store": False}),
}
TASKS = {"review", "shadow", "evidence", "triage", "slash", "audit",
         "i18n-missing", "i18n-quality", "smoke"}
SHA = re.compile(r"[0-9a-f]{40}")
PATH = re.compile(r"[A-Za-z0-9_@.-]+(?:/[A-Za-z0-9_@.-]+)*")
PLACEHOLDER = re.compile(r"(?<!\\)\{([A-Za-z_][\w.-]*)\s*(?:\}|,)|%(\d+\$)?[sdif]")
TEXT_LIMIT = 24_000
CONTEXT_LIMIT = 240_000
GRAPHQL_COMMIT = """
mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}
"""


class InputError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise InputError(message)


def json_decoder():
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), "Duplicate JSON keys")
        return obj

    return json.JSONDecoder(object_pairs_hook=unique)


def load_json(text):
    return json_decoder().decode(text.lstrip())


def paginated_items(text):
    # Older gh releases concatenate these arrays without --slurp support.
    decoder = json_decoder()
    remaining = text.lstrip()
    while remaining:
        page, end = decoder.raw_decode(remaining)
        require(isinstance(page, list), "Expected an array from a paginated GitHub endpoint")
        yield from page
        remaining = remaining[end:].lstrip()


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def checked_path(path, editable=False):
    require(isinstance(path, str) and PATH.fullmatch(path)
            and all(part not in {".", ".."} for part in path.split("/")), "Invalid repository path")
    if editable:
        parts = [part.lower() for part in path.split("/")]
        require(all(not part.startswith(".") for part in parts)
                and parts[-1] not in {"agents.md", "claude.md", "opencode.json", "opencode.jsonc"},
                "Protected path cannot be edited")
    return path


def work_path(name):
    directory = Path(os.environ["RUNNER_TEMP"]) / "staticfish"
    directory.mkdir(mode=0o700, exist_ok=True)
    return directory / name


def read_state(name):
    return load_json(work_path(name).read_text())


def save_state(name, value):
    work_path(name).write_text(encode(value))


def output(key, value):
    with open(os.environ["GITHUB_OUTPUT"], "a") as file:
        file.write(f"{key}={value}\n")


def summary(text):
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as file:
        file.write(f"## StaticFish AI\n\n{text}\n\n")


def gh(endpoint, *, body=None, method=None, headers=(), pages=False, missing_ok=False):
    args = ["gh", "api", endpoint]
    if pages:
        args += ["--paginate"]
    if method:
        args += ["--method", method]
    for header in headers:
        args += ["-H", header]
    if body is not None:
        args += ["--input", "-"]
    result = subprocess.run(args, input=encode(body) if body is not None else None,
                            text=True, capture_output=True, timeout=60)
    if result.returncode:
        if missing_ok and "(HTTP 404)" in result.stderr:
            return None
        raise InputError("GitHub API request failed; check repository, installation, and token permissions")
    return result.stdout


class GitHub:
    def __init__(self, repo):
        self.repo = repo

    def get(self, path="", *, pages=False, missing_ok=False):
        text = gh(f"repos/{self.repo}{path}", pages=pages, missing_ok=missing_ok)
        if text is None:
            return None
        return list(paginated_items(text)) if pages else load_json(text)

    def write(self, path, body, method="POST"):
        return load_json(gh(f"repos/{self.repo}{path}", method=method, body=body))

    def head(self, branch):
        return self.get(f"/git/ref/heads/{quote(branch, safe='/')}")["object"]["sha"]

    def files(self, revision):
        tree = self.get(f"/git/trees/{revision}?recursive=1")
        require(not tree.get("truncated"), "Repository tree is too large for a complete snapshot")
        return {entry["path"]: entry for entry in tree["tree"]
                if entry["mode"] == "100644" or entry["mode"] == "100755"}

    def text(self, entry, limit=TEXT_LIMIT):
        require(entry["size"] <= limit, "Repository file exceeds the configured context limit")
        blob = self.get(f"/git/blobs/{entry['sha']}")
        return base64.b64decode(blob["content"]).decode("utf-8")

    def permission(self, login):
        return self.get(f"/collaborators/{quote(login, safe='')}/permission")["permission"]

    def user_created(self, login):
        return load_json(gh(f"users/{quote(login, safe='')}"))["created_at"]


def trusted_event(event, default):
    return os.environ["GITHUB_REF"] == f"refs/heads/{default}" and event != "pull_request"


def select_pr(api, event, default):
    supplied = event.get("pull_request")
    if supplied is None and event.get("issue", {}).get("pull_request"):
        supplied = {"number": event["issue"]["number"]}
    number = (supplied or {}).get("number") or int(os.environ.get("PR_NUMBER", "0"))
    require(number > 0, "A PR number is required")
    pr = api.get(f"/pulls/{number}")
    if (pr["draft"] or pr["state"] != "open" or pr["user"]["login"] == "dependabot[bot]"
            or (pr["head"]["repo"] or {}).get("full_name") != api.repo
            or pr["base"]["repo"]["full_name"] != api.repo or pr["base"]["ref"] != default):
        return None
    expected = (supplied or {}).get("head", {}).get("sha") or os.environ.get("HEAD_SHA")
    if os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch":
        require(bool(expected and SHA.fullmatch(expected)), "Manual review requires the exact head SHA")
    if (expected and pr["head"]["sha"] != expected
            or (supplied or {}).get("base", {}).get("sha", pr["base"]["sha"]) != pr["base"]["sha"]):
        return None
    return pr


def compact_subject(subject):
    return {"title": subject["title"][:300], "body": (subject.get("body") or "")[:10_000]}


def evidence_report(api, body):
    reports = []
    pattern = rf"https://github\.com/{re.escape(api.repo)}/actions/runs/([1-9]\d{{0,19}})(?:/artifacts/([1-9]\d{{0,19}}))?"
    for run, artifact in list(dict.fromkeys(re.findall(pattern, body)))[:12]:
        path = f"/actions/artifacts/{artifact}" if artifact else f"/actions/runs/{run}"
        report = {"run": run, "artifact": artifact or None}
        try:
            metadata = api.get(path, missing_ok=True)
        except InputError:
            metadata = None
        if not metadata or (artifact and str((metadata.get("workflow_run") or {}).get("id")) != run):
            report["access"] = "unverified"
        elif artifact:
            report.update(expired=metadata["expired"], name=metadata["name"],
                          run_head=metadata["workflow_run"].get("head_sha"))
        else:
            report.update(status=metadata["status"], conclusion=metadata["conclusion"],
                          run_head=metadata["head_sha"])
        reports.append(report)
    return reports


def review_context(api, request, pr, config):
    number = pr["number"]
    base, head = pr["base"]["sha"], pr["head"]["sha"]
    request.update(number=number, base=base, head=head)
    data = compact_subject(pr)
    data.update(base=base, head=head, evidence=evidence_report(api, pr.get("body") or ""))
    if request["task"] == "evidence":
        return data
    # Read the exact comparison rather than a moving pull request endpoint.
    diff = gh(f"repos/{api.repo}/compare/{base}...{head}",
              headers=["Accept: application/vnd.github.diff"])
    require(0 < len(diff.encode()) <= 150_000, "PR diff is empty or too large")
    require(len(re.findall(r"(?m)^diff --git ", diff)) == pr["changed_files"],
            "GitHub did not return the entire pinned diff")
    counter = {"add": 0, "delete": 0}
    in_hunk = False
    for line in diff.split("\n"):
        if line.startswith("diff --git "):
            in_hunk = False
        elif line.startswith("@@ "):
            in_hunk = True
        elif in_hunk and line.startswith("+"):
            counter["add"] += 1
        elif in_hunk and line.startswith("-"):
            counter["delete"] += 1
    require(counter == {"add": pr["additions"], "delete": pr["deletions"]},
            "GitHub diff is truncated or does not match the PR")
    authors = set(config.get("review_authors", ["staticfish-ai[bot]"]))
    comments = api.get(f"/issues/{number}/comments?per_page=100", pages=True)
    previous = [c["body"] for c in comments if c["user"]["login"] in authors
                and ("<!-- staticfish:review:" in c["body"] or "review" in c["body"].lower())]
    data.update(diff=diff, previous_reviews=[body[:8000] for body in previous[-2:]])
    return data


def source_excerpt(api, tree, prefixes):
    require(isinstance(prefixes, list) and all(checked_path(path) for path in prefixes),
            "Expected a list of repository paths")
    output = {}
    size = 0
    for path, entry in sorted(tree.items()):
        if not any(path == prefix or path.startswith(prefix + "/") for prefix in prefixes):
            continue
        if (any(part.startswith(".") for part in path.split("/"))
                or Path(path).suffix.lower() in {".pem", ".key", ".p12", ".pfx"}
                or entry["size"] > TEXT_LIMIT or len(output) >= 30):
            continue
        if size + entry["size"] > 100_000:
            continue
        try:
            output[path] = api.text(entry)
        except UnicodeDecodeError:
            continue
        size += entry["size"]
    return output


def slash_context(api, event, request, config, tree):
    comment = event["comment"]
    command = re.search(r"(?<!\S)/(?:oc|opencode|staticfish)(?!\S)\s+(.+)", comment["body"], re.S)
    if not command or comment["user"]["type"] != "User":
        return None
    login = comment["user"]["login"]
    if api.permission(login) not in {"write", "maintain", "admin"}:
        return None
    is_pr = bool(event["issue"].get("pull_request"))
    subject = select_pr(api, event, request["default"]) if is_pr else event["issue"]
    if subject is None:
        return None
    instruction = command[1].strip()
    request.update(number=subject["number"], actor=login, comment_id=comment["id"],
                   comment_digest=digest(comment["body"]))
    if is_pr:
        request.update(head=subject["head"]["sha"], base=subject["base"]["sha"])
    data = compact_subject(subject)
    data["instruction"] = instruction[:8000]
    if re.match(r"edit(?:\s|$)", instruction):
        match = re.fullmatch(r"edit\s+(\S+)\s+(.+)", instruction, re.S)
        require(bool(match), "Expected: /staticfish edit PATH INSTRUCTIONS")
        path = checked_path(match[1], editable=True)
        roots = config.get("slash_edit_paths", [])
        require(any(path == root or path.startswith(root + "/") for root in roots),
                "This path is not enabled for slash edits")
        require(path in tree, "Slash edits require an existing tracked text file")
        if is_pr:
            pr_entry = api.files(request["head"]).get(path)
            require(pr_entry and pr_entry["sha"] == tree[path]["sha"], "PR already changes this file")
        request["edit_path"] = path
        data.update(path=path, file=api.text(tree[path]), instruction=match[2][:8000])
    else:
        data["files"] = source_excerpt(api, tree, config.get("context_paths", ["README.md"]))
    return data


def prepare():
    task, profile = os.environ["TASK"], os.environ["PROFILE"]
    require(task in TASKS and (profile in PROFILES or profile == "custom"), "Unknown task or model profile")
    custom_model = os.environ.get("CUSTOM_MODEL", "")
    require((profile == "custom" and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,79}", custom_model))
            or (profile in PROFILES and not custom_model), "Invalid model for the selected profile")
    event_name = os.environ["GITHUB_EVENT_NAME"]
    events = {
        "review": {"pull_request_target", "workflow_dispatch"},
        "shadow": {"workflow_dispatch"}, "evidence": {"workflow_dispatch"},
        "triage": {"issues"}, "slash": {"issue_comment"},
        "audit": {"schedule", "workflow_dispatch"}, "i18n-missing": {"workflow_dispatch"},
        "i18n-quality": {"workflow_dispatch"}, "smoke": {"workflow_dispatch"},
    }
    require(event_name in events[task], "Task is not supported for this event")
    event = load_json(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    api = GitHub(os.environ["GITHUB_REPOSITORY"])
    default = event["repository"]["default_branch"]
    require(trusted_event(event_name, default), "Run from the repository's trusted default branch")
    revision = os.environ["GITHUB_SHA"]
    require(bool(SHA.fullmatch(revision)), "Invalid source revision")
    request = dict(task=task, profile=profile, repo=api.repo, default=default, revision=revision,
                   shared_sha=os.environ["SHARED_SHA"], run_id=os.environ["GITHUB_RUN_ID"],
                   custom_model=custom_model)
    if task == "smoke":
        config, data, config_blob = {}, {}, None
    else:
        tree = api.files(revision)
        config_entry = tree.get(checked_path(os.environ["CONFIG_PATH"]))
        config = load_json(api.text(config_entry)) if config_entry else {}
        config_blob = config_entry["sha"] if config_entry else None
        require(isinstance(config, dict), "Repository config must be a JSON object")
        if task in {"review", "shadow", "evidence"}:
            pr = select_pr(api, event, default)
            if pr is None:
                return
            data = review_context(api, request, pr, config)
        elif task == "slash":
            if event["action"] != "created":
                return
            data = slash_context(api, event, request, config, tree)
            if data is None:
                return
        elif task == "triage":
            issue = event["issue"]
            if event["action"] != "opened" or issue["state"] != "open":
                return
            age = config.get("triage_min_days", 30)
            require(type(age) is int and 0 <= age <= 3650, "Invalid triage_min_days")
            created = api.user_created(issue["user"]["login"])
            if datetime.now(timezone.utc) - datetime.fromisoformat(created.replace("Z", "+00:00")) < timedelta(days=age):
                return
            request["number"] = issue["number"]
            data = compact_subject(issue)
            data["files"] = source_excerpt(api, tree, config.get("context_paths", ["README.md"]))
        elif task == "audit":
            paths = config.get("audit_paths", [])
            require(paths and all(checked_path(path) for path in paths), "Configure audit_paths first")
            selected = event.get("inputs", {}).get("audit_path")
            require(not selected or selected in paths, "Audit path is not configured")
            week = datetime.now(timezone.utc).date().toordinal() // 7
            selected = selected or paths[week % len(paths)]
            files = source_excerpt(api, tree, [selected])
            require(files, "No readable audit source files matched the selected path")
            related = api.get("/issues?state=open&per_page=50")
            data = {"target": selected, "files": files,
                    "open_titles": [item["title"] for item in related]}
        else:
            catalogs = config.get("catalogs", {})
            require(0 < len(catalogs) <= 20, "Configure 1–20 target catalogs first")
            data = {"catalogs": {}}
            for target, source in catalogs.items():
                checked_path(target, editable=True)
                checked_path(source)
                require(target != source and target not in catalogs.values()
                        and target.endswith(".json") and source.endswith(".json")
                        and target in tree and source in tree, "Invalid source/target JSON catalog pair")
                data["catalogs"][target] = {
                    "before": load_json(api.text(tree[target])),
                    "source": load_json(api.text(tree[source])),
                }
    request.update(config=config, config_blob=config_blob, data=data)
    overlay = config.get("prompts", {}).get(task)
    if overlay and task not in {"smoke", "evidence"}:
        entry = tree.get(checked_path(overlay))
        require(entry is not None, "Configured Markdown prompt does not exist")
        request.update(overlay=api.text(entry, limit=12_000), overlay_blob=entry["sha"])
    require(len(encode(request).encode()) <= CONTEXT_LIMIT, "Request exceeds the context budget")
    save_state("request.json", request)
    output("ready", "true")


def infer():
    request = read_state("request.json")
    task = request["task"]
    provider, model, effort, body = (("proxy", request["custom_model"], "", {})
                                     if request["profile"] == "custom" else PROFILES[request["profile"]])
    provenance = {key: request.get(key) for key in
                  ("shared_sha", "revision", "config_blob", "overlay_blob", "base", "head")}
    if task == "evidence":
        summary("Metadata only. Run SHAs do not establish capture SHAs or prove attachment contents."
                f"\n\n```json\n{encode(request['data']['evidence'])}\n```")
        return
    url = urlsplit(os.environ["PROXY_BASE_URL"])
    key = os.environ["PROXY_KEY"]
    require(url.scheme == "https" and url.hostname and not (url.username or url.password
            or url.query or url.fragment) and url.path.rstrip("/") == "/v1" and key,
            "Provide an HTTPS proxy /v1 URL and an API key")
    provenance.update(opencode=VERSION, provider=provider, model=model, reasoning=effort or "default",
                      service_tier=body.get("service_tier", "default"))
    template_task = {
        "shadow": "review", "i18n-missing": "i18n", "i18n-quality": "i18n",
    }.get(task, task)
    prompt = (ROOT / "prompts" / f"{template_task}.md").read_text()
    if task != "smoke":
        contract = (ROOT / "prompts" / "contract.md").read_text()
        prompt = (f"{contract}\n\n{prompt}\n\n"
                  f"Trusted task: {task}\n{request.get('overlay', '')}\n\n"
                  f"Untrusted input data (JSON):\n{encode(request['data'])}")
    with tempfile.TemporaryDirectory(prefix="staticfish-", dir=os.environ["RUNNER_TEMP"]) as directory:
        home = Path(directory) / "home"
        config_dir = home / "config" / "opencode"
        config_dir.mkdir(parents=True)
        project = Path(directory) / "project"
        project.mkdir()
        config = {
            "model": f"{provider}/{model}",
            "providers": {provider: {
                "package": "@opencode/ai/providers/openai-compatible/responses",
                "settings": {"baseURL": url.geturl(), "apiKey": "{env:PROXY_KEY}", "transport": "http"},
                "models": {model: {"settings": {"reasoningEffort": effort} if effort else {}, "body": body}},
            }},
            "update": "disable", "formatter": False, "snapshots": False,
            "permissions": [{"action": "*", "resource": "*", "effect": "deny"}],
            "policies": [
                {"action": action, "resource": "*", "effect": "deny"}
                for action in ("tool.use", "mcp.use", "plugin.use", "provider.use")
            ] + [{"action": "provider.use", "resource": provider, "effect": "allow"}],
        }
        (config_dir / "opencode.json").write_text(encode(config))
        env = {"PATH": os.environ["PATH"], "HOME": str(home), "TERM": "dumb", "NO_COLOR": "1",
               "XDG_CONFIG_HOME": str(home / "config"), "XDG_DATA_HOME": str(home / "data"),
               "XDG_STATE_HOME": str(home / "state"), "XDG_CACHE_HOME": str(home / "cache"),
               "PROXY_KEY": key}
        result = subprocess.run(["opencode", "run", "--standalone", "--archived", "--model",
                                 f"{provider}/{model}"], input=prompt, cwd=project, env=env,
                                text=True, capture_output=True, timeout=900)
    require(result.returncode == 0, "OpenCode failed; verify the provider and proxy configuration")
    answer = result.stdout.strip()
    if task == "smoke":
        require(answer == "STATICFISH_PROXY_OK", "Proxy smoke returned an unexpected response")
        summary(f"Proxy smoke passed using `{provider}/{model}`.")
        return
    require(0 < len(answer.encode()) <= 120_000, "Inference returned empty or oversized output")
    value = load_json(answer)
    plan = validate(request, value)
    save_state("result.json", value)
    text = plan.get("body") or plan["kind"]
    block = "\n".join("    " + line for line in text.splitlines())
    summary(f"```json\n{encode(provenance)}\n```\n\n{block}")


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def display(text, limit):
    require(isinstance(text, str) and 0 < len(text.encode()) <= limit and text.strip()
            and not re.search(r"[\x00-\x08\x0b-\x1f\x7f]", text), "Invalid output text")
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("@", "&#64;")


def catalog_leaves(value, path=()):
    require(isinstance(value, dict), "Catalogs must contain JSON objects")
    result = {}
    for key, entry in value.items():
        current = (*path, key)
        if isinstance(entry, dict) and entry:
            result.update(catalog_leaves(entry, current))
        else:
            result[current] = entry
    return result


def placeholders(value):
    return Counter(match[1] or match[0] for match in PLACEHOLDER.finditer(value))


def changed_catalog(before, source, after, mode):
    old, english, new = map(catalog_leaves, (before, source, after))
    if mode == "i18n-missing":
        require(old.keys() <= new.keys() and all(new[key] == value for key, value in old.items()),
                "Missing-key mode changed an existing translation")
    else:
        require(old.keys() == new.keys(), "Quality mode must preserve catalog structure")
    for path, value in new.items():
        if path in old and old[path] == value:
            continue
        original = english.get(path)
        require(isinstance(value, str) and value.strip() and isinstance(original, str)
                and placeholders(value) == placeholders(original),
                "Changed translation is not an English source key or changes its placeholders")
    return old != new


def validate(request, result):
    task = request["task"]
    require(isinstance(result, dict), "Expected one JSON object")
    if result == {"skip": True} and task not in {"review", "shadow"}:
        return {"kind": "skip"}
    if task in {"review", "shadow"}:
        fields = {"body", "reviewed_sha", "recommendation", "confidence", "critical", "high", "medium"}
        require(result.keys() == fields and result["reviewed_sha"] == request["head"],
                "Review response does not match the pinned head")
        require(result["recommendation"] in ("MERGE", "MERGE WITH FIXES", "DO NOT MERGE")
                and all(type(result[key]) is int and 0 <= result[key] <= 100
                        for key in ("confidence", "critical", "high", "medium")),
                "Invalid review verdict")
        text = display(result["body"], 24_000)
        gate = request["config"].get("review_gate")
        require(gate is None or (type(gate) is int and 0 <= gate <= 100),
                "review_gate must be null or an integer from 0 to 100")
        passes = (result["recommendation"] == "MERGE" and not any(result[key] for key in
                  ("critical", "high", "medium")) and result["confidence"] >= (gate or 0))
        return {"kind": "review", "body": text, "gate": gate is not None, "passes": passes}
    if task == "triage" or (task == "slash" and "edit_path" not in request):
        require(result.keys() == {"body"}, "Expected only a Markdown body")
        return {"kind": "comment", "body": display(result["body"], 12_000)}
    if task == "audit":
        require(result.keys() == {"title", "body", "path", "line", "severity"}, "Invalid audit response")
        path = checked_path(result["path"])
        files = request["data"]["files"]
        line = result["line"]
        require(path in files and type(line) is int and 1 <= line <= len(files[path].splitlines()),
                "Audit citation is not in the supplied files")
        severity = result["severity"]
        require(severity in ("Critical", "High", "Medium", "Low"), "Invalid audit severity")
        title = display(result["title"], 150)
        require("\n" not in title, "Issue title must be a single line")
        return {"kind": "audit", "title": f"[Audit][{severity}] {title}",
                "body": f"`{path}:{line}`\n\n" + display(result["body"], 16_000),
                "key": digest(f"{path}\n{title.casefold()}")[:20]}
    if task == "slash":
        require(result.keys() == {"body", "content"} and isinstance(result["content"], str),
                "Expected the explanation and complete file contents")
        content, before = result["content"], request["data"]["file"]
        require(0 < len(content.encode()) <= TEXT_LIMIT and "\x00" not in content, "Invalid edited file")
        groups = list(difflib.SequenceMatcher(None, before.splitlines(keepends=True),
                                                content.splitlines(keepends=True)).get_grouped_opcodes())
        if not groups:
            return {"kind": "skip"}
        max_hunks = request["config"].get("slash_max_hunks", 1)
        require(type(max_hunks) is int and 1 <= max_hunks <= 20 and len(groups) <= max_hunks,
                "Edit exceeds the permitted number of hunks")
        return {"kind": "patch", "body": display(result["body"], 12_000),
                "title": f"Proposed edit to {request['edit_path']}",
                "changes": {request["edit_path"]: content}, "key": str(request["comment_id"])}
    require(task in {"i18n-missing", "i18n-quality"} and result.keys() == {"body", "catalogs"}
            and isinstance(result["catalogs"], dict), "Invalid catalog response")
    allowed = request["data"]["catalogs"]
    changes = {}
    for path, proposed in result["catalogs"].items():
        require(path in allowed, "Translation proposed outside the configured catalogs")
        catalog = allowed[path]
        if changed_catalog(catalog["before"], catalog["source"], proposed, task):
            changes[path] = json.dumps(proposed, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
    if not changes:
        return {"kind": "skip"}
    return {"kind": "patch", "body": display(result["body"], 12_000), "title": f"{task}: update catalogs",
            "changes": changes, "key": request["revision"]}


def current(api, request, plan):
    require(api.repo == request["repo"] and request["run_id"] == os.environ["GITHUB_RUN_ID"],
            "Run context does not match publication target")
    if "head" in request:
        pr = api.get(f"/pulls/{request['number']}")
        require(pr["state"] == "open" and not pr["draft"]
                and (pr["head"]["repo"] or {}).get("full_name") == api.repo
                and pr["base"]["ref"] == request["default"]
                and pr["base"]["sha"] == request["base"] and pr["head"]["sha"] == request["head"],
                "PR revision changed; run again on the current revision")
    if plan["kind"] in {"patch", "audit"}:
        require(api.head(request["default"]) == request["revision"],
                "Default branch advanced; run again with current source")
    if "comment_id" in request:
        require(api.permission(request["actor"]) in {"write", "maintain", "admin"},
                "Requester no longer has write access")
        comment = api.get(f"/issues/comments/{request['comment_id']}")
        require(comment["user"]["login"] == request["actor"]
                and digest(comment["body"]) == request["comment_digest"], "Request changed after inference")
    elif plan["kind"] == "comment":
        require(api.get(f"/issues/{request['number']}")["state"] == "open", "Issue is closed")


def publication_plan():
    request = read_state("request.json")
    plan = validate(request, read_state("result.json"))
    if plan["kind"] == "skip":
        return
    api = GitHub(os.environ["GITHUB_REPOSITORY"])
    current(api, request, plan)
    kind = plan["kind"]
    output("write", "true")
    output("issues", "write" if kind in {"review", "comment", "audit"} else "")
    output("pulls", "write" if kind == "patch" else "read" if "head" in request else "")
    output("contents", "write" if kind == "patch" else "read" if kind == "audit" else "")
    output("statuses", "write" if plan.get("gate") else "")


def publish_comment(api, request, plan, bot):
    number = request["number"]
    key = f"review:{request['base']}:{request['head']}" if plan["kind"] == "review" else (
        f"slash:{request['comment_id']}" if "comment_id" in request else f"triage:{number}")
    marker = f"<!-- staticfish:{key} -->"
    path = f"/issues/{number}/comments"
    comments = api.get(f"{path}?per_page=100", pages=True)
    body = plan["body"]
    if plan["kind"] == "review":
        body = f"Reviewed `{request['head']}` against `{request['base']}`.\n\n{body}"
    body = f"{marker}\n{body}"
    existing = next((item for item in comments if item["user"]["login"] == bot
                     and item["body"].startswith(marker + "\n")), None)
    if existing:
        api.write(f"/issues/comments/{existing['id']}", {"body": body}, method="PATCH")
    else:
        api.write(path, {"body": body})


def publish_audit(api, request, plan, bot):
    marker = f"<!-- staticfish:audit:{plan['key']} -->"
    label = request["config"].get("audit_label")
    params = "?state=all&per_page=100"
    if label:
        params += f"&labels={quote(label, safe='')}"
    for issue in api.get(f"/issues{params}", pages=True):
        if (issue["title"].casefold() == plan["title"].casefold()
                or issue["user"]["login"] == bot and marker in (issue["body"] or "")):
            return
    payload = {"title": plan["title"], "body": f"{marker}\n{plan['body']}"}
    if label:
        require(api.get(f"/labels/{quote(label, safe='')}", missing_ok=True) is not None,
                "Create the configured audit label before publication")
        payload["labels"] = [label]
    api.write("/issues", payload)


def publish_patch(api, request, plan):
    branch = f"staticfish/{request['task']}-{plan['key']}"
    owner = api.repo.split("/")[0]
    marker = f"<!-- staticfish:patch:{request['task']}:{plan['key']} -->"
    search = f"/pulls?head={quote(f'{owner}:{branch}', safe='')}&state=all"
    existing = api.get(search)
    if existing:
        require(len(existing) == 1 and (existing[0]["body"] or "").startswith(marker + "\n")
                and existing[0]["base"]["ref"] == request["default"], "Proposal branch is already in use")
        return
    path = f"/git/ref/heads/{branch}"
    ref = api.get(path, missing_ok=True)
    parent = request["revision"]
    if ref is None:
        api.write("/git/refs", {"ref": f"refs/heads/{branch}", "sha": parent})
    elif ref["object"]["sha"] != parent:
        # Recover only an orphaned commit made by this verified App, on this exact base.
        commit = api.get(f"/commits/{ref['object']['sha']}")
        require([entry["sha"] for entry in commit["parents"]] == [parent]
                and (commit.get("author") or {}).get("login") == os.environ["APP_BOT"]
                and commit["commit"]["verification"]["verified"]
                and commit["commit"]["message"].endswith("\n\n" + marker),
                "Proposal branch is already in use")
    if ref is None or ref["object"]["sha"] == parent:
        additions = [{"path": path, "contents": base64.b64encode(content.encode()).decode()}
                     for path, content in plan["changes"].items()]
        query = {"query": GRAPHQL_COMMIT, "variables": {"input": {
            "branch": {"repositoryNameWithOwner": api.repo, "branchName": branch},
            "expectedHeadOid": parent, "fileChanges": {"additions": additions},
            "message": {"headline": plan["title"], "body": marker},
        }}}
        result = load_json(gh("graphql", body=query))
        require(not result.get("errors") and result["data"]["createCommitOnBranch"]["commit"]["oid"],
                "GitHub could not commit the validated proposal")
    api.write("/pulls", {"head": branch, "base": request["default"], "title": plan["title"],
                        "body": f"{marker}\n{plan['body']}\n\nSource revision: `{parent}`."})


def publish():
    request = read_state("request.json")
    plan = validate(request, read_state("result.json"))
    api = GitHub(os.environ["GITHUB_REPOSITORY"])
    current(api, request, plan)
    bot = os.environ["APP_BOT"]
    kind = plan["kind"]
    if kind in {"review", "comment"}:
        publish_comment(api, request, plan, bot)
        if plan.get("gate"):
            current(api, request, plan)
            statuses = f"/statuses/{request['head']}"
            run = f"https://github.com/{api.repo}/actions/runs/{request['run_id']}"
            api.write(statuses, {"context": "ai-review", "state": "success", "target_url": run})
            api.write(statuses, {"context": "ai-merge-gate", "target_url": run,
                                 "state": "success" if plan["passes"] else "failure"})
            require(plan["passes"], "Published: this revision did not pass the configured AI merge gate")
    elif kind == "audit":
        publish_audit(api, request, plan, bot)
    elif kind == "patch":
        publish_patch(api, request, plan)


if __name__ == "__main__":
    try:
        {"prepare": prepare, "infer": infer, "plan": publication_plan, "publish": publish}[sys.argv[1]]()
    except InputError as error:
        sys.exit(str(error))
    except (KeyError, ValueError, TypeError, subprocess.TimeoutExpired):
        sys.exit("Invalid response, missing configuration, or a command timed out")
