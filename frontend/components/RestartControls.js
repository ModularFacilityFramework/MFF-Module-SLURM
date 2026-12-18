import React, { useState } from 'react';
import { usePageState } from './usePageState';
import { dayFirstText } from './dateText';
import styles from '../styles/Slurm.module.css';
import { HelpIcon } from './help';

// Restart buttons - rendering this component at all is already decided by the
// caller (write on the Runtime page). A click restarts; the buttons are red
// because restarting Slurm daemons reaches far.
function ResultList({ results }) {
  const list = Array.isArray(results) ? results : [results];
  return (
    <div>
      {list.map((r, i) => (
        <div key={i} className={`${styles.resultLine} ${r.success ? styles.resultOk : styles.resultFail}`}>
          {r.host || r.target || 'result'}: {r.success ? 'OK' : 'FAILED'} {r.detail ? `- ${dayFirstText(r.detail)}` : ''}
        </div>
      ))}
    </div>
  );
}

function RestartControls({ coreApi, nodes, onDone }) {
  const { apiPost } = coreApi;
  const [savedNode, setSelectedNode] = usePageState('monitor.restartNode', '', v => typeof v === 'string');
  // A saved node that no longer exists falls back to the first one.
  const selectedNode = nodes.some(n => n.name === savedNode) ? savedNode : (nodes[0]?.name || '');
  const [busy, setBusy] = useState(null);
  const [lastResult, setLastResult] = useState(null);
  const [error, setError] = useState('');

  async function run(action, path) {
    setBusy(action);
    setError('');
    setLastResult(null);
    try {
      const res = await apiPost(path);
      setLastResult(res.data);
      onDone && onDone();
    } catch (err) {
      setError(dayFirstText(err.response?.data?.message || err.message));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mff-box">
      <h4>Restart controls <HelpIcon coreApi={coreApi} page="monitor" anchor="monitor-admin" label="Restart controls" /></h4>

      <div className="mff-toolbar">
        <select value={selectedNode} onChange={e => setSelectedNode(e.target.value)}>
          {nodes.map(n => <option key={n.name} value={n.name}>{n.name}</option>)}
        </select>
        <button
          className="mff-btn mff-btn-small mff-btn-danger"
          disabled={!selectedNode || busy !== null}
          onClick={() => run('node', `/slurm/restart/node/${selectedNode}`)}
        >
          {busy === 'node' ? 'Restarting…' : 'Restart node'}
        </button>
      </div>

      <div className="mff-toolbar">
        <button
          className="mff-btn mff-btn-small mff-btn-danger"
          disabled={busy !== null}
          onClick={() => run('all_nodes', '/slurm/restart/nodes')}
        >
          {busy === 'all_nodes' ? 'Restarting…' : 'Restart all nodes'}
        </button>
        <button
          className="mff-btn mff-btn-small mff-btn-danger"
          disabled={busy !== null}
          onClick={() => run('master', '/slurm/restart/master')}
        >
          {busy === 'master' ? 'Restarting…' : 'Restart master'}
        </button>
        <button
          className="mff-btn mff-btn-small mff-btn-danger"
          disabled={busy !== null}
          onClick={() => run('all', '/slurm/restart/all')}
        >
          {busy === 'all' ? 'Restarting…' : 'Restart all nodes + master'}
        </button>
      </div>

      {error && <p className="mff-error">{error}</p>}
      {lastResult && <ResultList results={lastResult.nodes ? [...lastResult.nodes, lastResult.master] : lastResult} />}
    </div>
  );
}

export default RestartControls;
