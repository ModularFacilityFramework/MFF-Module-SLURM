# SLURM module configuration

This module's backend needs a few extra environment variables beyond the
`MODULE_DB_*` ones mff-core's install/update flow writes automatically (see
`docs/coreApi.md`'s database section). They go in the **same** module-root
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

Both of the above are the cluster administrator's responsibility, set up
directly on the Slurm hosts - not something this repo can orchestrate (same
reasoning as `docs/install.md`'s "no install script" section: infrastructure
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

Every restart attempt (single node, all nodes, master, or all-nodes+master),
success or failure, is logged to this module's `slurm_restart_log` table
(who triggered it, what target, and the SSH output/error) - see
`backend/db/schema.sql`.
