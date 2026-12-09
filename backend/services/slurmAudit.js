// Audit trail for every admin change made through the Users / Accounts /
// Runtime / Config tabs (who, what, the exact commands, before-state,
// result). Separate from slurm_restart_log, which only covers daemon
// restarts. The write must never turn the real action into a 500, so
// failures here are logged and swallowed - same rule as logRestart().
async function logAdmin(pool, { category, action, target, commands, before, success, detail, user }) {
  try {
    const conn = await pool.getConnection();
    try {
      await conn.query(
        `INSERT INTO slurm_admin_audit
         (category, action, target, commands, before_state, success, detail, user_id, username)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          category, action, String(target).slice(0, 255),
          JSON.stringify(commands || []), JSON.stringify(before === undefined ? null : before),
          !!success, String(detail || '').slice(0, 60000), user.id, user.username
        ]
      );
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error(`[slurm] failed to write admin audit log: ${err.message}`);
  }
}

async function listAudit(pool, { limit = 100, category } = {}) {
  const conn = await pool.getConnection();
  try {
    const rows = await conn.query(
      `SELECT id, category, action, target, commands, before_state AS beforeState, success, detail,
              user_id AS userId, username, created_at AS createdAt
       FROM slurm_admin_audit
       ${category ? 'WHERE category = ?' : ''}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      category ? [category, Math.min(Math.max(Number(limit) || 100, 1), 500)] : [Math.min(Math.max(Number(limit) || 100, 1), 500)]
    );
    return rows.map(r => {
      const parse = v => { try { return JSON.parse(v); } catch (e) { return v; } };
      return { ...r, commands: parse(r.commands), beforeState: parse(r.beforeState) };
    });
  } finally {
    conn.release();
  }
}

module.exports = { logAdmin, listAudit };
