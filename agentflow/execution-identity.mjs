export function executionIdentity(state) {
  const taskId = state.finalizing ? "TFINAL" : state.tasks?.[state.currentTaskIndex]?.id;
  return {
    runId: state.runId, taskId, round: state.round,
    dispatchEpoch: state.dispatchEpoch || 0,
    controllerEpoch: state.controllerEpoch || 0
  };
}

export function sameExecution(state, identity) {
  if (!identity) return false;
  const current = executionIdentity(state);
  return Object.keys(current).every((key) => current[key] === identity[key]);
}

export async function executionStopped(flow, runId, identity) {
  const state = await flow.getState(runId);
  return ["STOPPED", "STOPPING", "PAUSING", "HANDOFF_REQUIRED"].includes(state?.phase)
    || !sameExecution(state, identity);
}

export async function updateExecution(flow, runId, identity, operation) {
  let applied = false;
  const state = await flow.updateState(runId, (current) => {
    if (!sameExecution(current, identity)
      || ["STOPPED", "STOPPING", "PAUSING", "HANDOFF_REQUIRED"].includes(current.phase)) return current;
    applied = true;
    return operation(current);
  });
  if (!applied) throw new Error("执行身份已过期。");
  return state;
}
