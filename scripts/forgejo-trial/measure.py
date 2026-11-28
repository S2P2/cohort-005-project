import argparse
import io
import json
import time
import zipfile
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

from publish import Forgejo


def snapshot():
    with open("/proc/stat") as stats:
        ticks = [int(value) for value in stats.readline().split()[1:9]]
    with open("/proc/meminfo") as meminfo:
        memory = {
            line.split(":")[0]: int(line.split()[1])
            for line in meminfo
            if line.startswith(("MemTotal:", "MemAvailable:"))
        }
    return sum(ticks), ticks[3] + ticks[4], (memory["MemTotal"] - memory["MemAvailable"]) / 1024


def utilization(before, after):
    elapsed = after[0] - before[0]
    idle = after[1] - before[1]
    return 100 * (elapsed - idle) / elapsed if elapsed else 0


def duration(earlier, later):
    if not earlier or not later or min(earlier[:4], later[:4]) == "0001":
        return None
    parse = datetime.fromisoformat
    return (parse(later.replace("Z", "+00:00")) - parse(earlier.replace("Z", "+00:00"))).total_seconds()


def typecheck_result(forgejo, run_id):
    artifacts = forgejo.get(f"/actions/runs/{run_id}/artifacts")
    matches = [
        artifact for artifact in artifacts
        if artifact["name"].startswith(f"factory-typecheck-{run_id}-") and not artifact["expired"]
    ]
    if len(matches) != 1:
        raise ValueError("Expected a single typecheck result for the new run")
    data = forgejo.get(f"/actions/artifacts/{matches[0]['id']}/zip", binary=True)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if archive.getinfo("outcome.json").file_size > 16 * 1024:
            raise ValueError("Typecheck outcome exceeds the trial size limit")
        return json.loads(archive.read("outcome.json"))


def main():
    parser = argparse.ArgumentParser(description="Dispatch Forgejo typecheck and sample workstation CPU and memory.")
    parser.add_argument("--origin", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--token-file", required=True, type=Path)
    parser.add_argument("--workflow", default="factory-trial.yml")
    parser.add_argument("--ref", default="main")
    parser.add_argument("--base-sha", required=True)
    parser.add_argument("--runner", required=True)
    parser.add_argument("--image-state", required=True, choices=("cached", "absent"))
    parser.add_argument("--vm-state", required=True, choices=("already running", "cold start", "not applicable"))
    parser.add_argument("--setup", required=True, help="Operator setup effort or elapsed time")
    options = parser.parse_args()
    forgejo = Forgejo(options.origin, options.repo, options.token_file.read_text().strip())
    baseline = snapshot()
    time.sleep(1)
    previous = snapshot()
    first_sample = previous
    idle_cpu = utilization(baseline, previous)
    dispatch = forgejo.post(
        f"/actions/workflows/{quote(options.workflow, safe='')}/dispatches",
        {
            "ref": options.ref,
            "return_run_info": True,
            "inputs": {"runner": options.runner, "base_sha": options.base_sha},
        },
    )
    run_id = dispatch["id"]
    print(f"Dispatched Forgejo run {run_id}", flush=True)
    start = time.monotonic()
    peak_cpu = 0
    peak_memory = previous[2]
    while True:
        time.sleep(1)
        current = snapshot()
        peak_cpu = max(peak_cpu, utilization(previous, current))
        peak_memory = max(peak_memory, current[2])
        previous = current
        run = forgejo.get(f"/actions/runs/{run_id}")
        status = run["status"].lower()
        if status in {"success", "failure", "cancelled", "canceled", "skipped"}:
            break
        if time.monotonic() - start > 2700:
            raise TimeoutError(f"Forgejo run {run_id} is still {status}")
    outcome = typecheck_result(forgejo, run_id) if status == "success" else {}
    if outcome and (
        outcome["base_sha"] != options.base_sha
        or outcome["runner"] != options.runner
        or outcome["status"] != "success"
    ):
        raise ValueError("Typecheck artifact does not match the dispatched baseline")
    print(json.dumps({
        "runner": options.runner,
        "run": run["html_url"],
        "commit": options.base_sha,
        "workflow_commit": run["commit_sha"],
        "status": status,
        "image_state": options.image_state,
        "vm_state": options.vm_state,
        "setup": options.setup,
        "queue_seconds": duration(run["created"], run["started"]),
        "container_startup_seconds": duration(run["created"], outcome.get("job_started_at")),
        "typecheck_seconds": outcome.get("typecheck_duration_ms", 0) / 1000 if outcome else None,
        "run_seconds": duration(run["started"], run["stopped"]),
        "total_seconds": duration(run["created"], run["stopped"]),
        "image": outcome.get("image"),
        "idle_cpu_percent": round(idle_cpu, 1),
        "mean_cpu_percent": round(utilization(first_sample, current), 1),
        "peak_cpu_percent": round(peak_cpu, 1),
        "idle_memory_mib": round(baseline[2]),
        "peak_memory_mib": round(peak_memory),
    }, indent=2))
    raise SystemExit(int(status != "success"))


if __name__ == "__main__":
    main()
