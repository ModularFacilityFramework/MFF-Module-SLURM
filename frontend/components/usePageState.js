// Page state (user's rule: every page, tab and sub-tab keeps its state when the
// user leaves and comes back or reloads, per user) is kept by core's helper,
// coreApi.usePageState / coreApi.clearPageState. This file only hands core's
// helper to the components and gives it a key core accepts (see pageKey.js):
//   const [value, setValue, reset] = usePageState('tab.key', defaultValue [, isValid])
// and forgets a draft with useForget().
import React, { createContext, useCallback, useContext } from 'react';
import { coreKey } from './pageKey';

const Ctx = createContext(null);

export function PageStateProvider({ coreApi, children }) {
  return <Ctx.Provider value={coreApi}>{children}</Ctx.Provider>;
}

export function usePageState(key, initial, isValid) {
  return useContext(Ctx).usePageState(coreKey(key), initial, isValid);
}

// Forget a saved key (for example a form draft after it was submitted or
// cancelled) without needing a mounted component for it.
export function useForget() {
  const coreApi = useContext(Ctx);
  return useCallback(key => coreApi.clearPageState(coreKey(key)), [coreApi]);
}
