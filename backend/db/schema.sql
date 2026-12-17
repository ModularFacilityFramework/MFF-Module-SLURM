-- This module's own tables. No migrations, ever - this file is the single
-- source of truth for this module's schema, edited directly (same rule as
-- mff-core's own App_backend/install/schema.sql). Every table MUST be
-- prefixed with module.manifest.json's tablePrefix ("slurm_").
--
-- Imported by mff-core's own moduleDatabaseProvisioner.js, against this
-- module's own dedicated database (mff_module_slurm) created for it at
-- Install/Update time - see docs/coreApi.md's database section. For local
-- dev, dev/db/dev-setup.js imports this same file against a throwaway
-- slurm_dev database instead - a separate, non-interacting system.
--
-- No FKs to core tables (e.g. setup_users) on purpose: this file also runs
-- standalone against dev/db/dev-setup.js's throwaway slurm_dev database,
-- which has no such tables at all.
--
-- "No migrations, ever" means this file is edited directly rather than
-- adding a separate migration file - it does NOT mean an already-installed
-- database silently stays on the old shape. CREATE TABLE IF NOT EXISTS is a
-- no-op against a table that already exists, so a column added here after
-- a real install already happened needs its own idempotent ALTER TABLE
-- statement below the table's CREATE - MariaDB supports IF NOT EXISTS on
-- ADD COLUMN specifically for this. Forgetting this step is exactly how
-- "column doesn't exist" / "invalid ENUM value" errors happen against a
-- real install that hasn't been through a fresh CREATE TABLE.

