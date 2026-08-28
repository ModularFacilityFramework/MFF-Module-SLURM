# SLURM module configuration

This module's backend needs a few extra environment variables beyond the
`MODULE_DB_*` ones mff-core's install/update flow writes automatically (see
`docs/MFF-Module-SLURM-coreApi.md`'s database section). They go in the **same** module-root
`.env` file (`<mff-core checkout>/App_frontend/src/core/slurm/.env`), added
by hand after install - `backend/config/slurmConfig.js` reads them with the
same `dotenv.parse` pattern as `backend/config/database.js`.

| Variable | Default | Purpose |
|---|---|---|
| `SLURM_SSH_USER` | `slurm` | SSH user this module connects as to restart daemons |
| `SLURM_SSH_KEY_PATH` | *(none - required for restart)* | Path to the private key used for SSH restarts |
| `SLURM_CONTROLLER_HOST` | *(none - required for master restart)* | Hostname of the node running `slurmctld` |
| `SLURM_POLL_INTERVAL_MS` | `300000` (5 min) | How often nodes/partitions/queue are snapshotted into this module's history tables |
| `SLURM_RESTART_NODE_CMD` | `sudo systemctl restart slurmd` | Command run over SSH on a compute node |
| `SLURM_RESTART_MASTER_CMD` | `sudo systemctl restart slurmctld` | Command run over SSH on the controller |
| `SLURM_BIN_SQUEUE` | `squeue` | Override if not on PATH |
| `SLURM_BIN_SCONTROL` | `scontrol` | Override if not on PATH |
| `SLURM_CTLD_LOG_PATH` | `/var/log/slurm/slurmctld.log` | Path on the controller the Logs tab's download button tails |
| `SLURM_LOG_TAIL_LINES` | `10000` | How many lines of that log get downloaded - bounded so this can never try to ship a multi-GB file |
| `SLURM_ADMIN_USER` | `root` | OS user the node-recovery resume command runs as, via local `sudo -u` - see "Node recovery" below. Set to a dedicated non-root Slurm operator account instead if preferred, or `""` (empty) to run as the backend's own OS user with no sudo hop at all |

## What this module does NOT do

- **Provision SSH access.** The SSH key at `SLURM_SSH_KEY_PATH` and the
  corresponding `authorized_keys` entry on every compute node + the
  controller must already exist before restart endpoints will work.
  Detection/stats (`GET /nodes`, `/partitions`, `/stats`, `/stats/history`)
  work without any of this.
- **Provision sudo rights.** The SSH user must be able to run
  `SLURM_RESTART_NODE_CMD`/`SLURM_RESTART_MASTER_CMD` without a password
  prompt (e.g. a `NOPASSWD` sudoers entry scoped to exactly that command) -
  this module has no way to type a password into an SSH session.
- **Provision the local sudo rights `SLURM_ADMIN_USER` needs.** `scontrol
  update NodeName=... State=RESUME` (the Recover action - see below) is a
  Slurm control-plane *write*, not a read, and Slurm enforces its own
  authorization for it independent of the OS: run directly as an arbitrary
  OS user, it fails with `slurm_update error: Invalid user id` - confirmed
  directly against this repo's own dev cluster. `SLURM_ADMIN_USER` (default
  `root`, since Slurm always trusts uid 0 with no `sacctmgr` registration
  needed) tells `resumeNode()` to run the command as that user instead, via
  a local `sudo -u` - which means the backend's own OS user needs
  passwordless sudo rights to run `scontrol` as `SLURM_ADMIN_USER` (a
  `NOPASSWD` sudoers entry). Detection/stats need none of this (those are
  reads).

Both of the above are the cluster administrator's responsibility, set up
directly on the Slurm hosts - not something this repo can orchestrate (same
reasoning as `docs/MFF-Module-SLURM-install.md`'s "no install script" section: infrastructure
provisioning belongs to whoever owns that infrastructure, not to code that
merely uses it).

## How detection works

`backend/services/slurmCli.js` shells out to `scontrol show node --json`,
`scontrol show partition --json`, and `squeue --json` on whatever host this
module's backend process runs on - so that host needs the Slurm client
binaries and Munge authentication already configured to reach the cluster's
`slurmctld` (same as any other Slurm client). No `slurmrestd`, no separate
REST layer.

## Restart audit trail

Every restart attempt (single node, all nodes, master, all-nodes+master, or
a node resume) - success or failure - is logged to this module's
`slurm_restart_log` table (who triggered it, what target, and the
command's output/error) - see `backend/db/schema.sql`.

## Node recovery

The "Recover" action next to a down/drained/unknown node (`NodeTable.js` /
`NodeRecovery.js`) runs `scontrol update NodeName=<node> State=RESUME` as
`SLURM_ADMIN_USER` (via local `sudo -u`, see above) - this is a normal
control-plane call, not an SSH restart, so it needs no `SLURM_SSH_KEY_PATH`
at all. It **does** need the local sudo rights described above - without
them, the button fails cleanly (the UI shows the actual `slurm_update
error: ...` or `sudo: ...` reason next to "still down" rather than silently
doing nothing) but never succeeds. It's the *first*, safest stage of a
three-stage, status-checked escalation: the backend re-checks the node's
actual state afterwards and reports whether it actually cleared the
problem. Only if it didn't does the UI offer stage 2 (restart that node's
`slurmd`, the existing SSH-based restart) and, only if that also didn't fix
it, stage 3 (restart `slurmctld` - cluster-wide, with its own
confirmation). Stages 2 and 3 need SSH configuration; stage 1 needs the
local sudo rights above instead.

## Logs tab

Downloads the tail of `SLURM_CTLD_LOG_PATH` from `SLURM_CONTROLLER_HOST`
over SSH - same SSH configuration requirement as restarts.
