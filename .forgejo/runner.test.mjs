import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished, test } from "vitest";

const runner = fileURLToPath(new URL("./runner.mjs", import.meta.url));

function issueEvent(labels) {
  return {
    label: { name: "agent:implement" },
    issue: {
      number: 17,
      title: "Small fixture",
      body: "Keep the exact ticket text.",
      labels: labels.map((name) => ({ name })),
    },
    repository: { default_branch: "main" },
  };
}

function fixture(labels = ["trial:workstation-direct"]) {
  const root = mkdtempSync(join(tmpdir(), "factory-runner-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  execFileSync("git", ["init", "-q", checkout]);
  const git = (...args) =>
    execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  git("config", "user.email", "trial@example.invalid");
  git("config", "user.name", "Trial");
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const eventPath = join(root, "event.json");
  const result = join(root, "result");
  writeFileSync(eventPath, JSON.stringify(issueEvent(labels)));
  const env = {
    ...process.env,
    GITHUB_EVENT_NAME: "issues",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "trial/repo",
    GITHUB_RUN_ID: "429",
    GITHUB_RUN_NUMBER: "23",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_SHA: base,
    GITHUB_TOKEN: "fixture-checkout-token",
    FORGEJO_TOKEN: "fixture-checkout-token",
    ACTIONS_RUNTIME_TOKEN: "fixture-artifact-token",
    TRIAL_RUNNER: "factory-workstation",
    TRIAL_RESULT_DIR: result,
    TRIAL_OUTPUT_DIR: root,
  };
  const run = (...args) =>
    spawnSync(process.execPath, [runner, ...args], {
      cwd: checkout,
      encoding: "utf8",
      env,
    });
  const outcome = () =>
    JSON.parse(readFileSync(join(result, "outcome.json"), "utf8"));
  return { root, checkout, git, base, env, run, result, outcome };
}

test("prepares the exact issue event snapshot on a run-specific branch", () => {
  const { base, git, result, run, outcome } = fixture();
  const prepared = run("prepare");
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(
    readFileSync(join(result, "ticket.md"), "utf8"),
    "# Small fixture\n\nKeep the exact ticket text.\n"
  );
  assert.equal(git("branch", "--show-current"), "agent/issue-17-429-2");
  assert.equal(outcome().base_sha, base);
  assert.equal(outcome().route, "workstation-direct");
});

test("exports a verified bundle that a publisher can fetch onto the recorded base", {
  timeout: 60_000,
}, () => {
  const { root, checkout, base, git, run, result, outcome } = fixture();
  assert.equal(run("prepare").status, 0);
  writeFileSync(
    join(checkout, "package.json"),
    JSON.stringify({
      scripts: {
        typecheck: "node --version",
        "lint:boundaries": "node --version",
        test: 'test -z "${GITHUB_TOKEN}${FORGEJO_TOKEN}${ACTIONS_RUNTIME_TOKEN}"',
        build: "node --version",
      },
    })
  );
  git("add", "package.json");
  git("commit", "-qm", "implementation");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(root, "pr-body.md"), "Implemented the trial fixture.\n");

  const finished = run("finish");
  assert.equal(finished.status, 0, finished.stderr);
  const bundle = join(result, "changes.bundle");
  const publisher = join(root, "publisher");
  execFileSync("git", ["init", "--quiet", publisher]);
  const publisherGit = (...args) =>
    execFileSync("git", args, {
      cwd: publisher,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  publisherGit("fetch", "--quiet", checkout, base);
  assert.equal(outcome().status, "success");
  assert.equal(outcome().head_sha, head);
  assert.equal(outcome().bundle_ref, "refs/heads/agent/issue-17-429-2");
  assert.equal(
    git("bundle", "list-heads", bundle),
    `${head} ${outcome().bundle_ref}`
  );
  publisherGit("bundle", "verify", bundle);
  publisherGit("fetch", "--quiet", bundle, outcome().bundle_ref);
  assert.equal(publisherGit("rev-parse", "FETCH_HEAD"), head);
  assert.equal(
    readFileSync(join(result, "pr-summary.md"), "utf8"),
    "Implemented the trial fixture.\n"
  );
});

test("retains the failure stage and withholds a bundle when verification fails", () => {
  const { checkout, git, run, result, outcome } = fixture();
  assert.equal(run("prepare").status, 0);
  writeFileSync(
    join(checkout, "package.json"),
    '{"scripts":{"typecheck":"exit 1"}}'
  );
  git("add", "package.json");
  git("commit", "-qm", "unverified implementation");
  assert.equal(run("finish").status, 1);
  assert.equal(outcome().status, "failure");
  assert.equal(outcome().stage, "typecheck");
  assert.equal(outcome().bundle_ref, null);
  assert.throws(() => readFileSync(join(result, "changes.bundle")), {
    code: "ENOENT",
  });
});

test("prepares the VM direct case and rejects multiple case labels", () => {
  const selected = fixture(["trial:vm-direct"]);
  selected.env.TRIAL_RUNNER = "factory-vm";
  assert.equal(selected.run("prepare").status, 0);
  assert.equal(selected.outcome().route, "vm-direct");

  const ambiguous = fixture(["trial:vm-direct", "trial:vm-magpie"]);
  assert.equal(ambiguous.run("prepare").status, 1);
  assert.match(ambiguous.outcome().error, /exactly one trial case label/);
});

test("typechecks the dispatched commit after clearing the TypeScript cache", () => {
  const { checkout, git, env, run, outcome } = fixture();
  writeFileSync(
    join(checkout, "package.json"),
    JSON.stringify({
      name: "trial-fixture",
      scripts: {
        preinstall:
          "mkdir -p node_modules/.cache && touch node_modules/.cache/tsbuildinfo",
        typecheck: "test ! -f node_modules/.cache/tsbuildinfo",
      },
    })
  );
  writeFileSync(
    join(checkout, "package-lock.json"),
    '{"name":"trial-fixture","lockfileVersion":3,"packages":{"":{"name":"trial-fixture"}}}'
  );
  git("add", ".");
  git("commit", "-qm", "typecheck fixture");
  env.GITHUB_EVENT_NAME = "workflow_dispatch";
  env.TRIAL_BASE_SHA = git("rev-parse", "HEAD");
  writeFileSync(
    env.GITHUB_EVENT_PATH,
    JSON.stringify({
      repository: { default_branch: "main" },
      inputs: { runner: env.TRIAL_RUNNER, base_sha: env.TRIAL_BASE_SHA },
    })
  );
  assert.equal(run("prepare").status, 0);
  assert.equal(run("typecheck").status, 0);
  assert.equal(outcome().status, "success");
  assert.equal(outcome().base_sha, env.TRIAL_BASE_SHA);
  assert.equal(typeof outcome().typecheck_duration_ms, "number");
  assert.ok(outcome().typecheck_completed_at);
});
