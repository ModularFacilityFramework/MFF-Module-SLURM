// Job submission hand-off for other modules (e.g. ABCFold) via the
// external API (backend/routes/slurmApiRoutes.js). This module never
// creates, writes into, or reads from any directory itself - workDir is
// an already-prepared directory (containing SCRIPT_FILENAME and whatever
// input files the job needs) that the caller hands this module as an
// opaque string, exactly like any other Slurm CLI argument (a node name,
// a job id). Provisioning that directory and writing the script/input
// files into it is entirely someone else's responsibility (core, or
// whichever system core delegates that to) - this module only ever runs
// `sbatch --chdir <workDir> ...` against it, never touching the
// filesystem directly.
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');

const SCRIPT_FILENAME = 'submit.sh';
const STDOUT_FILENAME = 'slurm.out';
const STDERR_FILENAME = 'slurm.err';

async function submitJob({ workDir, jobName }) {
  if (!workDir || typeof workDir !== 'string') {
    throw new Error(`workDir is required - an already-prepared directory containing ${SCRIPT_FILENAME}`);
  }

  // --output/--error are set explicitly to fixed names (rather than left
  // to Slurm's own %j-based default, or to whatever the submitted script
  // does or doesn't set) so whoever owns workDir always knows exactly
  // where to find them afterwards.
  const result = await new Promise(resolve => {
    execFile(
      config.sbatchBin,
      ['--chdir', workDir, `--output=${STDOUT_FILENAME}`, `--error=${STDERR_FILENAME}`, SCRIPT_FILENAME],
      (err, stdout, stderr) => {
        resolve({ success: !err, stdout: stdout || '', stderr: stderr || (err ? err.message : '') });
      }
    );
  });

  if (!result.success) {
    throw new Error(`sbatch failed: ${result.stderr.trim()}`);
  }
  const match = result.stdout.match(/Submitted batch job (\d+)/);
  if (!match) {
    throw new Error(`could not parse job id from sbatch output: ${result.stdout.trim()}`);
  }
  return { jobId: Number(match[1]), jobName: jobName || null };
}

async function getJobStatus(jobId) {
  if (!Number.isInteger(jobId) || jobId <= 0) {
    throw new Error(`invalid jobId: ${jobId}`);
  }
  const data = await new Promise((resolve, reject) => {
    execFile(config.sacctBin, ['-j', String(jobId), '--json'], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`'${config.sacctBin} -j ${jobId} --json' failed: ${stderr || err.message}`));
      try {
        resolve(JSON.parse(stdout));
      } catch (parseErr) {
        reject(new Error(`'${config.sacctBin} -j ${jobId} --json' returned unexpected output: ${parseErr.message}`));
      }
    });
  });
  const job = Array.isArray(data.jobs) ? data.jobs[0] : null;
  if (!job) {
    throw new Error(`unknown job id: ${jobId}`);
  }
  return {
    jobId,
    state: Array.isArray(job.state?.current) ? job.state.current.join('+') : 'UNKNOWN',
    reason: job.state?.reason || null,
    exitCode: job.exit_code?.return_code?.number ?? null,
    submittedAt: job.time?.submission ?? null,
    startedAt: job.time?.start ?? null,
    endedAt: job.time?.end ?? null
  };
}

module.exports = { submitJob, getJobStatus, SCRIPT_FILENAME, STDOUT_FILENAME, STDERR_FILENAME };
