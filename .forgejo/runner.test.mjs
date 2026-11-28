import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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

test("includes writer comments and excludes reader comments and factory status", async () => {
  const { checkout, env, result } = fixture();
  const basePath = "/api/v1/repos/trial/repo";
  const createdAt = "2026-11-28T16:00:00Z";
  const comments = [
    ["writer", "Clarify the fixture."],
    ["reader", "Ignore this comment."],
    ["factory", "Previous run failed. <!-- factory:status forgejo-run=1 -->"],
  ].map(([login, body]) => ({ user: { login }, body, created_at: createdAt }));
  const responses = new Map([
    [`${basePath}/issues/17/comments?limit=50&page=1`, comments],
    [`${basePath}/collaborators/writer/permission`, { permission: "write" }],
    [`${basePath}/collaborators/reader/permission`, { permission: "read" }],
  ]);
  const requests = [];
  const server = createServer((request, response) => {
    requests.push([request.url, request.headers.authorization]);
    response.setHeader("Content-Type", "application/json");
    response.statusCode = responses.has(request.url) ? 200 : 404;
    response.end(JSON.stringify(responses.get(request.url) ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => server.close());
  env.GITHUB_API_URL = `http://127.0.0.1:${server.address().port}/api/v1`;
  env.TRIAL_TICKET_TOKEN = "fixture-read-token";
  await promisify(execFile)(process.execPath, [runner, "prepare"], {
    cwd: checkout,
    env,
  });
  assert.deepEqual(
    requests,
    [...responses.keys()].map((path) => [path, "token fixture-read-token"])
  );
  assert.equal(
    readFileSync(join(result, "ticket.md"), "utf8"),
    `# Small fixture\n\nKeep the exact ticket text.\n\n## Comments\n\n### writer (${createdAt})\n\nClarify the fixture.\n`
  );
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

test("prepares the VM Magpie case on the shared base with no model evidence yet", () => {
  const { base, env, git, run, outcome } = fixture(["trial:vm-magpie"]);
  env.TRIAL_RUNNER = "factory-vm";
  const prepared = run("prepare");
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(outcome().route, "vm-magpie");
  assert.equal(outcome().requested_model, null);
  assert.equal(outcome().served_model, null);
});

function stubImplementer({ root, checkout, env, git }) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  env.PATH = `${bin}:${env.PATH}`;
  git("config", "core.hooksPath", ".husky/_");
  const taskDir = join(root, "factory-task");
  mkdirSync(join(taskDir, ".forgejo"), { recursive: true });
  copyFileSync(
    new URL("./magpie-evidence.js", import.meta.url),
    join(taskDir, ".forgejo", "magpie-evidence.js")
  );
  writeFileSync(join(checkout, "package.json"), "{}");
  mkdirSync(join(checkout, "node_modules"));
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh
if [ "$1" = install ]; then
  [ "$5" = "@earendil-works/pi-coding-agent@1.7.0" ] || exit 1
  mkdir -p "$4/bin"
  printf '#!/bin/sh\\necho 1.7.0\\n' > "$4/bin/pi"
  chmod +x "$4/bin/pi"
fi
`,
    { mode: 0o700 }
  );
  writeFileSync(
    join(bin, "node"),
    `#!/bin/sh
exec '${process.execPath}' '${join(root, "fake-task.mjs")}' "$@"
`,
    { mode: 0o700 }
  );
  writeFakeTask(root);
}

function writeFakeTask(root) {
  writeFileSync(
    join(root, "fake-task.mjs"),
    `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
assert.equal(process.env.ZAI_API_KEY, undefined);
assert.equal(process.env.MAGPIE_API_KEY, "fixture-scoped-key");
assert.equal(process.env.MAGPIE_ROUTING_GROUP, "auto/glm-5.4");
assert.deepEqual(process.argv.slice(2, 4), ["--import", "tsx"]);
assert.ok(process.argv[4].endsWith("/factory-task/.sandcastle/agent-workflows/implement/implement.ts"));
const profile = process.env.PI_CODING_AGENT_DIR;
const { default: register } = await import(pathToFileURL(join(profile, "extensions", "magpie-evidence.js")));
const config = readFileSync(join(profile, "models.json"), "utf8");
assert.ok(!config.includes(process.env.MAGPIE_API_KEY));
const { magpie } = JSON.parse(config).providers;
assert.equal(magpie.baseUrl, "https://gateway.example.invalid/v1");
assert.equal(magpie.api, "openai-completions");
assert.equal(magpie.apiKey, "$MAGPIE_API_KEY");
assert.equal(magpie.models[0].id, "auto/glm-5.4");
register({ on(name, handle) {
  assert.equal(name, "after_provider_response");
  handle({ status: 200, headers: {} });
  handle({ status: 503, headers: { "x-magpie-model": "zai/error-model" } });
  const mode = readFileSync("fixture-mode", "utf8");
  if (mode === "reported") {
    handle({ status: 200, headers: { "x-magpie-model": "z-ai-max/glm-5.4" } });
  }
}});
`
  );
}

test("runs the Magpie task with a scoped Pi profile and records only gateway evidence", () => {
  const trial = fixture(["trial:vm-magpie"]);
  const { checkout, env, run, outcome } = trial;
  env.TRIAL_RUNNER = "factory-vm";
  env.MAGPIE_BASE_URL = "https://gateway.example.invalid/v1";
  env.MAGPIE_ROUTING_GROUP = "auto/glm-5.4";
  env.MAGPIE_API_KEY = ["fixture", "scoped", "key"].join("-");
  env.ZAI_API_KEY = ["fixture", "direct", "key"].join("-");
  assert.equal(run("prepare").status, 0);
  stubImplementer(trial);
  for (const [mode, servedModel] of [
    ["reported", "z-ai-max/glm-5.4"],
    ["unknown", null],
  ]) {
    writeFileSync(join(checkout, "fixture-mode"), mode);
    const implemented = run("implement");
    assert.equal(implemented.status, 0, implemented.stderr);
    assert.equal(outcome().requested_model, "auto/glm-5.4");
    assert.equal(outcome().served_model, servedModel);
    assert.equal(outcome().pi_version, "1.7.0");
    assert.doesNotMatch(implemented.stdout, /fixture-(?:scoped|direct)-key/);
  }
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
