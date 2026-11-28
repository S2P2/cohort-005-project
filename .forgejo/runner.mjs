import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
const resultDir = process.env.TRIAL_RESULT_DIR;
const outputDir = process.env.TRIAL_OUTPUT_DIR ?? "/tmp";
const outcomePath = join(resultDir, "outcome.json");
const command = process.argv[2];
const implement = process.env.GITHUB_EVENT_NAME === "issues";
const routes = {
  "trial:workstation-direct": ["workstation-direct", "factory-workstation"],
  "trial:vm-direct": ["vm-direct", "factory-vm"],
  "trial:vm-magpie": ["vm-magpie", "factory-vm"],
};

const shellEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: "C.UTF-8",
  CI: "true",
};
const piVersion = "1.7.0";
const implementTask = ".sandcastle/agent-workflows/implement/implement.ts";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", env: shellEnv }).trim();
}

function save() {
  writeFileSync(outcomePath, `${JSON.stringify(outcome, null, 2)}\n`);
}

function stage(name, action) {
  outcome.stage = name;
  save();
  process.stdout.write(`\n${new Date().toISOString()} ${name}\n`);
  action();
}

function npm(...args) {
  execFileSync("npm", args, { stdio: "inherit", env: shellEnv });
}

function magpieConfig() {
  const baseUrl = URL.parse(process.env.MAGPIE_BASE_URL ?? "");
  if (
    !baseUrl ||
    !["https:", "http:"].includes(baseUrl.protocol) ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash ||
    !baseUrl.pathname.replace(/\/$/, "").endsWith("/v1")
  ) {
    throw new Error("Set MAGPIE_BASE_URL to the private gateway's /v1 URL.");
  }
  const group = process.env.MAGPIE_ROUTING_GROUP;
  if (!/^(?:group|auto)\/[a-zA-Z0-9._-]+$/.test(group ?? "")) {
    throw new Error(
      "Set MAGPIE_ROUTING_GROUP to the gateway's advertised routing-group model ID."
    );
  }
  const key = process.env.MAGPIE_API_KEY;
  if (!key?.trim())
    throw new Error("Configure the MAGPIE_API_KEY Actions secret.");
  return { baseUrl: baseUrl.href.replace(/\/$/, ""), group, key };
}

function writeMagpieProfile(profile, taskDir, { baseUrl, group }) {
  const extensions = join(profile, "extensions");
  mkdirSync(extensions);
  copyFileSync(
    join(taskDir, ".forgejo/magpie-evidence.js"),
    join(extensions, "magpie-evidence.js")
  );
  writeFileSync(
    join(profile, "models.json"),
    JSON.stringify({
      providers: {
        magpie: {
          baseUrl,
          api: "openai-completions",
          apiKey: "$MAGPIE_API_KEY",
          compat: { sendSessionAffinityHeaders: true },
          models: [
            {
              id: group,
              name: "Magpie GLM-5.4",
              contextWindow: 1_000_000,
              maxTokens: 131_072,
              input: ["text", "image"],
              reasoning: true,
              thinkingLevelMap: {
                high: "high",
                low: "low",
                max: "max",
                medium: null,
                minimal: null,
                off: null,
                xhigh: null,
              },
            },
          ],
        },
      },
    })
  );
}

function runMagpieTask(magpie) {
  const taskDir = join(outputDir, "factory-task");
  const dependencies = join(taskDir, "node_modules");
  if (!existsSync(dependencies))
    symlinkSync(resolve("node_modules"), dependencies);
  writeFileSync(join(taskDir, "package.json"), '{"type":"module"}\n');
  const profile = mkdtempSync(join(outputDir, "factory-pi-profile-"));
  const evidence = join(profile, "served-model");
  try {
    writeMagpieProfile(profile, taskDir, magpie);
    execFileSync("node", ["--import", "tsx", join(taskDir, implementTask)], {
      stdio: "inherit",
      env: {
        ...shellEnv,
        MAGPIE_API_KEY: magpie.key,
        MAGPIE_ROUTING_GROUP: magpie.group,
        PI_CODING_AGENT_DIR: profile,
      },
    });
  } finally {
    outcome.served_model = existsSync(evidence)
      ? readFileSync(evidence, "utf8")
      : null;
    rmSync(profile, { recursive: true, force: true });
  }
}

