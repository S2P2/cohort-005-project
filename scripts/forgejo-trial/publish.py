import argparse
import base64
import fcntl
import io
import json
import os
import re
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class SameOriginRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, *args):
        redirected = super().redirect_request(request, *args)
        before = urlsplit(request.full_url)
        after = urlsplit(redirected.full_url)
        if (before.scheme, before.netloc) != (after.scheme, after.netloc):
            raise ValueError("Forgejo redirected the authenticated request off origin")
        return redirected


class Forgejo:
    def __init__(self, origin, repo, token):
        self.origin = origin.rstrip("/")
        self.repo = repo
        self.root = f"/repos/{repo}"
        self.token = token
        self.opener = build_opener(SameOriginRedirect())

    def request(self, method, endpoint, payload=None, binary=False):
        data = json.dumps(payload).encode() if payload is not None else None
        request = Request(
            f"{self.origin}/api/v1{endpoint}",
            data=data,
            headers={"Authorization": f"token {self.token}", "Content-Type": "application/json"},
            method=method,
        )
        try:
            with self.opener.open(request, timeout=30) as response:
                if response.status == 204:
                    return None
                if binary:
                    return response.read(32 * 1024 * 1024 + 1)
                return json.load(response)
        except HTTPError as error:
            raise RuntimeError(
                f"{method} {endpoint}: Forgejo HTTP {error.code}: "
                f"{error.read(2048).decode(errors='replace')}"
            ) from None

    def get(self, endpoint, **kwargs):
        return self.request("GET", self.root + endpoint, **kwargs)

    def post(self, endpoint, payload):
        return self.request("POST", self.root + endpoint, payload)

    def git(self, directory, *args, authenticated=False):
        environment = {
            "PATH": os.environ["PATH"],
            "HOME": str(directory),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_TERMINAL_PROMPT": "0",
        }
        if authenticated:
            auth = base64.b64encode(f"factory:{self.token}".encode()).decode()
            environment.update(
                GIT_CONFIG_COUNT="1",
                GIT_CONFIG_KEY_0=f"http.{self.origin}/.extraheader",
                GIT_CONFIG_VALUE_0=f"Authorization: Basic {auth}",
            )
        return subprocess.check_output(
            ["git", "-c", "http.followRedirects=false", "-C", directory, *args],
            text=True,
            env=environment,
        ).strip()


def extract_artifact(payload):
    if len(payload) > 32 * 1024 * 1024:
        raise ValueError("Result archive exceeds the trial size limit")
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        entries = archive.infolist()
        names = {entry.filename: entry for entry in entries}
        if len(names) != len(entries):
            raise ValueError("Result archive contains duplicate entries")
        result = {}
        for name, limit in {
            "outcome.json": 16 * 1024,
            "pr-summary.md": 64 * 1024,
            "changes.bundle": 32 * 1024 * 1024,
        }.items():
            entry = names.get(name)
            if entry is None or entry.file_size > limit:
                raise ValueError(f"Result archive has no usable {name}")
            result[name] = archive.read(entry)
        return result


def verify_and_push(forgejo, archive, run, issue, base_branch, base, artifact_attempt):
    result = json.loads(archive["outcome.json"])
    head = result["head_sha"]
    branch = f"agent/issue-{issue}-{run['id']}-{artifact_attempt}"
    branch_ref = f"refs/heads/{branch}"
    if (
        result["schema_version"] != 1
        or result["repository"] != forgejo.repo
        or str(result["run_id"]) != str(run["id"])
        or str(result["run_number"]) != str(run["index_in_repo"])
        or str(result["run_attempt"]) != str(artifact_attempt)
        or result["issue_number"] != issue
        or result["base_ref"] != base_branch
        or result["base_sha"] != base
        or result["status"] != "success"
        or result["stage"] != "complete"
        or result["bundle_ref"] != branch_ref
        or not re.fullmatch(r"[a-f0-9]{40}", head or "")
        or head == base
    ):
        raise ValueError("Result does not match the verified Forgejo run")

    remote = f"{forgejo.origin}/{forgejo.repo}.git"
    with tempfile.TemporaryDirectory(prefix="forgejo-publisher-") as temporary:
        directory = Path(temporary)
        bundle = directory / "changes.bundle"
        bundle.write_bytes(archive["changes.bundle"])

        def git(*args, **kwargs):
            return forgejo.git(directory, *args, **kwargs)

        git("init", "--bare", "--template=", "--initial-branch=main", ".")
        git("fetch", "--no-tags", remote, f"refs/heads/{base_branch}", authenticated=True)
        git("merge-base", "--is-ancestor", base, "FETCH_HEAD")
        git("bundle", "verify", str(bundle))
        refs = git("bundle", "list-heads", str(bundle)).splitlines()
        if len(refs) != 1:
            raise ValueError("Expected one branch in the Git bundle")
        bundled_head, bundled_ref = refs[0].split()
        if bundled_head != head or bundled_ref != branch_ref:
            raise ValueError("Git bundle head does not match the run result")
        git("fetch", "--no-tags", str(bundle), bundled_ref)
        git("merge-base", "--is-ancestor", base, "FETCH_HEAD")
        git("fsck", "--strict", "--no-dangling", head)
        if not git("diff", "--name-only", base, head):
            raise ValueError("The implement result has no changed files")
        current = git("ls-remote", "--refs", remote, branch_ref, authenticated=True)
        if current and current != f"{head}\t{branch_ref}":
            raise ValueError("The publication branch already contains a different commit")
        if not current:
            git(
                "push", f"--force-with-lease={branch_ref}:", remote, f"{head}:{branch_ref}",
                authenticated=True,
            )
    return branch, head


