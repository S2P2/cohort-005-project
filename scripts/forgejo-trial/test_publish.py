import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from publish import Forgejo, extract_artifact, repository_runs, verify_and_push


class LocalForgejo(Forgejo):
    def git(self, directory, *args, authenticated=False):
        return super().git(directory, *args)


class PublishTest(unittest.TestCase):
    def test_watch_pages_workflow_runs_without_forgejo_event_filter(self):
        class RunFeed:
            def get(self, endpoint):
                pages = {
                    "/actions/runs?limit=50&page=1&workflow_id=factory-trial.yml": range(50),
                    "/actions/runs?limit=50&page=2&workflow_id=factory-trial.yml": [50],
                }
                return {"workflow_runs": [{"id": run} for run in pages[endpoint]]}

        runs = repository_runs(RunFeed(), "factory-trial.yml")
        self.assertEqual([run["id"] for run in runs], list(range(51)))

    def test_verified_bundle_is_pushed_once_and_can_resume(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / "source"
            source.mkdir()
            forgejo = LocalForgejo(str(directory), "trial", "")

            def git(*args):
                return forgejo.git(source, *args)

            git("init", "--initial-branch=main")
            git("config", "user.name", "Trial")
            git("config", "user.email", "trial@example.test")
            fixture = source / "fixture"
            fixture.write_text("before\n")
            git("add", "fixture")
            git("commit", "-m", "Before")
            base = git("rev-parse", "HEAD")
            remote = str(directory / "trial.git")
            git("init", "--bare", remote)
            git("push", remote, "main")
            branch = "agent/issue-1-3-1"
            git("switch", "-c", branch)
            fixture.write_text("after\n")
            git("commit", "-am", "After")
            head = git("rev-parse", "HEAD")
            bundle = directory / "fixture.bundle"
            git("bundle", "create", str(bundle), f"{base}..{branch}")
            result = {
                "schema_version": 1,
                "repository": "trial",
                "run_id": "3",
                "run_number": "3",
                "run_attempt": "1",
                "issue_number": 1,
                "base_ref": "main",
                "base_sha": base,
                "head_sha": head,
                "status": "success",
                "stage": "complete",
                "bundle_ref": f"refs/heads/{branch}",
            }
            archive = {
                "changes.bundle": bundle.read_bytes(),
                "outcome.json": json.dumps(result).encode(),
                "pr-summary.md": b"Changed the fixture.\n",
            }
            run = {"id": 3, "index_in_repo": 3}
            self.assertEqual(verify_and_push(forgejo, archive, run, 1, "main", base, 1), (branch, head))
            self.assertEqual(verify_and_push(forgejo, archive, run, 1, "main", base, 1), (branch, head))
            refs = git("ls-remote", "--heads", remote, "refs/heads/agent/*")
            self.assertEqual(refs, f"{head}\trefs/heads/{branch}")
            with self.assertRaisesRegex(ValueError, "does not match"):
                verify_and_push(forgejo, archive, run, 2, "main", base, 1)

    def test_archive_requires_a_result_bundle(self):
        payload = io.BytesIO()
        with zipfile.ZipFile(payload, "w") as archive:
            archive.writestr("outcome.json", "{}")
            archive.writestr("pr-summary.md", "Summary")
        with self.assertRaisesRegex(ValueError, "changes.bundle"):
            extract_artifact(payload.getvalue())


if __name__ == "__main__":
    unittest.main()
