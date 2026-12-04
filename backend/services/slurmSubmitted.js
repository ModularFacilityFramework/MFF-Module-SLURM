// The record of who submitted which job through POST /external/jobs
// (slurm_submitted_job). It is written after sbatch has already queued the
// job, so a database problem must not turn into "submission failed": the
// caller would try again and the job would run twice. A record that cannot be
// written is held in memory - so its submitter can still ask for the status
// and cancel it, and nobody else can claim it - and written again until the
// database takes it. Memory does not survive a backend restart, so every
// failure is logged with all the values of the row.

// waitMs: how long the answer waits for the database (a caller that times out
// would also submit again). retryMs: pause between further attempts.
const timing = { waitMs: 5000, retryMs: 30000 };
const unrecorded = new Map(); // jobId -> { pool, row, writing, timer }

async function insert(pool, row) {
  const conn = await pool.getConnection();
  try {
    await conn.query(
      `INSERT INTO slurm_submitted_job
       (job_id, submitted_by_user_id, submitted_by_username, job_name, work_dir, run_as, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [row.jobId, row.userId, row.username, row.jobName, row.workDir, row.runAs, row.kind || null]
    );
  } finally {
    conn.release();
  }
}

// Never rejects: true once written. Only one write of a job runs at a time.
function write(held) {
  if (held.writing) return held.writing;
  const { row } = held;
  held.writing = insert(held.pool, row).then(() => {
    clearTimeout(held.timer);
    if (unrecorded.get(row.jobId) === held) unrecorded.delete(row.jobId);
    return true;
  }, err => {
    console.error(`[slurm] WARNING: job ${row.jobId} IS QUEUED but could not be recorded (${err.message}). It will be tried again. Row: ${JSON.stringify(row)}`);
    held.writing = null;
    clearTimeout(held.timer);
    held.timer = setTimeout(() => write(held), timing.retryMs);
    if (held.timer.unref) held.timer.unref();
    return false;
  });
  return held.writing;
}

// Resolves true when the row is in the database, false when it is not yet.
async function record(pool, row) {
  const held = { pool, row, writing: null, timer: null };
  unrecorded.set(row.jobId, held);
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), timing.waitMs); });
  const written = await Promise.race([write(held), late]);
  clearTimeout(timer);
  if (written === null) {
    console.error(`[slurm] WARNING: job ${row.jobId} IS QUEUED; the database has not stored its record after ${timing.waitMs} ms. Row: ${JSON.stringify(row)}`);
  }
  return written === true;
}

// The row of a job still waiting to be recorded, else undefined. Asking also
// tries the write again.
function unrecordedRow(jobId) {
  const held = unrecorded.get(Number(jobId));
  if (!held) return undefined;
  write(held);
  return held.row;
}

// Its submitter's user id, else undefined.
function unrecordedOwner(jobId) {
  const row = unrecordedRow(jobId);
  return row && row.userId;
}

// For the tests: drop what is held and stop its timers.
function forget() {
  for (const held of unrecorded.values()) clearTimeout(held.timer);
  unrecorded.clear();
}

module.exports = { record, unrecordedRow, unrecordedOwner, forget, timing };
