'use strict';

/** Opt-in only: the ordinary DSH mobile host must retain its original behavior. */
function workbenchEnabled(env = process.env) {
  return env.CWB_AI_HUB === '1' || env.CWB_AI_HUB === 'true';
}

function offlineTransport(env = process.env) {
  return workbenchEnabled(env) && env.CWB_AI_HUB_OFFLINE === '1';
}

function offlineLine(phase) {
  return {
    status: () => ({ available: false, enabled: false, running: false, ready: false, phase }),
    start: async () => ({ ok: false, disabled: true }),
    stop: async () => ({ ok: true }),
    reconcile: async () => ({ ok: true }),
    syncLocalPort: async () => {},
  };
}

module.exports = { workbenchEnabled, offlineTransport, offlineLine };
