import * as path from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { claudeAgent } from "../shared/common";

const magpieGroup = process.env.MAGPIE_ROUTING_GROUP;
const magpieProfile = process.env.PI_CODING_AGENT_DIR;

// The agent edits files and commits them itself, so the repo's pre-commit
// hook runs on its work and it has to fix whatever the hook rejects. It does
// not push or open the PR, and it holds no GitHub token to do either — the
// workflow steps after this one do, where you can read them.
await sandcastle.run({
  name: "implement",
  agent:
    magpieGroup && magpieProfile
      ? sandcastle.pi(`magpie/${magpieGroup}`, {
          sessionStorage: {
            hostSessionsDir: path.join(magpieProfile, "captured-sessions"),
            sandboxSessionsDir: path.join(magpieProfile, "sessions"),
          },
        })
      : claudeAgent(),
  sandbox: noSandbox(),
  logging: { type: "stdout" },
  promptFile:
    magpieGroup && magpieProfile
      ? path.resolve(".sandcastle/agent-workflows/implement/prompt.md")
      : path.join(import.meta.dirname, "prompt.md"),
});
