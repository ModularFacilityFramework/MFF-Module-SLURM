// Page state persistence (user's rule: every page, tab and sub-tab keeps its
// state - selected tab, item, filters, sort, open sections, form drafts -
// when the user leaves and comes back or reloads, per user).
//
// This file is the ONLY place that knows where state is kept. Every page uses
//   const [value, setValue, reset] = usePageState('tab.key', defaultValue [, isValid])
// and forgets a draft with useForget().
//
// Where it is kept: mff-core's shared helper, coreApi.usePageState (core
// 0.1.205+: per user, in the browser and on the server, survives reload and
// logout). Keys go to core as slurm.<key> (see coreKey in pageStateStore.js).
// On an older core without it, the same API falls back to the browser's
// localStorage under mff:slurm:<userId>:<key> (per user, survives reload).
// A saved value that is no longer valid (isValid says no, or it cannot be
// read) falls back to the default without any error.
import React, { createContext, useCallback, useContext, useState } from 'react';
import { browserStorage, clearState, coreKey, readState, storageKey, writeState, _resetMemory } from './pageStateStore';

export { _resetMemory };

const Ctx = createContext({ userId: null, coreApi: null });

export function PageStateProvider({ userId, coreApi, children }) {
  const value = React.useMemo(() => ({ userId, coreApi }), [userId, coreApi]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

// localStorage implementation (older core).
function useLocalPageState(userId, key, initial, isValid) {
  const fullKey = storageKey(userId, key);
  const [state, setState] = useState(() => ({ fullKey, value: readState(browserStorage(), fullKey, initial, isValid) }));

  // The key can change under a mounted component: re-read for the new key.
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

export function usePageState(key, initial, isValid) {
  const { userId, coreApi } = useContext(Ctx);
  // Which implementation is used never changes while the app runs (core
  // either has the helper or it does not), so the hook order is stable.
  const coreHook = coreApi && typeof coreApi.usePageState === 'function' ? coreApi.usePageState : null;
  /* eslint-disable react-hooks/rules-of-hooks */
  return coreHook ? coreHook(coreKey(key), initial, isValid) : useLocalPageState(userId, key, initial, isValid);
  /* eslint-enable react-hooks/rules-of-hooks */
}

// Forget a saved key (for example a form draft after it was submitted or
// cancelled) without needing a mounted component for it.
export function useForget() {
  const { userId, coreApi } = useContext(Ctx);
  return useCallback(key => {
    if (coreApi && typeof coreApi.clearPageState === 'function') coreApi.clearPageState(coreKey(key));
    else clearState(browserStorage(), storageKey(userId, key));
  }, [userId, coreApi]);
}