function runImplementer() {
  const magpie = outcome.route === "vm-magpie" ? magpieConfig() : null;
  const key = magpie ? undefined : process.env.ZAI_API_KEY;
  if (magpie) outcome.requested_model = magpie.group;
  else if (!key) throw new Error("Configure the ZAI_API_KEY Actions secret.");
  stage("install", () => npm("ci"));
  stage("seed", () => {
    npm("run", "db:migrate");
    npm("run", "db:seed");
    if (git("config", "core.hooksPath") !== ".husky/_") {
      throw new Error("The pre-commit hook is missing.");
    }
  });
  const piPrefix = join(outputDir, "factory-pi");
  stage("install-pi", () => {
    npm(
      "install",
      "--global",
      "--prefix",
      piPrefix,
      `@earendil-works/pi-coding-agent@${piVersion}`
    );
    shellEnv.PATH = `${join(piPrefix, "bin")}:${shellEnv.PATH}`;
    outcome.pi_version = execFileSync("pi", ["--version"], {
      encoding: "utf8",
      env: shellEnv,
    }).trim();
  });
  stage("implement", () => {
    if (magpie) return runMagpieTask(magpie);
    execFileSync("node", ["--import", "tsx", implementTask], {
      stdio: "inherit",
      env: { ...shellEnv, ZAI_API_KEY: key },
    });
  });
}

function bundleRef() {
  return `refs/heads/agent/issue-${outcome.issue_number}-${outcome.run_id}-${outcome.run_attempt}`;
}

function committedHead() {
  const head = git("rev-parse", "HEAD");
  if (
    head === outcome.base_sha ||
    git("symbolic-ref", "HEAD") !== bundleRef()
  ) {
    throw new Error(
      "The agent must commit the implementation on the trial branch."
    );
  }
  git("merge-base", "--is-ancestor", outcome.base_sha, head);
  if (git("status", "--porcelain")) {
    throw new Error("The agent left uncommitted changes.");
  }
  if (
    git(
      "diff",
      "--name-only",
      outcome.base_sha,
      head,
      "--",
      ".forgejo",
      ".github"
    )
  ) {
    throw new Error(
      "The agent changed an Actions workflow or its runner scripts."
    );
  }
  return head;
}

function finishImplementation() {
  const head = committedHead();
  for (const check of ["typecheck", "lint:boundaries", "test"]) {
    stage(check, () => npm("run", check));
  }
  if (git("diff", "--name-only", outcome.base_sha, head, "--", "app")) {
    stage("test:mutation", () => npm("run", "test:mutation"));
  }
  stage("build", () => npm("run", "build"));
  stage("bundle", () => {
    if (committedHead() !== head) throw new Error("Verification moved HEAD.");
    const summary = join(outputDir, "pr-body.md");
    if (!lstatSync(summary).isFile() || !readFileSync(summary, "utf8").trim()) {
      throw new Error("The agent must leave a nonempty PR summary.");
    }
    copyFileSync(summary, join(resultDir, "pr-summary.md"));

    const evidenceDir = join(outputDir, "evidence");
    if (existsSync(evidenceDir) && lstatSync(evidenceDir).isDirectory()) {
      const screenshots = readdirSync(evidenceDir, {
        withFileTypes: true,
      }).filter((entry) => entry.isFile() && entry.name.endsWith(".png"));
      for (const { name } of screenshots) {
        mkdirSync(join(resultDir, "evidence"), { recursive: true });
        copyFileSync(
          join(evidenceDir, name),
          join(resultDir, "evidence", name)
        );
      }
    }

    const bundle = join(resultDir, "changes.bundle");
    const ref = bundleRef();
    git("bundle", "create", bundle, ref, `^${outcome.base_sha}`);
    if (git("bundle", "list-heads", bundle) !== `${head} ${ref}`) {
      throw new Error("The bundle does not advertise the verified head.");
    }
    outcome.head_sha = head;
    outcome.bundle_ref = ref;
  });
}

function runTypecheck(clock) {
  stage("install", () => npm("ci"));
  stage("typecheck", () => {
    rmSync("node_modules/.cache/tsbuildinfo", { force: true });
    outcome.typecheck_started_at = clock.timestamp();
    const started = clock.monotonic();
    try {
      npm("run", "typecheck");
    } finally {
      outcome.typecheck_duration_ms = Math.round(clock.monotonic() - started);
      outcome.typecheck_completed_at = clock.timestamp();
    }
  });
}

