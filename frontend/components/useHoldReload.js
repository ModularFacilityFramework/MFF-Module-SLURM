// Core (0.1.266+) reloads open pages by itself after an update, and a reload
// keeps only page state. Hold it off while a page shows something else that
// would be lost. Requests sent with core's API client (all of slurm's) need no
// hold. No imports, so the tests can load it.
const noHold = () => {};

// Which of the two runs never changes while the app runs, so hook order holds.
export default function useHoldReload(coreApi, active, reason) {
  const useCoreHold = coreApi && typeof coreApi.useHoldReload === 'function' ? coreApi.useHoldReload : noHold;
  useCoreHold(!!active, reason);
}