-- One row per node per poll (backend/services/slurmPoller.js). Lets the
-- history endpoint chart a node's state/utilization over time.
CREATE TABLE IF NOT EXISTS slurm_node_snapshot (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  node_name VARCHAR(255) NOT NULL,
  state VARCHAR(64) NOT NULL,
  state_reason VARCHAR(255),
  partitions VARCHAR(255),
  cpus_total INT,
  cpus_alloc INT,
  mem_total_mb INT,
  mem_alloc_mb INT,
  captured_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_node_captured (node_name, captured_at),
  KEY idx_captured (captured_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per partition per poll.
CREATE TABLE IF NOT EXISTS slurm_partition_snapshot (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  partition_name VARCHAR(255) NOT NULL,
  state VARCHAR(64) NOT NULL,
  total_nodes INT,
  nodes_idle INT,
  nodes_alloc INT,
  nodes_down INT,
  nodes_other INT,
  total_cpus INT,
  cpus_allocated INT,
  jobs_running INT,
  jobs_pending INT,
  captured_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_partition_captured (partition_name, captured_at),
  KEY idx_captured (captured_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- jobs_running/jobs_pending/cpus_allocated were added after this table's
-- original CREATE shipped - an already-installed database needs these
-- added explicitly, since CREATE TABLE IF NOT EXISTS above is a no-op
-- once the table exists. cpus_allocated is CPUs actually allocated by
-- jobs submitted *to this partition* (from squeue), not derived from
-- node state - nodes_alloc above reflects whether the underlying
-- hardware is busy at all, which is NOT the same thing on a cluster
-- where two partitions share the same node pool (a node can be busy
-- with another partition's job while this partition's own cpus_allocated
-- is genuinely zero).
ALTER TABLE slurm_partition_snapshot ADD COLUMN IF NOT EXISTS jobs_running INT;
ALTER TABLE slurm_partition_snapshot ADD COLUMN IF NOT EXISTS jobs_pending INT;
ALTER TABLE slurm_partition_snapshot ADD COLUMN IF NOT EXISTS cpus_allocated INT;

-- One row per poll, cluster-wide job queue counts.
CREATE TABLE IF NOT EXISTS slurm_job_queue_snapshot (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  jobs_running INT,
  jobs_pending INT,
  jobs_other INT,
  captured_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_captured (captured_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Audit trail for every restart action taken through this module (see
-- backend/services/slurmRestart.js and backend/routes/slurmRoutes.js). Every
-- attempt is logged here, success or failure, since restarting slurm daemons
-- is a destructive, high-blast-radius admin action.
CREATE TABLE IF NOT EXISTS slurm_restart_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  action ENUM('node', 'all_nodes', 'master', 'all', 'node_resume') NOT NULL,
  target VARCHAR(255) NOT NULL,
  triggered_by_user_id BIGINT NOT NULL,
  triggered_by_username VARCHAR(255) NOT NULL,
  success BOOLEAN NOT NULL,
  detail TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 'node_resume' was added to this ENUM after the table's original CREATE
-- shipped. Re-declaring the full ENUM is naturally idempotent (a no-op
-- once already applied), so this always runs, unguarded - unlike ADD
-- COLUMN, MODIFY COLUMN has no IF NOT EXISTS form to guard it with anyway.
ALTER TABLE slurm_restart_log MODIFY COLUMN action ENUM('node', 'all_nodes', 'master', 'all', 'node_resume') NOT NULL;

-- GPU memory size per model, admin-entered (Job Profiles tab). Slurm
-- itself exposes no GPU memory data anywhere - scontrol's gres/gres_used
-- strings only ever give model name + count (e.g. "gpu:quadro_rtx_5000:8")
-- - confirmed directly against the real cluster. Model name must match
-- exactly what appears in that gres string.
CREATE TABLE IF NOT EXISTS slurm_gpu_model (
  model VARCHAR(255) NOT NULL PRIMARY KEY,
  memory_gb INT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Admin-configured facility policy: for a job requesting N GPUs, which
-- partition/gres/cpus/mem/time to hand back to a requesting module (e.g.
-- ABCFold's coreApi.slurm.getResourceProfile()). Genuinely a policy
-- decision, not derivable from live Slurm state - "sensible CPU:GPU
-- ratio" and "default/max walltime willing to grant" are facility
-- choices, not Slurm facts.
CREATE TABLE IF NOT EXISTS slurm_resource_profile (
  gpu_count INT NOT NULL PRIMARY KEY,
  partition_name VARCHAR(255) NOT NULL,
  gres VARCHAR(255) NOT NULL,
  cpus_per_task INT NOT NULL,
  mem VARCHAR(50) NOT NULL,
  time VARCHAR(50) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Audit trail + ownership record for every job submitted through this
-- module's external API (backend/routes/slurmApiRoutes.js) on behalf of
-- another module (e.g. ABCFold) - lets the status-check route restrict
-- "can this caller see this job" to its own submitter or an admin.
CREATE TABLE IF NOT EXISTS slurm_submitted_job (
  job_id BIGINT NOT NULL PRIMARY KEY,
  submitted_by_user_id BIGINT NOT NULL,
  submitted_by_username VARCHAR(255) NOT NULL,
  job_name VARCHAR(255),
  work_dir VARCHAR(500),
  -- the server account the job was submitted as; NULL for jobs queued before
  -- jobs ran as the user
  run_as VARCHAR(255),
  -- set for a service job (slurmServiceJobs.js), which runs under the
  -- backend's account; NULL for an ordinary one
  kind VARCHAR(32),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_submitted_by (submitted_by_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE slurm_submitted_job ADD COLUMN IF NOT EXISTS run_as VARCHAR(255);
ALTER TABLE slurm_submitted_job ADD COLUMN IF NOT EXISTS kind VARCHAR(32);

-- What a project member was given in a project owner's workspace
-- (slurmProjectAccess.js), so it can be taken back when they leave.
CREATE TABLE IF NOT EXISTS slurm_project_folder (
  project_id VARCHAR(64) NOT NULL,
  user_id BIGINT NOT NULL,
  folder VARCHAR(500) NOT NULL,
  -- the member's server account, and the owner's workspace
  uid BIGINT NOT NULL,
  workspace VARCHAR(500) NOT NULL,
  -- the member's own folder for the project, holding the job folder
  member_root VARCHAR(500) NOT NULL,
  -- what the member has on it now: write, read or none
  access VARCHAR(8) NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, user_id, folder),
  KEY idx_project_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Nodes an administrator has accepted as they are (down or drained), so the
-- daily report (slurmDailyReport.js) leaves them out. Forgotten as soon as the
-- node's state or reason changes.
CREATE TABLE IF NOT EXISTS slurm_report_accepted (
  node_name VARCHAR(255) NOT NULL PRIMARY KEY,
  -- 'down' or 'drained'
  fault VARCHAR(8) NOT NULL,
  reason VARCHAR(500) NOT NULL,
  accepted_by VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Audit trail for every admin change made through the Users / Accounts /
-- Runtime / Config tabs (backend/routes/slurmAdminRoutes.js): who, what,
-- the exact commands that ran, the state they changed, and the result.
CREATE TABLE IF NOT EXISTS slurm_admin_audit (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  category VARCHAR(32) NOT NULL,
  action VARCHAR(64) NOT NULL,
  target VARCHAR(255) NOT NULL,
  commands MEDIUMTEXT,
  before_state MEDIUMTEXT,
  success BOOLEAN NOT NULL,
  detail MEDIUMTEXT,
  user_id BIGINT NOT NULL,
  username VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_created (created_at),
  KEY idx_category (category, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- What a user's associations looked like before "Block" set MaxSubmitJobs=0
-- on them, so "Unblock" can restore exactly that. A row exists only while
-- the user is blocked through this module.
CREATE TABLE IF NOT EXISTS slurm_user_block (
  username VARCHAR(255) NOT NULL PRIMARY KEY,
  previous_state TEXT NOT NULL,
  blocked_by_user_id BIGINT NOT NULL,
  blocked_by_username VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Every slurm.conf / gres.conf change made from the Config tab
-- (backend/services/slurmConfigApply.js): the full previous and new file
-- content (the backup), the diff, each step with its result, and the
-- outcome. 'applying' that never finished (backend stopped mid-change) is
-- flipped to 'interrupted' on the next start.
CREATE TABLE IF NOT EXISTS slurm_config_change (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  file_name VARCHAR(64) NOT NULL,
  status ENUM('applying', 'applied', 'rolled_back', 'rollback_failed', 'interrupted') NOT NULL,
  action VARCHAR(20) NOT NULL,
  user_id BIGINT NOT NULL,
  username VARCHAR(255) NOT NULL,
  before_content MEDIUMTEXT,
  after_content MEDIUMTEXT,
  before_sha CHAR(64) NOT NULL,
  after_sha CHAR(64) NOT NULL,
  diff_text MEDIUMTEXT,
  steps MEDIUMTEXT,
  detail MEDIUMTEXT,
  parent_change_id BIGINT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  finished_at TIMESTAMP NULL,
  KEY idx_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- GPU allocations (finance) -> Slurm access. Which Slurm account each core
-- group maps to when it is not simply the same name: account = the Slurm
-- account, ignored = never touch this group. No row = automatic (same name
-- as a Slurm account) or flagged as unmapped.
CREATE TABLE IF NOT EXISTS slurm_group_account (
  group_id BIGINT PRIMARY KEY,
  group_name VARCHAR(255) NOT NULL,
  account VARCHAR(64) NULL,
  ignored BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by VARCHAR(255) NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row: whether the daily allocation sync is on, at which local hour it
-- runs, and the person it acts as when core is asked to call finance
-- with no request in flight (the last one who saved the settings or
-- pressed Sync now).
CREATE TABLE IF NOT EXISTS slurm_allocation_settings (
  id TINYINT PRIMARY KEY,
  auto_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  sync_hour TINYINT NOT NULL DEFAULT 1,
  actor_user_id BIGINT NULL,
  updated_by VARCHAR(255) NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Every allocation sync that ran (manual or daily): outcome summary. The
-- per-account changes are in slurm_admin_audit (category 'allocation').
CREATE TABLE IF NOT EXISTS slurm_allocation_run (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  trigger_type VARCHAR(16) NOT NULL,
  run_date DATE NOT NULL,
  status VARCHAR(16) NOT NULL,
  summary TEXT,
  changed INT NOT NULL DEFAULT 0,
  errors INT NOT NULL DEFAULT 0,
  username VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