async function trustedComments(number) {
  const token = process.env.TRIAL_TICKET_TOKEN;
  if (!token) return "";
  const repository = process.env.GITHUB_REPOSITORY.split("/")
    .map(encodeURIComponent)
    .join("/");
  const api = `${process.env.GITHUB_API_URL}/repos/${repository}`;
  const request = (path) =>
    fetch(`${api}${path}`, {
      headers: { Authorization: `token ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  const permissions = new Map();
  const canWrite = async (login) => {
    if (permissions.has(login)) return permissions.get(login);
    const access = await request(
      `/collaborators/${encodeURIComponent(login)}/permission`
    );
    if (!access.ok && access.status !== 404) {
      throw new Error(
        `Could not check repository permissions (HTTP ${access.status}).`
      );
    }
    const permission = access.ok ? (await access.json()).permission : null;
    const writable = ["owner", "admin", "write"].includes(permission);
    permissions.set(login, writable);
    return writable;
  };
  const trusted = [];
  for (let page = 1; ; page++) {
    const response = await request(
      `/issues/${number}/comments?limit=50&page=${page}`
    );
    if (!response.ok)
      throw new Error(
        `Could not read issue comments (HTTP ${response.status}).`
      );
    const comments = await response.json();
    for (const { user, body, created_at: createdAt } of comments) {
      const login = user?.login;
      if (!login || body.includes("<!-- factory:status")) continue;
      if (await canWrite(login))
        trusted.push(`\n### ${login} (${createdAt})\n\n${body}\n`);
    }
    if (comments.length < 50) break;
  }
  return trusted.length ? `\n## Comments\n${trusted.join("")}` : "";
}

async function prepareImplementation() {
  const labels = event.issue?.labels;
  if (
    !Array.isArray(labels) ||
    labels.some((label) => typeof label?.name !== "string")
  ) {
    throw new Error("The Forgejo event is missing a valid issue label list.");
  }
  const selected = labels
    .map(({ name }) => name)
    .filter((name) => Object.hasOwn(routes, name));
  if (event.label?.name !== "agent:implement" || selected.length !== 1) {
    throw new Error(
      "Apply exactly one trial case label before agent:implement."
    );
  }
  const [route, runner] = routes[selected[0]];
  outcome.route = route;
  if (runner !== outcome.runner) {
    throw new Error(`The ${route} trial requires ${runner}.`);
  }

  const { number, title, body } = event.issue;
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof title !== "string" ||
    (body != null && typeof body !== "string")
  ) {
    throw new Error(
      "The Forgejo event has an invalid issue number, title, or body."
    );
  }
  const ticket = `# ${title}\n\n${body ?? ""}\n${await trustedComments(number)}`;
  writeFileSync(join(resultDir, "ticket.md"), ticket);
  writeFileSync(join(outputDir, "ticket.md"), ticket);

  if (route !== "vm-magpie") outcome.requested_model = "zai/glm-5.4";
  if (
    ![outcome.run_id, outcome.run_attempt].every((id) => /^[1-9]\d*$/.test(id))
  ) {
    throw new Error("The event is missing the Forgejo run ID or attempt.");
  }
  git("config", "user.name", "agent-factory[bot]");
  git("config", "user.email", "agent-factory@users.noreply.local");
  git(
    "switch",
    "--create",
    bundleRef().slice("refs/heads/".length),
    outcome.base_sha
  );
}

async function prepare() {
  if (!/^[a-f0-9]{40}$/.test(outcome.base_sha)) {
    throw new Error("The trial base must be a full commit SHA.");
  }
  if (implement) {
    await prepareImplementation();
    return;
  }
  if (
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    event.inputs?.base_sha !== outcome.base_sha ||
    event.inputs?.runner !== outcome.runner
  ) {
    throw new Error("Dispatch typecheck with an explicit runner and base SHA.");
  }
  git("switch", "--detach", outcome.base_sha);
}

mkdirSync(resultDir, { recursive: true });
const outcome =
  command === "prepare"
    ? {
        schema_version: 1,
        status: "failure",
        stage: "prepare",
        repository: process.env.GITHUB_REPOSITORY,
        issue_number: event.issue?.number ?? null,
        run_id: process.env.GITHUB_RUN_ID,
        run_number: process.env.GITHUB_RUN_NUMBER,
        run_attempt: process.env.GITHUB_RUN_ATTEMPT,
        runner: process.env.TRIAL_RUNNER,
        route: null,
        base_ref: event.repository?.default_branch ?? null,
        base_sha: process.env.TRIAL_BASE_SHA || process.env.GITHUB_SHA,
        head_sha: null,
        bundle_ref: null,
        image: process.env.TRIAL_IMAGE,
        pi_version: null,
        requested_model: null,
        served_model: null,
        started_at: new Date().toISOString(),
        job_started_at: process.env.TRIAL_JOB_STARTED_AT ?? null,
      }
    : JSON.parse(readFileSync(outcomePath, "utf8"));

try {
  if (command === "prepare") await prepare();
  else if (command === "implement") runImplementer();
  else if (command === "finish" || command === "typecheck") {
    if (command === "finish") finishImplementation();
    else
      runTypecheck({
        timestamp: () => new Date().toISOString(),
        monotonic: () => performance.now(),
      });
    outcome.status = "success";
    outcome.stage = "complete";
    outcome.completed_at = new Date().toISOString();
  } else throw new Error(`Unknown command: ${command}`);
} catch (error) {
  outcome.error = error.message;
  outcome.completed_at = new Date().toISOString();
  console.error(error.message);
  process.exitCode = 1;
} finally {
  save();
  process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
}