def report(forgejo, issue, actor, marker, body):
    page = 1
    while True:
        comments = forgejo.get(f"/issues/{issue}/comments?limit=50&page={page}")
        if any(comment["user"]["id"] == actor and marker in comment["body"] for comment in comments):
            return
        if len(comments) < 50:
            break
        page += 1
    forgejo.post(f"/issues/{issue}/comments", {"body": f"{body}\n\n{marker}"})


def run_issue(run):
    if run["event"] != "issues":
        return None
    event = json.loads(run["event_payload"])
    if event.get("label", {}).get("name") != "agent:implement":
        return None
    return event


def actions_link(forgejo, run):
    return f"{forgejo.origin}/{forgejo.repo}/actions/runs/{run['index_in_repo']}"


def set_issue_state(forgejo, issue, state=None):
    endpoint = f"/issues/{issue}/labels"
    current = {label["name"]: label["id"] for label in forgejo.get(endpoint)}
    if state and state not in current:
        forgejo.post(endpoint, {"labels": [state]})
    for name in ("agent:implement", "agent:in-progress", "agent:blocked"):
        if name in current and name != state:
            forgejo.request("DELETE", f"{forgejo.root}{endpoint}/{current[name]}")


def report_publication_failure(forgejo, run):
    event = run_issue(run)
    if event is None or run["status"].lower() != "success":
        return
    status_marker = f"<!-- factory:status forgejo-run={run['index_in_repo']} publication=failed -->"
    report(
        forgejo, event["issue"]["number"], forgejo.request("GET", "/user")["id"], status_marker,
        f"Draft publication requires attention after the runner completed. "
        f"[Actions log and result]({actions_link(forgejo, run)}).",
    )


def publish(forgejo, run, base=None, stop_after_push=False, update_labels=True):
    event = run_issue(run)
    if event is None:
        return None
    issue = event["issue"]["number"]
    index = run["index_in_repo"]
    run_link = actions_link(forgejo, run)
    status = run["status"].lower()
    if status in {"queued", "waiting", "in_progress", "running"} and update_labels:
        set_issue_state(forgejo, issue, "agent:in-progress")
    if status in {"failure", "cancelled", "canceled", "skipped"}:
        if update_labels:
            set_issue_state(forgejo, issue, "agent:blocked")
        actor = forgejo.request("GET", "/user")["id"]
        marker = f"<!-- factory:status forgejo-run={index} status={status} -->"
        report(
            forgejo, issue, actor, marker,
            f"Implement run **{status}**. [Actions log]({run_link}). "
            "Apply `agent:implement` again to retry.",
        )
        return None
    if status != "success":
        return None
    artifacts = forgejo.get(f"/actions/runs/{run['id']}/artifacts")
    artifact_prefix = re.compile(rf"factory-implement-{run['id']}-([1-9][0-9]*)")
    attempts = [
        (int(match[1]), artifact["id"])
        for artifact in artifacts
        if not artifact["expired"] and (match := artifact_prefix.fullmatch(artifact["name"]))
    ]
    if not attempts:
        raise ValueError("Expected an unexpired factory implement result")
    attempt, artifact_id = max(attempts)
    marker = f"<!-- factory:status forgejo-run={index} attempt={attempt} -->"
    data = forgejo.get(f"/actions/artifacts/{artifact_id}/zip", binary=True)
    archive = extract_artifact(data)
    base_branch = event["repository"]["default_branch"]
    branch, head = verify_and_push(
        forgejo, archive, run, issue, base_branch, base or run["commit_sha"], attempt
    )
    print(f"Verified and published branch {branch} at {head}", flush=True)
    if stop_after_push:
        raise SystemExit(75)

    filters = urlencode({"state": "all", "base": base_branch, "head": branch})
    pulls = forgejo.get(f"/pulls?{filters}")
    if len(pulls) > 1:
        raise ValueError("Multiple pull requests already use the publication branch")
    if pulls:
        pull = pulls[0]
    else:
        summary = archive["pr-summary.md"].decode().strip()
        summary = re.sub(
            r"!\[([^\]]*)\]\(/tmp/evidence/[^)]+\)",
            lambda image: f"[{image[1] or 'Screenshot'} in the Actions artifact]({run_link})",
            summary,
        )
        pull = forgejo.post("/pulls", {
            "base": base_branch,
            "head": branch,
            "title": f"WIP: {event['issue']['title']}",
            "body": f"{summary}\n\nCloses #{issue}. [Forgejo Actions run]({run_link}).",
        })
    if not pull["draft"] or pull["head"]["sha"] != head or f"Closes #{issue}." not in pull["body"]:
        raise ValueError("PR does not match the expected draft, commit, and ticket")
    if update_labels:
        set_issue_state(forgejo, issue)
    actor = forgejo.request("GET", "/user")["id"]
    report(forgejo, issue, actor, marker,
           f"Implement run **passed verification**. [Actions log]({run_link}) · [Draft PR]({pull['html_url']}).")
    print(pull["html_url"])
    return pull


