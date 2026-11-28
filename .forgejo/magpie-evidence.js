import { writeFileSync } from "node:fs";
import { join } from "node:path";

// oxlint-disable-next-line import/no-default-export -- Pi loads extensions through their default export.
export default function registerMagpieEvidence(pi) {
  pi.on("after_provider_response", ({ status, headers }) => {
    const model = headers["x-magpie-model"];
    if (
      status >= 200 &&
      status < 300 &&
      /^[\w.-]+\/[\w./:@+-]+$/.test(model ?? "")
    ) {
      writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR, "served-model"),
        model
      );
    }
  });
}
