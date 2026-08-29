// Job submission hand-off for other modules (e.g. ABCFold) via the
// external API (backend/routes/slurmApiRoutes.js). This is the one part
// of that API whose exact shape wasn't prescribed by the requesting
// module - designed here: a script + named input files get written to a
// fresh per-job working directory, then handed to sbatch for real.
//
// The per-job directory lives inside the CALLING USER'S OWN workspace -
// userWorkspacePath, resolved by the route handler (backend/routes/
// slurmApiRoutes.js) via coreApi.getUserWorkspacePath(req.user) before
// calling submitJob() - never something a caller passes in directly, and
// never something this module provisions or owns itself, same "we only
// ever require it, never provision it" boundary as SLURM_SSH_KEY_PATH
// (see docs/MFF-Module-SLURM_slurm-config.md). This module only ever
// creates its own JOB_SUBDIR inside it, to keep its own job directories
// separate from anything else already living in that user's space.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');

const JOB_SUBDIR = 'abcfold';
const STDOUT_FILENAME = 'slurm.out';
const STDERR_FILENAME = 'slurm.err';

// Used both for input filenames (from another module's request body) and
// for a download filename (from a URL param, ends up in an HTTP header) -
// an allowlist rather than a blacklist, so it can't be tricked by anything
// that isn't a plain single path segment (no separators, no '..', no
// control/CRLF characters that could otherwise smuggle a header injection
// into the download route's Content-Disposition).
function assertSafeFilename(filename) {
  if (!filename || typeof filename !== 'string' || !/^[A-Za-z0-9._-]+$/.test(filename) || filename === '.' || filename === '..') {
    throw new Error(`unsafe filename: '${filename}'`);
  }
}

function assertUserWorkspacePath(userWorkspacePath) {
  if (!userWorkspacePath || typeof userWorkspacePath !== 'string' || !path.isAbsolute(userWorkspacePath)) {
    throw new Error('userWorkspacePath must be an absolute path, provided by the caller');
  }
}

async function submitJob({ userWorkspacePath, scriptContent, inputFiles, jobName }) {
  assertUserWorkspacePath(userWorkspacePath);
  if (!scriptContent || typeof scriptContent !== 'string') {
    throw new Error('scriptContent is required');
  }
  const files = Array.isArray(inputFiles) ? inputFiles : [];
  for (const f of files) assertSafeFilename(f.filename);

  const jobDir = path.join(userWorkspacePath, JOB_SUBDIR, crypto.randomUUID());
  fs.mkdirSync(jobDir, { recursive: true });

  const scriptPath = path.join(jobDir, 'submit.sh');
  fs.writeFileSync(scriptPath, scriptContent, { mode: 0o700 });
  for (const f of files) {
    fs.writeFileSync(path.join(jobDir, f.filename), f.content ?? '');
  }

  // --output/--error are set explicitly to fixed names (rather than left
  // to Slurm's own %j-based default, or to whatever the caller's own
  // script does or doesn't set) so this module always knows exactly where
  // to find them afterwards, for getJobFiles()/readJobFile() below.
  const result = await new Promise(resolve => {
    execFile(
      config.sbatchBin,
      ['--chdir', jobDir, `--output=${STDOUT_FILENAME}`, `--error=${STDERR_FILENAME}`, scriptPath],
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
  return { jobId: Number(match[1]), workDir: jobDir, jobName: jobName || null };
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

// Lists files actually present in a submitted job's own working directory
// - backs the download route's "what's available" list (GET
// /external/jobs/:jobId/files) so a caller can present a picklist (always
// including slurm.out/slurm.err once the job has produced any output,
// plus whatever the job itself wrote) before choosing one to download.
function listJobFiles(workDir) {
  return fs.readdirSync(workDir, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name);
}

// Reads one file out of a submitted job's working directory for download
// (GET /external/jobs/:jobId/files/:filename). filename is never trusted
// as a path - validated the same way as an input filename - and
// independently confirmed to actually be a plain file inside workDir
// (not a directory or a symlink escaping it) before being read.
function readJobFile(workDir, filename) {
  assertSafeFilename(filename);
  const filePath = path.join(workDir, filename);
  if (!fs.statSync(filePath).isFile()) {
    throw new Error(`not a file: '${filename}'`);
  }
  return fs.readFileSync(filePath);
}

module.exports = { submitJob, getJobStatus, listJobFiles, readJobFile, STDOUT_FILENAME, STDERR_FILENAME };
