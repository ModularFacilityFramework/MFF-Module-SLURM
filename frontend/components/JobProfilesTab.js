// Management of the two lookup tables that back the external
// API's GET /external/resource-profile and GET /external/gpu-partitions
// (backend/routes/slurmApiRoutes.js) - the facility-policy pieces Slurm
// itself has no opinion on (GPU memory size per model, and which
// partition/gres/cpus/mem/time to hand a caller requesting N GPUs). Same
// table/chip/button styling as the rest of the module (Slurm.module.css).
import React, { useEffect, useState } from 'react';
import { usePageState } from './usePageState';
import { useTable, Th } from './sortableTable';
import { slurmMinutes, memoryMb, numberOrEmpty } from './tableValues';
import styles from '../styles/Slurm.module.css';
import { dayFirstText } from './dateText';
import { HelpIcon } from './help';
import FormModal from './admin/FormModal';

const EMPTY_GPU_MODEL = { model: '', memoryGb: '' };
const EMPTY_PROFILE = { gpuCount: '', partition: '', gres: '', cpusPerTask: '', mem: '', time: '' };

function JobProfilesTab({ coreApi, canWrite }) {
  const { apiGet, apiPost, apiDelete } = coreApi;
  const [gpuModels, setGpuModels] = useState([]);
  const [profiles, setProfiles] = useState([]);
  const isObject = v => v && typeof v === 'object' && !Array.isArray(v);
  // Unsaved "add" rows are kept as drafts (the setters below reset them to empty on success).
  const [newGpuModel, setNewGpuModel] = usePageState('jobprofiles.newGpuModel', EMPTY_GPU_MODEL, isObject);
  const [newProfile, setNewProfile] = usePageState('jobprofiles.newProfile', EMPTY_PROFILE, isObject);
  // Which "add" dialog is open ('model', 'profile' or none); kept so a reload brings it back with its draft.
  const [form, setForm] = usePageState('jobprofiles.form', null, v => v === null || v === 'model' || v === 'profile');
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const modelTable = useTable(coreApi, gpuModels, {
    model: g => g.model,
    memory: { value: g => numberOrEmpty(g.memoryGb), type: 'number' }
  }, 'jobprofiles.gpuModels');
  const profileTable = useTable(coreApi, profiles, {
    gpuCount: { value: p => numberOrEmpty(p.gpuCount), type: 'number' },
    partition: p => p.partition,
    gres: p => p.gres,
    cpus: { value: p => numberOrEmpty(p.cpusPerTask), type: 'number' },
    mem: { value: p => memoryMb(p.mem), type: 'number' },
    time: { value: p => slurmMinutes(p.time), type: 'number' }
  }, 'jobprofiles.profiles');

  function refresh() {
    setLoading(true);
    Promise.all([apiGet('/slurm/gpu-models'), apiGet('/slurm/resource-profiles')])
      .then(([gpuModelsRes, profilesRes]) => {
        setGpuModels(gpuModelsRes.data);
        setProfiles(profilesRes.data);
        setError('');
      })
      .catch(err => setError(dayFirstText(err.response?.data?.message || err.message)))
      .finally(() => setLoading(false));
  }

  useEffect(() => { refresh(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const message = err => dayFirstText(err.response?.data?.message || err.message);
  const closeForm = () => { setForm(null); setFormError(''); };
  const openForm = which => { setFormError(''); setForm(which); };
  // The dialog closes on success; on a refusal it stays open with the server's message.
  function save(url, body, clearDraft) {
    setSaving(true);
    setFormError('');
    apiPost(url, body)
      .then(() => { clearDraft(); setForm(null); refresh(); })
      .catch(err => setFormError(message(err)))
      .finally(() => setSaving(false));
  }

  const modelReady = newGpuModel.model && newGpuModel.memoryGb !== '';
  function addGpuModel() {
    if (!modelReady) return;
    save('/slurm/gpu-models', { model: newGpuModel.model, memoryGb: Number(newGpuModel.memoryGb) }, () => setNewGpuModel(EMPTY_GPU_MODEL));
  }

  function deleteGpuModel(model) {
    apiDelete(`/slurm/gpu-models/${encodeURIComponent(model)}`)
      .then(refresh)
      .catch(err => setError(dayFirstText(err.response?.data?.message || err.message)));
  }

  const { gpuCount, partition, gres, cpusPerTask, mem, time } = newProfile;
  const profileReady = gpuCount !== '' && partition && gres && cpusPerTask !== '' && mem && time;
  function addProfile() {
    if (!profileReady) return;
    save('/slurm/resource-profiles', {
      gpuCount: Number(gpuCount), partition, gres, cpusPerTask: Number(cpusPerTask), mem, time
    }, () => setNewProfile(EMPTY_PROFILE));
  }

  function deleteProfile(gpuCount) {
    apiDelete(`/slurm/resource-profiles/${gpuCount}`)
      .then(refresh)
      .catch(err => setError(dayFirstText(err.response?.data?.message || err.message)));
  }

  if (loading) return <p className="mff-loading">Loading...</p>;

  return (
    <div>
      {error && <p className="mff-error">{error}</p>}

      {canWrite && form === 'model' && (
        <FormModal coreApi={coreApi} title="Add GPU model" submitLabel="Add" busyLabel="Adding..." busy={saving} error={formError}
          submitDisabled={!modelReady} onSubmit={addGpuModel} onCancel={closeForm}>
          <div className="mff-form-grid">
            <label htmlFor="gm-model">Model name</label>
            <input id="gm-model" className="mff-input mff-input-block" placeholder="e.g. quadro_rtx_5000" value={newGpuModel.model}
              onChange={e => setNewGpuModel({ ...newGpuModel, model: e.target.value })} />
            <label htmlFor="gm-mem">Memory (GB)</label>
            <input id="gm-mem" className="mff-input mff-input-block" type="number" value={newGpuModel.memoryGb}
              onChange={e => setNewGpuModel({ ...newGpuModel, memoryGb: e.target.value })} />
          </div>
        </FormModal>
      )}
      {canWrite && form === 'profile' && (
        <FormModal coreApi={coreApi} title="Add resource profile" submitLabel="Add" busyLabel="Adding..." busy={saving} error={formError}
          submitDisabled={!profileReady} onSubmit={addProfile} onCancel={closeForm}>
          <div className="mff-form-grid">
            <label htmlFor="rp-count">GPU count</label>
            <input id="rp-count" className="mff-input mff-input-block" type="number" value={newProfile.gpuCount}
              onChange={e => setNewProfile({ ...newProfile, gpuCount: e.target.value })} />
            <label htmlFor="rp-part">Partition</label>
            <input id="rp-part" className="mff-input mff-input-block" value={newProfile.partition}
              onChange={e => setNewProfile({ ...newProfile, partition: e.target.value })} />
            <label htmlFor="rp-gres">Gres</label>
            <input id="rp-gres" className="mff-input mff-input-block" value={newProfile.gres}
              onChange={e => setNewProfile({ ...newProfile, gres: e.target.value })} />
            <label htmlFor="rp-cpus">CPUs per task</label>
            <input id="rp-cpus" className="mff-input mff-input-block" type="number" value={newProfile.cpusPerTask}
              onChange={e => setNewProfile({ ...newProfile, cpusPerTask: e.target.value })} />
            <label htmlFor="rp-mem">Mem</label>
            <input id="rp-mem" className="mff-input mff-input-block" value={newProfile.mem}
              onChange={e => setNewProfile({ ...newProfile, mem: e.target.value })} />
            <label htmlFor="rp-time">Time</label>
            <input id="rp-time" className="mff-input mff-input-block" value={newProfile.time}
              onChange={e => setNewProfile({ ...newProfile, time: e.target.value })} />
          </div>
        </FormModal>
      )}

      <div className={styles.section}>
        <div className={styles.tabHeader}><h4>GPU models <HelpIcon coreApi={coreApi} page="job-profiles" anchor="job-profiles-models" label="GPU models" /></h4>
          {canWrite && <button className="mff-btn mff-btn-small mff-btn-primary" onClick={() => openForm('model')}>Add GPU model...</button>}
        </div>
        <p className="mff-meta">
          Slurm reports GPU model and count only - memory size is a fact this module can't discover on its own,
          so it's entered here. Model name must match exactly what appears in Slurm's gres strings (e.g. quadro_rtx_5000).
        </p>
        <div className="mff-table-wrap">
          <table className="mff-table">
            <thead>
              <tr>
                <Th coreApi={coreApi} table={modelTable} column="model" tip={{ tab: 'job-profiles', tipKey: 'model', anchor: 'job-profiles-models' }}>Model</Th>
                <Th coreApi={coreApi} table={modelTable} column="memory" tip={{ tab: 'job-profiles', tipKey: 'memory_gb', anchor: 'job-profiles-models' }}>Memory (GB)</Th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {modelTable.rows.map(g => (
                <tr key={g.model}>
                  <td>{g.model}</td>
                  <td>{g.memoryGb}</td>
                  <td>
                    {canWrite && <button className="mff-btn mff-btn-small mff-btn-danger" onClick={() => deleteGpuModel(g.model)}>Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.tabHeader}><h4>Resource profiles <HelpIcon coreApi={coreApi} page="job-profiles" anchor="job-profiles-profiles" label="Resource profiles" /></h4>
          {canWrite && <button className="mff-btn mff-btn-small mff-btn-primary" onClick={() => openForm('profile')}>Add profile...</button>}
        </div>
        <p className="mff-meta">
          For a job requesting N GPUs, which partition/gres/cpus/mem/time this facility hands back to a requesting
          module (e.g. ABCFold's coreApi.slurm.getResourceProfile()). Genuinely a policy choice - not derivable from live Slurm state.
        </p>
        <div className="mff-table-wrap">
          <table className="mff-table">
            <thead>
              <tr>
                <Th coreApi={coreApi} table={profileTable} column="gpuCount" tip={{ tab: 'job-profiles', tipKey: 'gpu_count', anchor: 'job-profiles-profiles' }}>GPU count</Th>
                <Th coreApi={coreApi} table={profileTable} column="partition" tip={{ tab: 'job-profiles', tipKey: 'partition', anchor: 'job-profiles-profiles' }}>Partition</Th>
                <Th coreApi={coreApi} table={profileTable} column="gres" tip={{ tab: 'job-profiles', tipKey: 'gres', anchor: 'job-profiles-profiles' }}>Gres</Th>
                <Th coreApi={coreApi} table={profileTable} column="cpus" tip={{ tab: 'job-profiles', tipKey: 'cpus_per_task', anchor: 'job-profiles-profiles' }}>CPUs/task</Th>
                <Th coreApi={coreApi} table={profileTable} column="mem" tip={{ tab: 'job-profiles', tipKey: 'mem', anchor: 'job-profiles-profiles' }}>Mem</Th>
                <Th coreApi={coreApi} table={profileTable} column="time" tip={{ tab: 'job-profiles', tipKey: 'time', anchor: 'job-profiles-profiles' }}>Time</Th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {profileTable.rows.map(p => (
                <tr key={p.gpuCount}>
                  <td>{p.gpuCount}</td>
                  <td>{p.partition}</td>
                  <td>{p.gres}</td>
                  <td>{p.cpusPerTask}</td>
                  <td>{p.mem}</td>
                  <td>{p.time}</td>
                  <td>
                    {canWrite && <button className="mff-btn mff-btn-small mff-btn-danger" onClick={() => deleteProfile(p.gpuCount)}>Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default JobProfilesTab;
