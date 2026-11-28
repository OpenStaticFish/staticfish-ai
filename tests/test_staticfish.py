import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import staticfish as sf


class WorkflowTests(unittest.TestCase):
    def test_pinned_review_gate(self):
        head = "a" * 40
        request = {"task": "review", "head": head, "config": {"review_gate": 80}}
        review = {"body": "Ready.", "reviewed_sha": head, "confidence": 80,
                  "recommendation": "MERGE", "critical": 0, "high": 0, "medium": 0}
        self.assertTrue(sf.validate(request, review)["passes"])
        self.assertFalse(sf.validate(request, {**review, "confidence": 79})["passes"])
        self.assertFalse(sf.validate(request, {**review, "medium": 1})["passes"])
        with self.assertRaises(sf.InputError):
            sf.validate(request, {**review, "reviewed_sha": "b" * 40})

    def test_duplicate_response_keys_fail(self):
        with self.assertRaises(sf.InputError):
            sf.load_json('{"confidence":100,"confidence":20}')

    def test_paginated_github_arrays_are_not_slurped(self):
        self.assertEqual(list(sf.paginated_items('[{"id":1}][{"id":2}]\n')), [{"id": 1}, {"id": 2}])

    def test_catalog_modes_preserve_existing_keys_and_placeholders(self):
        en = {"welcome": "Hello {name}", "nested": {"count": "{count} visits"}}
        before = {"welcome": "Bonjour {name}"}
        after = {**before, "nested": {"count": "{count} visites"}}
        self.assertTrue(sf.changed_catalog(before, en, after, "i18n-missing"))
        with self.assertRaises(sf.InputError):
            sf.changed_catalog(before, en, {**after, "welcome": "Salut {name}"}, "i18n-missing")
        with self.assertRaises(sf.InputError):
            sf.changed_catalog(before, en, after, "i18n-quality")
        with self.assertRaises(sf.InputError):
            sf.changed_catalog(before, en, {"welcome": "Salut {other}"}, "i18n-quality")

    def test_path_rules_protect_workflows_and_instructions(self):
        for path in (".github/workflows/ci.yml", "src/../README.md", "src/AGENTS.md", "/etc/passwd"):
            with self.subTest(path=path), self.assertRaises(sf.InputError):
                sf.checked_path(path, editable=True)
        self.assertEqual(sf.checked_path("src/docs/public.md", editable=True), "src/docs/public.md")

    def test_slash_edits_are_one_file_and_one_hunk_by_default(self):
        original = [f"line {i}\n" for i in range(20)]
        request = {"task": "slash", "edit_path": "docs/example.md", "data": {"file": "".join(original)},
                   "config": {}, "comment_id": 9}
        changed = original.copy()
        changed[1] = "one edit\n"
        result = {"body": "Changed one line.", "content": "".join(changed)}
        self.assertEqual(list(sf.validate(request, result)["changes"]), ["docs/example.md"])
        changed[-1] = "another edit\n"
        with self.assertRaises(sf.InputError):
            sf.validate(request, {**result, "content": "".join(changed)})

    def test_smoke_pipeline_passes_only_proxy_environment_to_cli(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            run_files = path / "staticfish"
            run_files.mkdir()
            (run_files / "request.json").write_text(json.dumps({"task": "smoke", "profile": "zigcraft"}))
            program = path / "opencode"
            program.write_text(
                "#!/bin/sh\n"
                'test -n "$PROXY_KEY" && test -z "$GH_TOKEN" && test -z "$APP_PRIVATE_KEY" || exit 1\n'
                'test -n "$XDG_CONFIG_HOME" && test -f "$XDG_CONFIG_HOME/opencode/opencode.json" || exit 1\n'
                'read -r prompt\n'
                'test "$prompt" = "Reply with exactly STATICFISH_PROXY_OK" || exit 1\n'
                "printf 'STATICFISH_PROXY_OK\\n'\n"
            )
            program.chmod(0o700)
            log = path / "summary"
            env = {"RUNNER_TEMP": directory, "PATH": f"{directory}:{os.environ['PATH']}",
                   "GITHUB_STEP_SUMMARY": str(log), "PROXY_BASE_URL": "https://test.invalid/v1",
                   "PROXY_KEY": "fixture-proxy-key", "GH_TOKEN": "fixture-github-token",
                   "APP_PRIVATE_KEY": "fixture-app-key"}
            with patch.dict(os.environ, env):
                sf.infer()
            self.assertIn("zigcraft/gpt-6.2-sol", log.read_text())


if __name__ == "__main__":
    unittest.main()
