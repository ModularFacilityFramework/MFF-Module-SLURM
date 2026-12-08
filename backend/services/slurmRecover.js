// "Recover" for one compute node: not just `scontrol update State=RESUME`
// (which cannot help when slurmd itself is dead, hung, has a stale config or
// cannot authenticate), but a short, visible sequence of checks and fixes -
//
//   1. ssh        can the controller side reach the node over SSH at all?
//   2. clock      node clock vs this host (munge credentials expire)
//   3. munge      munged running on the node (restart if not), a credential
//                 made on the controller decodes on the node
//   4. config     slurm.conf / gres.conf on the node match the controller's
//                 (same files and same read/write mechanism as the Config
//                 tab); a stale copy is pushed
//   5. slurmd     running and answering? start it, or restart it when it is
//                 hung or when config/munge just changed
//   6. boot       slurmd enabled at boot? (a node that rebooted with slurmd
//                 disabled stays "not responding" forever)
//   7. resume     scontrol update State=RESUME, only when the state needs it
//   8. wait       poll until slurmctld sees the node healthy (or time out)
//   9. why        only when still unhealthy: the real reason - slurmd
//                 journal / log, slurmctld lines about the node, port 6818
//
// Every step is recorded as {id, title, status, detail}; the UI polls the
// run while it is going. Nothing here takes a free-form string: the node name
// must be in the live Slurm node list AND match NODE_RE, remote commands are
// fixed strings (or the admin-configured command templates the restart
// buttons already use). Dependencies are injectable (test/recover.test.js).
const crypto = require('crypto');
const net = require('net');
const config = require('../config/slurmConfig');
const slurmCli = require('./slurmCli');
const configApply = require('./slurmConfigApply');
const gres = require('./slurmGres');
const holds = require('./slurmHolds');
const { sshExec } = require('./sshExec');
const { sshProblem } = require('./sshSetup');

const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_KEPT_RUNS = 30;
const LOG_LIMIT = 8000;

const defaultDeps = {
  sshExec,
  getNodes: () => slurmCli.getNodes(),
  resumeNode: name => slurmCli.resumeNode(name),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => Date.now(),
  tcpCheck(host, port, timeoutMs = 3000) {
    return new Promise(resolve => {
      const socket = net.connect({ host, port });
      const done = (state, detail) => { socket.destroy(); resolve({ state, detail }); };
      socket.setTimeout(timeoutMs, () => done('timeout', `no answer from ${host}:${port} within ${timeoutMs} ms`));
      socket.on('connect', () => done('open', `${host}:${port} accepts connections`));
      socket.on('error', err => done(err.code === 'ECONNREFUSED' ? 'refused' : 'error', `${host}:${port}: ${err.code || err.message}`));
    });
  }
};

const runs = new Map();
const activeByNode = new Map();

// Same notion as slurmConfigApply's health check: a node that is IDLE but
// NOT_RESPONDING is not healthy, even though Slurm calls its state IDLE.
function isUnhealthy(state) {
  return slurmCli.isProblemState(state) || state.includes('NOT_RESPONDING');
}

function clip(text, limit = LOG_LIMIT) {
  const s = String(text || '').trim();
  return s.length > limit ? `...${s.slice(s.length - limit)}` : s;
}

