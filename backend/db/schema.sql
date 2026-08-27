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
  jobs_running INT,
  jobs_pending INT,
  captured_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_partition_captured (partition_name, captured_at),
  KEY idx_captured (captured_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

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
