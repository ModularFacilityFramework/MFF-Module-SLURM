// The small edit forms (limits, add user, ...) in core's dialog. `busy`
// disables the buttons while a request runs; `error` shows the server's
// message inside the form so the admin can fix it and retry.
import React from 'react';

function FormModal({ coreApi, title, children, submitLabel = 'Save', busyLabel, busy, error, onSubmit, onCancel, submitDisabled }) {
  const { Dialog } = coreApi.ui;
  return (
    <Dialog title={title} width={760} onClose={onCancel}
      actions={(
        <>
          <button className="mff-btn" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="mff-btn mff-btn-primary" onClick={onSubmit} disabled={submitDisabled || busy}>
            {busy ? (busyLabel || 'Working...') : submitLabel}
          </button>
        </>
      )}>
      {children}
      {error && <p className="mff-error">{error}</p>}
    </Dialog>
  );
}

export default FormModal;