function errorLines(text) {
  return String(text || '').split('\n')
    .map(l => l.trim())
    .filter(l => /(fatal|error|failed|cannot|can't|unable|refus|denied|not found|invalid)/i.test(l))
    .slice(-5);
}

function sshHint(host, detail) {
  const d = String(detail || '');
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(d)) {
    return `SSH refused ${host}: its host key changed since it was first trusted (reinstall or new key). On the backend host, as the backend's OS user, run: ssh-keygen -R ${host} - then Recover again`;
  }
  if (/Permission denied/i.test(d)) return `SSH to ${host} was refused (Permission denied): the key in SLURM_SSH_KEY_PATH is not authorised for ${config.sshUser}@${host}`;
  if (/timed out|Connection timed out|No route|Could not resolve/i.test(d)) return `cannot reach ${host} over SSH (${d.split('\n')[0]})`;
  return `SSH to ${host} failed: ${d.split('\n')[0] || 'no output'}`;
}

function snapshot(run) {
  return {
    runId: run.id,
    node: run.node,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt || null,
    before: run.before,
    after: run.after || null,
    recovered: run.recovered === true,
    failureReason: run.failureReason || '',
    setup: run.setup || null,
    steps: run.steps.map(s => ({ id: s.id, title: s.title, status: s.status, detail: s.detail })),
    logs: run.logs,
    proposal: run.proposal || null
  };
}

function trimRuns() {
  if (runs.size <= MAX_KEPT_RUNS) return;
  for (const [id, run] of runs) {
    if (runs.size <= MAX_KEPT_RUNS) break;
    if (run.status === 'done') runs.delete(id);
  }
}

async function executeRecovery(run, d) {
  const node = run.node;
  const ctx = { sshOk: false, mungeRestarted: false, configPushed: false, slurmdFailed: false, acted: false, causes: [] };
  const setupProblem = sshProblem({ checkFile: true, readable: d.keyReadable });
  const hasSsh = !setupProblem;

  function begin(id, title) {
    const s = { id, title, status: 'running', detail: '' };
    run.steps.push(s);
    return s;
  }
  function end(s, status, detail, cause) {
    s.status = status;
    s.detail = detail || '';
    if (cause) ctx.causes.push(cause);
  }
  async function currentNode() {
    const nodes = await d.getNodes();
    return nodes.find(n => n.name === node) || null;
  }
  const ssh = (host, cmd, opts) => d.sshExec(host, cmd, opts);

  async function collectSlurmdLogs() {
    if (!ctx.sshOk) return '';
    const journal = await ssh(node, 'sudo -n journalctl -u slurmd -n 40 --no-pager -o short-iso 2>&1 || sudo -n journalctl -u slurmd -n 40 --no-pager 2>&1 || journalctl -u slurmd -n 40 --no-pager -o short-iso 2>&1', { timeout: 20000 });
    const file = await ssh(node, `tail -n 30 ${config.slurmdLogPath} 2>&1`, { timeout: 20000 });
    // slurmd's debug build logs hundreds of NET/debug lines; the start error is
    // a handful of lines among them, so keep the signal and the last lines.
    const keep = t => String(t).split('\n')
      .filter(l => l.trim() && !/^Hint: You are currently not seeing|^-- No entries --|^Pass -q to turn off/.test(l) && !/\] (NET|debug\d*): /.test(l))
      .slice(-30).join('\n');
    const text = [
      journal.stdout || journal.detail ? `--- journalctl -u slurmd (${node}) ---\n${keep(journal.stdout || journal.detail)}` : '',
      file.stdout || file.detail ? `--- ${config.slurmdLogPath} (${node}) ---\n${keep(file.stdout || file.detail)}` : ''
    ].filter(Boolean).join('\n');
    run.logs.slurmd = clip(text);
    return run.logs.slurmd;
  }

  // 1 ---------------------------------------------------------------- ssh
  {
    const s = begin('ssh', 'Reach the node over SSH');
    if (!hasSsh) {
      run.setup = { code: setupProblem.code, message: setupProblem.message };
      end(s, 'failed', `${setupProblem.message}\nUntil that is done only the Slurm resume below is possible - munge, config and slurmd on the node cannot be checked or restarted.`, setupProblem.message);
    } else {
      const res = await ssh(node, 'echo mff-ok', { timeout: 20000 });
      if (res.success && /mff-ok/.test(res.stdout)) {
        ctx.sshOk = true;
        end(s, 'ok', `connected as ${config.sshUser}@${node}`);
      } else {
        const hint = sshHint(node, res.detail);
        end(s, 'failed', hint, hint);
      }
    }
  }

  // 2 ------------------------------------------------------------- clock
  if (ctx.sshOk) {
    const s = begin('clock', 'Compare the node clock');
    const res = await ssh(node, 'date +%s', { timeout: 15000 });
    const remote = Number(String(res.stdout).trim());
    if (!res.success || !Number.isFinite(remote)) {
      end(s, 'warn', `could not read the node's clock: ${res.detail}`);
    } else {
      const skew = Math.round(remote - d.now() / 1000);
      if (Math.abs(skew) > 30) end(s, 'warn', `the node clock differs by ${skew}s - munge rejects credentials once the difference grows past a few minutes; fix time sync (chrony/ntp) on the node`, `clock skew of ${skew}s between this host and ${node}`);
      else end(s, 'ok', `clock difference ${skew}s`);
    }
  }

  // 3 ------------------------------------------------------------- munge
  if (ctx.sshOk) {
    const s = begin('munge', 'Check munge on the node');
    const notes = [];
    let status = 'ok';
    let active = (await ssh(node, 'systemctl is-active munge', { timeout: 15000 })).stdout.trim();
    if (active !== 'active') {
      const was = active || 'unknown';
      const fix = await ssh(node, config.restartMungeCmd, { timeout: 30000 });
      ctx.acted = true;
      ctx.mungeRestarted = fix.success;
      await d.sleep(1000);
      active = (await ssh(node, 'systemctl is-active munge', { timeout: 15000 })).stdout.trim();
      if (active === 'active') { status = 'fixed'; notes.push(`munge was "${was}" and has been restarted`); }
      else { status = 'failed'; notes.push(`munge is "${active || 'unknown'}" and restarting it failed: ${fix.detail}`); }
    } else {
      notes.push('munge is running');
    }
    if (status !== 'failed') {
      const self = await ssh(node, 'munge -n | unmunge', { timeout: 20000 });
      if (!/STATUS:\s+Success/.test(self.stdout)) {
        status = 'failed';
        notes.push(`a credential made on the node does not decode there: ${(self.stdout || self.detail).split('\n')[0]}`);
      } else if (config.controllerHost && config.controllerHost !== node) {
        const made = await ssh(config.controllerHost, 'munge -n', { timeout: 20000 });
        if (made.success && made.stdout.trim()) {
          const cross = await ssh(node, 'unmunge', { timeout: 20000, input: made.stdout });
          if (/STATUS:\s+Success/.test(cross.stdout)) notes.push('a credential from the controller decodes on the node');
          else {
            status = 'failed';
            notes.push(`a credential from the controller is NOT accepted on the node (${(cross.stdout || cross.detail).split('\n')[0]}) - /etc/munge/munge.key differs between the two, or the clocks differ`);
          }
        } else {
          if (status === 'ok') status = 'warn';
          notes.push(`could not make a test credential on the controller: ${made.detail}`);
        }
      }
    }
    end(s, status, notes.join('; '), status === 'failed' ? notes[notes.length - 1] : null);
  }

  // 4 ------------------------------------------------------------ config
  if (ctx.sshOk) {
    const s = begin('config', 'Compare slurm.conf / gres.conf with the controller');
    if (!config.controllerHost) {
      end(s, 'skipped', 'SLURM_CONTROLLER_HOST is not set, nothing to compare against');
    } else {
      const notes = [];
      let status = 'ok';
      for (const file of config.confFiles) {
        const ctl = await configApply.readRemote(d, config.controllerHost, file);
        if (!ctl.success) { if (status === 'ok') status = 'warn'; notes.push(`${file}: cannot read it on the controller (${ctl.detail})`); continue; }
        const cur = await configApply.readRemote(d, node, file);
        if (!cur.success) { status = 'failed'; notes.push(`${file}: cannot read it on the node (${cur.detail})`); continue; }
        if (!ctl.exists) {
          notes.push(cur.exists ? `${file}: only exists on the node (node-local file), left as is` : `${file}: not used`);
          continue;
        }
        if (cur.exists && configApply.sha(cur.content) === configApply.sha(ctl.content)) { notes.push(`${file}: identical to the controller's`); continue; }
        const was = cur.exists ? `differs from the controller's (node ${configApply.sha(cur.content).slice(0, 8)}, controller ${configApply.sha(ctl.content).slice(0, 8)})` : 'is missing on the node';
        const wrote = await configApply.writeRemote(d, node, file, ctl.content);
        ctx.acted = true;
        if (wrote.success) {
          ctx.configPushed = true;
          if (status === 'ok') status = 'fixed';
          run.configBackups[file] = cur.content;
          notes.push(`${file}: ${was} - pushed the controller's copy and verified it`);
        } else {
          status = 'failed';
          notes.push(`${file}: ${was} - pushing the controller's copy failed: ${wrote.detail}`);
        }
      }
      end(s, status, notes.join('\n'), status === 'failed' ? notes.filter(n => /failed|cannot/.test(n))[0] : null);
    }
  }

  // 4b -------------------------------------------------------------- gres
  // A gres.conf that names a GPU device the node does not have makes slurmd
  // die at start ("can't stat gres.conf file /dev/nvidia7"). Compare it with
  // the devices that exist and the names nvidia-smi gives; when the fix is
  // unambiguous write the corrected file (the old one is kept in the audit
  // row), otherwise show the proposed file and why it was not applied.
  if (ctx.sshOk) {
    const live = await currentNode();
    if (live && /gpu/.test(live.gres || '')) {
      const s = begin('gres', 'Check the GPU devices against gres.conf');
      const cur = await configApply.readRemote(d, node, 'gres.conf');
      if (!cur.success) {
        end(s, 'warn', `cannot read gres.conf on the node: ${cur.detail}`);
      } else {
        const devs = await ssh(node, 'ls -1 /dev/nvidia[0-9]* 2>/dev/null', { timeout: 15000 });
        const present = String(devs.stdout).split('\n').map(l => l.trim().match(/^\/dev\/nvidia(\d+)$/)).filter(Boolean).map(m => Number(m[1])).sort((a, b) => a - b);
        const smi = await ssh(node, 'nvidia-smi --query-gpu=index,name --format=csv,noheader 2>&1', { timeout: 30000 });
        const names = new Map();
        String(smi.stdout).split('\n').forEach(l => { const m = l.trim().match(/^(\d+)\s*,\s*(.+)$/); if (m) names.set(Number(m[1]), m[2].trim()); });
        if (!present.length) {
          const why = (smi.stdout || smi.detail || '').split('\n')[0];
          end(s, 'failed', `the node has no /dev/nvidiaN device although slurm.conf declares ${live.gres}: the NVIDIA driver is not loaded (nvidia-smi: ${why || 'no answer'}). Fix the driver on the node (reboot into a kernel it was built for, or reinstall it); gres.conf is not the problem.`, `no NVIDIA GPU device on ${node}: ${why || 'driver not loaded'}`);
        } else {
          const a = gres.analyse({ text: cur.content, node, present, names, slurmGres: live.gres });
          if (a.status === 'ok') {
            end(s, 'ok', `${a.summary}${a.consistent ? `. ${a.consistent}` : ''}${names.size ? `; nvidia-smi sees ${[...names.values()].join(', ')}` : ''}`);
          } else {
            const proposal = {
              file: 'gres.conf', node, how: a.proposal ? a.proposal.how : null, content: a.proposal ? a.proposal.content : '',
              reasons: a.proposal ? a.proposal.reasons : [], notes: a.notes, alternative: gres.AUTODETECT_ALTERNATIVE, applied: false
            };
            run.proposal = proposal;
            let countText = '';
            if (a.countChange) {
              // A card was removed or came back: slurm.conf's Gres= for the node
              // and gres.conf must change TOGETHER (on their own either one makes
              // Slurm drain the node for a GPU count mismatch), so propose both.
              const newGres = gres.gresFromDevices(present, names, live.gres);
              const conf = await configApply.readRemote(d, config.controllerHost || node, 'slurm.conf');
              const edit = conf.success && conf.exists && names.size ? gres.replaceNodeGres(conf.content, node, newGres) : null;
              proposal.slurmConf = edit
                ? { oldLine: edit.oldLine, newLine: edit.newLine, oldGres: edit.oldGres, newGres }
                : { oldLine: '', newLine: '', oldGres: live.gres, newGres, note: 'slurm.conf has no single NodeName line for this node, edit its Gres= by hand' };
              countText = `\nThe number of GPUs changed: slurm.conf declares ${a.expectedTotal}, the node has ${present.length} (a card was removed or came back). slurm.conf's Gres= and gres.conf must change together, else Slurm drains the node for a GPU count mismatch. Nothing was written. In the Config tab, slurm.conf: ${edit ? `change the line\n  ${edit.oldLine}\nto\n  ${edit.newLine}` : `set Gres=${newGres} on the NodeName line of ${node}`}\nand apply it; then Recover again writes gres.conf and restarts slurmd.`;
            }
            const headerBase = `${a.summary}.\nnvidia-smi sees ${names.size ? [...names.entries()].map(([i, n]) => `${i}: ${n}`).join(', ') : 'nothing'}; devices present: ${present.map(n => `/dev/nvidia${n}`).join(', ')}.`;
            const header = `${headerBase}${countText}`;
            if (!a.proposal || !a.autoApply) {
              end(s, 'failed', `${header}\nNot changed automatically${a.notes.length ? ` - ${a.notes.join('; ')}` : ''}.${a.proposal ? `\nProposed gres.conf (${a.proposal.reasons.join('; ')}):\n${a.proposal.content}` : ''}\n${gres.AUTODETECT_ALTERNATIVE}`, `gres.conf does not match the GPUs of ${node}: ${a.summary}`);
            } else {
              const wrote = await configApply.writeRemote(d, node, 'gres.conf', a.proposal.content);
              ctx.acted = true;
              if (!wrote.success) {
                end(s, 'failed', `${header}\nWriting the corrected gres.conf failed: ${wrote.detail}\nProposed gres.conf:\n${a.proposal.content}`, `could not write the corrected gres.conf on ${node}: ${wrote.detail}`);
              } else {
                ctx.configPushed = true;
                run.configBackups['gres.conf'] = cur.content;
                proposal.applied = true;
                let status = 'fixed';
                let tail = '';
                if (config.slurmdCheckCmd) {
                  const check = await ssh(node, config.slurmdCheckCmd, { timeout: 90000 });
                  const out = `${check.stdout}\n${check.detail || ''}`;
                  if (/sudo: (a password is required|a terminal is required|no tty)/i.test(out)) {
                    tail = `\nCould not verify with "${config.slurmdCheckCmd}": sudo is not allowed for it (add it to the sudoers of ${config.sshUser} on the node).`;
                    status = 'warn';
                  } else if (/\b(fatal|error):/i.test(out)) {
                    const bad = errorLines(out).slice(-3).join('\n');
                    tail = `\nslurmd still reports a problem with the new file:\n${bad}`;
                    status = 'failed';
                  } else {
                    tail = `\nChecked with "${config.slurmdCheckCmd}": slurmd accepts it.`;
                  }
                }
                end(s, status, `${header}\nWrote the corrected gres.conf on ${node} (${a.proposal.reasons.join('; ')}); the previous file is kept in the audit row.${tail}`, status === 'failed' ? `the corrected gres.conf on ${node} is still refused by slurmd` : null);
              }
            }
          }
        }
      }
    }
  }

  // 5 ------------------------------------------------------------ slurmd
  if (ctx.sshOk) {
    const s = begin('slurmd', 'Check slurmd on the node');
    const live = await currentNode();
    const responding = !!live && !live.state.includes('NOT_RESPONDING');
    let active = (await ssh(node, 'systemctl is-active slurmd', { timeout: 15000 })).stdout.trim() || 'unknown';
    let reason = null;
    if (active !== 'active') reason = `slurmd is "${active}"`;
    else if (!responding) reason = 'slurmd runs but slurmctld says the node is not responding (hung or unreachable)';
    else if (ctx.configPushed) reason = 'config was just updated';
    else if (ctx.mungeRestarted) reason = 'munge was just restarted';
    if (!reason) {
      end(s, 'ok', 'slurmd is running and slurmctld sees it');
    } else {
      const res = await ssh(node, config.restartNodeCmd, { timeout: 90000 });
      ctx.acted = true;
      await d.sleep(2000);
      active = (await ssh(node, 'systemctl is-active slurmd', { timeout: 15000 })).stdout.trim() || 'unknown';
      if (res.success && active === 'active') {
        end(s, 'fixed', `${reason}; ran "${config.restartNodeCmd}" - slurmd is now active`);
      } else {
        ctx.slurmdFailed = true;
        const logs = await collectSlurmdLogs();
        let startError = '';
        if (config.slurmdCheckCmd) {
          const check = await ssh(node, config.slurmdCheckCmd, { timeout: 90000 });
          const out = `${check.stdout}\n${check.detail || ''}`;
          if (!/sudo: (a password is required|a terminal is required|no tty)/i.test(out)) {
            startError = errorLines(out).filter(l => /fatal|error/i.test(l)).slice(-3).join('\n');
            if (startError) run.logs.slurmd = clip(`${run.logs.slurmd || ''}\n--- ${config.slurmdCheckCmd} (${node}) ---\n${startError}`);
          }
        }
        const lines = errorLines(`${res.detail}\n${logs}\n${startError}`);
        const why = lines.length ? lines[lines.length - 1] : (res.detail || `slurmd is "${active}"`);
        end(s, 'failed', `${reason}; "${config.restartNodeCmd}" ${res.success ? 'ran' : 'failed'} and slurmd is "${active}"${lines.length ? `:\n${lines.join('\n')}` : ''}`, `slurmd does not start on ${node}: ${why}`);
      }
    }
  }

  // 6 -------------------------------------------------------------- boot
  if (ctx.sshOk) {
    const s = begin('boot', 'Check slurmd starts at boot');
    const en = (await ssh(node, 'systemctl is-enabled slurmd', { timeout: 15000 })).stdout.trim();
    if (en === 'disabled') {
      const res = await ssh(node, config.enableNodeCmd, { timeout: 30000 });
      ctx.acted = true;
      if (res.success) end(s, 'fixed', `slurmd was disabled - it would not have come back after the next reboot; ran "${config.enableNodeCmd}"`);
      else end(s, 'warn', `slurmd is disabled (will not start after a reboot) and enabling it failed: ${res.detail}. Run "sudo systemctl enable slurmd" on ${node}`);
    } else {
      end(s, 'ok', en ? `slurmd is ${en}` : 'could not read the unit state');
    }
  }

  // 7 ------------------------------------------------------------- resume
  {
    const s = begin('resume', 'Resume the node in Slurm');
    const live = await currentNode();
    if (ctx.slurmdFailed) {
      end(s, 'skipped', 'not resuming while slurmd is not running');
    } else if (!live) {
      end(s, 'failed', 'the node is no longer in the Slurm node list', 'the node is no longer in the Slurm node list');
    } else if (!slurmCli.isProblemState(live.state)) {
      end(s, 'skipped', `state is ${live.state}, there is nothing to resume`);
    } else if (holds.holders(live.stateReason).length) {
      // a drain MFF made for core or a module is theirs to lift
      ctx.held = true;
      const by = holds.holders(live.stateReason).join(', ');
      end(s, 'warn', `held out of service by ${by}: not resumed. "Resume anyway" on the Runtime tab overrides this.`, `the node is held out of service by ${by}`);
    } else {
      const res = await d.resumeNode(node);
      ctx.acted = true;
      if (res.success) end(s, 'ok', `scontrol update State=RESUME: ${res.detail}`);
      else end(s, 'failed', `scontrol update State=RESUME failed: ${res.detail}`, `Slurm refused the resume: ${res.detail}`);
    }
  }

  // 8 --------------------------------------------------------------- wait
  let finalNode = await currentNode();
  {
    const s = begin('wait', 'Wait for Slurm to see the node healthy');
    const deadline = d.now() + config.recoverTimeoutMs;
    // Nothing was changed and nothing could be: a single look, not a wait.
    const patient = ctx.acted && !ctx.slurmdFailed && !ctx.held;
    for (;;) {
      finalNode = await currentNode();
      if (!finalNode || !isUnhealthy(finalNode.state) || !patient || d.now() >= deadline) break;
      s.detail = `still ${finalNode.state}...`;
      await d.sleep(config.recoverPollMs);
    }
    if (finalNode && !isUnhealthy(finalNode.state)) end(s, 'ok', `slurmctld reports ${finalNode.state}`);
    else if (!finalNode) end(s, 'failed', 'the node vanished from the Slurm node list');
    else end(s, 'failed', patient ? `still ${finalNode.state} after ${Math.round(config.recoverTimeoutMs / 1000)}s` : `${finalNode.state} - no fix was possible`);
  }
  run.after = finalNode ? { state: finalNode.state, reason: finalNode.stateReason } : null;
  run.recovered = !!finalNode && !isUnhealthy(finalNode.state);

  // 9 ----------------------------------------------------------------- why
  if (!run.recovered) {
    const s = begin('why', 'Find the real reason');
    const notes = [];
    if (finalNode && finalNode.stateReason) notes.push(`Slurm's reason: ${finalNode.stateReason}`);
    const port = await d.tcpCheck(node, config.slurmdPort);
    notes.push(port.state === 'open'
      ? `port ${config.slurmdPort} on the node accepts connections`
      : port.state === 'refused'
        ? `port ${config.slurmdPort} on the node REFUSES connections - nothing is listening, slurmd is not running there`
        : port.state === 'timeout'
          ? `port ${config.slurmdPort} on the node does not answer (timeout) - a firewall or routing problem between this host and the node`
          : `port ${config.slurmdPort}: ${port.detail}`);
    if (port.state === 'refused' && !ctx.causes.length) ctx.causes.push(`nothing listens on ${node}:${config.slurmdPort}: slurmd is not running there`);
    if (port.state === 'timeout' && !ctx.causes.length) ctx.causes.push(`${node}:${config.slurmdPort} does not answer: firewall or network problem`);
    if (ctx.sshOk && !run.logs.slurmd) await collectSlurmdLogs();
    if (run.logs.slurmd) {
      const lines = errorLines(run.logs.slurmd);
      if (lines.length) { notes.push(`slurmd log: ${lines[lines.length - 1]}`); if (!ctx.causes.length) ctx.causes.push(`slurmd log: ${lines[lines.length - 1]}`); }
    }
    if (hasSsh && config.controllerHost) {
      const ctl = await ssh(config.controllerHost, `tail -n 20000 ${config.ctldLogPath} | grep -F -i -- ${node} | tail -n 15`, { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
      const text = (ctl.stdout || '').trim();
      if (text) {
        run.logs.controller = clip(`--- ${config.ctldLogPath} (lines mentioning ${node}) ---\n${text}`);
        const lines = errorLines(text);
        if (lines.length) notes.push(`slurmctld log: ${lines[lines.length - 1]}`);
      } else if (!ctl.success) {
        notes.push(`could not read the slurmctld log: ${ctl.detail}`);
      }
    }
    end(s, 'info', notes.join('\n'));
    run.failureReason = ctx.causes[0] || (finalNode && finalNode.stateReason) || `the node is still ${finalNode ? finalNode.state : 'missing'} - see the logs below`;
  }
}

function startRecovery(nodeName, { user, onFinish } = {}, deps = {}) {
  const d = { ...defaultDeps, ...deps };
  const existingId = activeByNode.get(nodeName);
  if (existingId && runs.get(existingId) && runs.get(existingId).status === 'running') {
    return Promise.resolve({ run: runs.get(existingId), alreadyRunning: true });
  }
  return (async () => {
    if (!NODE_RE.test(String(nodeName))) throw new Error(`'${nodeName}' is not a valid node name`);
    const nodes = await d.getNodes();
    const before = nodes.find(n => n.name === nodeName);
    if (!before) throw new Error(`unknown node '${nodeName}' - not in the current Slurm node list`);
    const run = {
      id: crypto.randomBytes(8).toString('hex'),
      node: before.name,
      status: 'running',
      startedAt: new Date(d.now()).toISOString(),
      before: { state: before.state, reason: before.stateReason },
      steps: [],
      logs: {},
      configBackups: {},
      user: user ? { id: user.id, username: user.username } : null
    };
    runs.set(run.id, run);
    activeByNode.set(run.node, run.id);
    trimRuns();
    const finished = (async () => {
      try {
        await executeRecovery(run, d);
      } catch (err) {
        const running = run.steps.find(s => s.status === 'running');
        if (running) { running.status = 'failed'; running.detail = `unexpected error: ${err.message}`; }
        else run.steps.push({ id: 'error', title: 'Unexpected error', status: 'failed', detail: err.message });
        run.recovered = false;
        run.failureReason = run.failureReason || `unexpected error: ${err.message}`;
      } finally {
        run.status = 'done';
        run.finishedAt = new Date(d.now()).toISOString();
        if (activeByNode.get(run.node) === run.id) activeByNode.delete(run.node);
        if (onFinish) { try { await onFinish(run); } catch (e) { console.error(`[slurm] recover audit failed: ${e.message}`); } }
      }
    })();
    return { run, alreadyRunning: false, finished };
  })();
}

function getRun(nodeName, runId) {
  const run = runs.get(runId);
  return run && run.node === nodeName ? run : null;
}

module.exports = { startRecovery, getRun, snapshot, isUnhealthy, NODE_RE, _reset: () => { runs.clear(); activeByNode.clear(); } };
