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

Forgejo Actions run 4 verified a scripted fixture with typecheck and uploaded
its Git bundle, PR summary, and outcome. The host publisher stopped immediately
after pushing `agent/issue-1-run-4`. Forgejo showed the branch and zero PRs for
it. Two subsequent invocations of the publisher reused the same branch and
left one draft PR (#2) and one final outcome comment on issue #1.

[Recovered draft screenshot](recovered-draft.png) ·
[Ticket outcome screenshot](recovery-ticket.png)

## Implement cases

The three cases share the starting commit above, the same ticket title and
body, the image digest above, and Pi 1.7.0. A fresh container in the guest
could reach the private Magpie model catalog. The direct Z.AI credential is
needed before the first two model runs. The Magpie run follows both.

| Case                     | State                         | Served model | Verification and draft |
| ------------------------ | ----------------------------- | ------------ | ---------------------- |
| Workstation, direct Z.AI | Waiting for credential        | Unknown      | Pending                |
| VM, direct Z.AI          | Waiting for workstation case  | Unknown      | Pending                |
| VM, private Magpie       | Waiting for both direct cases | Unknown      | Pending                |

Publication recovery still needs a repeat with a verified Pi result.
