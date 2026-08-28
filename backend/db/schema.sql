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

-- Which roles can see which of this module's tabs (Page Access tab -
-- backend/routes/pageAccessRoutes.js). No rows for a given page_key means
-- nobody but an admin-tier user can see that tab - deliberately closed by
-- default until an admin explicitly grants roles access.
CREATE TABLE IF NOT EXISTS slurm_page_access (
  page_key VARCHAR(100) NOT NULL,
  role VARCHAR(50) NOT NULL,
  PRIMARY KEY (page_key, role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
