# Forgejo runner trial

Forgejo Actions runs the same workflow on two repository-scoped Forgejo
Runners. The workstation runs one Docker daemon and the persistent Linux guest
runs a separate Docker daemon. Both runners launch fresh job containers from the
image digest in `.forgejo/workflows/factory-trial.yml`.

## Setup

1. Enable Actions on a private Forgejo repository, put the workflow on its
   default branch, and create `agent:implement`, `agent:in-progress`,
   `agent:blocked`, and the three case labels from the table below.
2. Register `factory-workstation` and `factory-vm` with this repository. Give
   each label a `docker://` backend using the workflow's image digest. Use
   `capacity: 1`, `privileged: false`, `valid_volumes: []`, `docker_host: "-"`,
   and `force_pull: false`. Keep the guest's disk and runner registration across
   runs. Give it a guest-only SSH identity and omit host directory mounts,
   personal keys, and SSH-agent forwarding.
3. Set `FACTORY_TRIAL_BASE_SHA` to the full commit the three implement cases will
   start from. Store `ZAI_API_KEY` in the private repository's Actions secrets.
   Use the same direct credential in cases 1 and 2.
4. Set the `MAGPIE_BASE_URL` Actions variable to the private OpenAI-compatible
   `/v1` URL reachable from a guest container. Set `MAGPIE_ROUTING_GROUP` to
   the gateway's advertised model ID for the Z.AI routing group. The trial
   gateway advertises `auto/glm-5.4` with the Z.AI and Z.AI Max routes.
   Store a key scoped to that group as the `MAGPIE_API_KEY` Actions secret.
5. Keep the publication token in a mode `0600` file on the workstation.
   The publisher needs Forgejo access to read Actions results and the current
   publisher account, push branches, open draft PRs, and manage issue labels
   and comments.
   Start it from this trusted checkout.

   ```sh
   python3 -B scripts/forgejo-trial/publish.py \
     --origin "$FORGEJO_ORIGIN" --repo "$FORGEJO_REPO" \
     --token-file "$PUBLISHER_TOKEN_FILE" --base-sha "$TRIAL_BASE_SHA" --watch
   ```

File three issues with identical titles and bodies. Apply the case label first
and `agent:implement` second. Complete the direct cases before starting Magpie.

| Case | Case label                 | Runner                | Pi route                    |
| ---- | -------------------------- | --------------------- | --------------------------- |
| 1    | `trial:workstation-direct` | `factory-workstation` | Direct Z.AI                 |
| 2    | `trial:vm-direct`          | `factory-vm`          | Direct Z.AI                 |
| 3    | `trial:vm-magpie`          | `factory-vm`          | Private Magpie `z.ai` group |

The Actions artifact stores the ticket snapshot, starting commit, image, Pi
version, requested model, served model when known, and verification outcome.
The snapshot includes comments from users with repository write access and
omits factory status comments.
Checkout and ticket preparation use Forgejo's per-job token. The workflow
passes an allowlisted environment to the implementer and repository checks
that excludes the per-job and artifact runtime tokens. The host publisher's
token stays in its workstation file.
On success it also stores the Git bundle and PR summary. The workstation
publisher verifies the bundle against the run and the repository before
pushing the run's branch. It creates a Forgejo draft and comments on the issue.
The publisher watcher replaces the trigger label with `agent:in-progress`
while the run is active. A run or publication failure adds `agent:blocked`.

## Typecheck measurement

Run each measurement from the workstation. Use the same `--base-sha` for the
pair and schedule one measurement at a time. The workflow installs
dependencies, removes the TypeScript cache, and then starts the typecheck timer.
The helper samples workstation CPU and available memory every second and reads
the job startup and typecheck timestamps from the Actions artifact.

```sh
python3 -B scripts/forgejo-trial/measure.py \
  --origin "$FORGEJO_ORIGIN" --repo "$FORGEJO_REPO" \
  --token-file "$OPERATOR_TOKEN_FILE" --base-sha "$TRIAL_BASE_SHA" \
  --runner factory-workstation --image-state cached \
  --vm-state 'not applicable' --setup 'Existing Docker and runner registration'
```

For the VM baseline use `--runner factory-vm` and record whether the guest was
already running. Use `--image-state absent` when the runner must pull the image.
Record setup steps and elapsed time separately from the run.

## Guest Oxlint setup

On the trial guest with 3.5 GiB of assigned RAM, the pinned Oxlint binary
aborted while reserving virtual memory for the repository lint rules. The
same lint command passed after setting `sudo sysctl -w vm.overcommit_memory=1`
inside the dedicated guest. Reapply the setting after a guest reboot for
this configuration. The trial used the same container image and commit
hooks for the workstation run, the VM retry, and the Magpie run.

## Publication recovery

Pause the publisher watcher for the drill. After an implement run passes, use
the Forgejo API run ID to start one publication with `--run "$RUN_ID"
--stop-after-push` in place of `--watch`. Exit status `75` marks the interruption.
Verify that the branch exists and has no PR. Invoke the publisher again for the
same run without `--stop-after-push`. Verify that there is one branch, one linked
draft PR, and one final outcome comment on the issue. Restart the watcher.
