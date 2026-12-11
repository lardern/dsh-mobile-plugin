'use strict';

/** Opt-in only: the ordinary DSH mobile host must retain its original behavior. */
function workbenchEnabled(env = process.env) {
  return env.CWB_AI_HUB === '1' || env.CWB_AI_HUB === 'true';
}

module.exports = { workbenchEnabled };
