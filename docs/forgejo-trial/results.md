# Forgejo trial results, November 28, 2026

## Runner comparison

Both runs passed `npm run typecheck` at
`56f50613a30181e7146fd22f8f900c1355ca6669` in fresh containers with the same
image digest (`sha256:d862bb5d082c5ae0210ac07e8c0344cb8cf7bef6d78e9b8c50c179da923108ea`).
Both installed dependencies before timing and removed the TypeScript cache.
The image was present on both runner machines. The VM was off during the
workstation run and already running during the guest run.

| Measurement                                 | Workstation, run 6 | Guest, run 8 |
| ------------------------------------------- | -----------------: | -----------: |
| Actions creation to first container command |                1 s |          1 s |
| Actions creation to completion              |               13 s |         15 s |
| Timed typecheck                             |            1.565 s |      1.822 s |
| Mean workstation CPU                        |              15.1% |        24.5% |
| Peak workstation CPU                        |              30.8% |        40.8% |
| Workstation memory before dispatch          |         23,154 MiB |   26,067 MiB |
| Peak workstation memory                     |         23,717 MiB |   26,545 MiB |

The VM run took 2 s longer end to end and used 2,828 MiB more workstation
memory at peak. CPU and memory cover the whole workstation and include
background activity. These are individual runs on one workstation.

The workstation setup reused Docker and added one repository-scoped runner.
The VM added an Ubuntu cloud image, a trial SSH key, cloud-init, a KVM guest
with four vCPUs and 3.5 GiB RAM, and Docker and runner installation inside
the guest. The initial guest boot and guest Docker setup took approximately
one minute after the cloud image was downloaded. The guest uses a persistent
disk, a guest-only key, and no directory shares or SSH-agent forwarding.

The cold-image runs also passed. Run 5 took 180 s on the workstation under
memory pressure with the guest still running on RAM-backed storage. After
moving the guest disk to persistent storage, run 7 took 34 s in the guest,
including 21 s to the first container command. Different storage and host
load make the cold results unsuitable for comparing runner overhead.

[Workstation Actions screenshot](workstation-typecheck.png) ·
[VM Actions screenshot](vm-typecheck.png)

## Publication recovery

The host publisher verified the Pi result from Actions run 12, pushed
`agent/issue-3-12-1` at `6ee26bd34b14c5c0a682359684bc2f2593ca7cbb`, and exited
with code `75`. Forgejo showed one publication branch and zero PRs for it.
Two subsequent invocations reused that branch and left one draft PR (#6)
and one final outcome comment on issue #3. Publication and recovery used
the workstation publisher's credential after the runner had finished.

[Branch before resuming](recovery-branch-only.png) ·
[Recovered Pi draft](recovery-pi-draft.png) ·
[Pi ticket outcome](recovery-pi-ticket.png)

An earlier scripted smoke run also recovered to one
[draft](recovered-draft.png) and one [ticket comment](recovery-ticket.png).

## Implement cases

The three cases share the starting commit above, the same ticket title and
body, the image digest above, and Pi 1.7.0. The fixture asks for a regression
test ensuring every enabled `allowScripts` entry has a corresponding
install script in the npm lockfile. A fresh container in the guest reached
the private Magpie model catalog. The Magpie implement run follows both
direct cases.

| Case                     | Forgejo run                     | Requested model | Served model                              | Verification and draft |
| ------------------------ | ------------------------------- | --------------- | ----------------------------------------- | ---------------------- |
| Workstation, direct Z.AI | [12](workstation-implement.png) | `zai/glm-5.4`   | Unknown                                   | Passed, draft #6       |
| VM, direct Z.AI          | [17](vm-direct-implement.png)   | `zai/glm-5.4`   | Unknown                                   | Passed, draft #7       |
| VM, private Magpie       | [19](vm-magpie-implement.png)   | `auto/glm-5.4`  | [`z-ai-max/glm-5.4`](vm-magpie-model.png) | Passed, draft #8       |

All three runs uploaded the ticket snapshot, Git bundle, PR summary,
and outcome. The ticket snapshots have the same SHA-256 digest and the
published diffs each add the requested coverage in
`scripts/allow-scripts.test.ts`. The watcher published the
[direct VM draft](vm-direct-draft.png) and the
[Magpie draft](vm-magpie-draft.png), then posted the outcomes on the
[direct VM ticket](vm-direct-ticket.png) and the
[Magpie ticket](vm-magpie-ticket.png).

The direct runs recorded the same requested model. Their served model
remains unknown. Magpie identified its selected upstream as
`z-ai-max/glm-5.4`, so the trial establishes the Magpie route and its
reported upstream. It leaves the exact served-backend comparison open.
The Magpie run used a two-hour gateway key restricted to `auto/glm-5.4`.

The [first direct VM attempt](vm-direct-initial-failure.png), run 14, reached
Pi and ran the fixture tests. Oxlint aborted before the commit could pass
the existing hook. The same lint command reproduced the allocator panic
in a fresh container at the unchanged starting commit. It passed after
setting `vm.overcommit_memory=1` in the dedicated guest. The retry and
Magpie case use that guest setting with the same image, repository checks,
and fixture. The typecheck measurements above predate the setting change.

Forgejo displayed a workflow warning on the direct runs because it ignored
the GitHub-style `permissions` field. The Magpie run used the workflow with
that field removed. The implementer received only its route credential,
and the workstation publisher used its separate Forgejo credential.
