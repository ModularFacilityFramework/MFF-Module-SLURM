// Page state persistence (user's rule: every page, tab and sub-tab keeps its
// state - selected tab, item, filters, sort, open sections, form drafts -
// when the user leaves and comes back or reloads, per user).
//
// This file is the ONLY place that knows where state is kept. Every page uses
//   const [value, setValue, reset] = usePageState('tab.key', defaultValue [, isValid])
// so when mff-core's shared page-state helper is available, switching to it
// is a change in this one file (replace the body of usePageState and
// PageStateProvider); no page changes.
//
// Until then state is kept in the browser's localStorage under
//   mff:slurm:<userId>:<key>
// so it is per user (a second user on the same browser has their own), and
// it survives reload and logout. A saved value that is no longer valid (the
// isValid callback says no, or it cannot be read) falls back to the default
// without any error.
import React, { createContext, useCallback, useContext, useState } from 'react';
import { browserStorage, clearState, readState, storageKey, writeState, _resetMemory } from './pageStateStore';

export { _resetMemory };

const UserContext = createContext(null);

export function PageStateProvider({ userId, children }) {
  return <UserContext.Provider value={userId}>{children}</UserContext.Provider>;
}

export function usePageState(key, initial, isValid) {
  const userId = useContext(UserContext);
  const fullKey = storageKey(userId, key);
  const [state, setState] = useState(() => ({ fullKey, value: readState(browserStorage(), fullKey, initial, isValid) }));

  // The key can change under a mounted component (a form draft keyed by the
  // user it is for): re-read for the new key.
  let current = state;
  if (state.fullKey !== fullKey) {
    current = { fullKey, value: readState(browserStorage(), fullKey, initial, isValid) };
    setState(current);
  }

  const set = useCallback(next => {
    setState(prev => {
      const value = typeof next === 'function' ? next(prev.value) : next;
      writeState(browserStorage(), prev.fullKey, value);
      return { fullKey: prev.fullKey, value };
    });
  }, []);

  const reset = useCallback(() => {
    clearState(browserStorage(), fullKey);
    setState({ fullKey, value: initial });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullKey]);

  return [current.value, set, reset];
}

// Forget a saved key (for example a form draft after it was submitted)
// without needing a mounted component for it.
export function useForget() {
  const userId = useContext(UserContext);
  return useCallback(key => clearState(browserStorage(), storageKey(userId, key)), [userId]);
}

// Imperative access for code that reads or writes a saved value outside
// render (for example restoring a draft when a file finishes loading).
export function usePageStore() {
  const userId = useContext(UserContext);
  return React.useMemo(() => ({
    read: (key, fallback, isValid) => readState(browserStorage(), storageKey(userId, key), fallback, isValid),
    write: (key, value) => writeState(browserStorage(), storageKey(userId, key), value),
    forget: key => clearState(browserStorage(), storageKey(userId, key))
  }), [userId]);
}