def repository_runs(forgejo, workflow):
    page = 1
    while True:
        filters = urlencode({"limit": 50, "page": page, "event": "issues", "workflow_id": workflow})
        runs = forgejo.get(f"/actions/runs?{filters}")["workflow_runs"]
        yield from runs
        if len(runs) < 50:
            return
        page += 1


def main():
    parser = argparse.ArgumentParser(description="Publish a verified Forgejo trial result from the workstation.")
    parser.add_argument("--origin", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--workflow", default="factory-trial.yml")
    parser.add_argument("--base-sha", help="Expected starting commit if different from the workflow commit")
    parser.add_argument("--run", type=int, help="Forgejo API run ID")
    parser.add_argument("--watch", action="store_true", help="Reconcile new Actions runs every five seconds")
    parser.add_argument("--stop-after-push", action="store_true", help="Interrupt one publication before creating its draft PR")
    options = parser.parse_args()
    if options.stop_after_push and options.run is None:
        parser.error("--stop-after-push requires --run")
    if options.watch and options.run is not None:
        parser.error("--watch scans the repository and cannot be combined with --run")
    if options.base_sha and not re.fullmatch(r"[a-f0-9]{40}", options.base_sha):
        parser.error("--base-sha must be a full commit SHA")
    forgejo = Forgejo(options.origin, options.repo, options.token_file.read_text().strip())
    seen = set()
    with options.token_file.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        while True:
            if options.run is not None:
                runs = [forgejo.get(f"/actions/runs/{options.run}")]
            else:
                runs = repository_runs(forgejo, options.workflow)
            latest = {}
            failed = False
            for run in sorted(runs, key=lambda run: run["index_in_repo"], reverse=True):
                version = (run["id"], run["status"], run["updated"])
                if run["workflow_id"] != options.workflow:
                    continue
                update_labels = False
                try:
                    event = run_issue(run)
                    if event is None:
                        continue
                    issue = event["issue"]["number"]
                    update_labels = latest.setdefault(issue, run["id"]) == run["id"]
                    if version in seen:
                        continue
                    publish(forgejo, run, options.base_sha, options.stop_after_push, update_labels)
                    if options.watch:
                        seen.add(version)
                except (OSError, ValueError, KeyError, RuntimeError,
                        subprocess.CalledProcessError, zipfile.BadZipFile) as error:
                    print(f"Run {run['index_in_repo']}: {error}", flush=True)
                    try:
                        report_publication_failure(forgejo, run)
                        if run["status"].lower() == "success" and update_labels:
                            set_issue_state(forgejo, issue, "agent:blocked")
                    except (OSError, ValueError, KeyError, RuntimeError) as report_error:
                        print(f"Reporting run {run['index_in_repo']}: {report_error}", flush=True)
                    failed = True
            if not options.watch:
                raise SystemExit(int(failed))
            time.sleep(5)


if __name__ == "__main__":
    main()
