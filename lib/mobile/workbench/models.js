'use strict';

const { PROVIDER_IDS, PROVIDER_LABELS, providerOf, providerId } = require('./projection.js');
const { ok, fail } = require('../host-bridge/transport.js');
const { asError } = require('./bridge.js');

function selectedOf(open, prov) {
  const opts = open && open.opts && typeof open.opts === 'object' ? open.opts : {};
  const model = typeof opts.model === 'string' && opts.model ? opts.model
    : typeof open.model === 'string' ? open.model
      : open.model && typeof open.model.id === 'string' ? open.model.id : '';
  return {
    provider: providerId(prov),
    ...(model ? { model } : {}),
    ...(typeof opts.effort === 'string' && opts.effort ? { reasoningEffort: opts.effort } : {}),
  };
}

async function models(bridge, payload, signal) {
  try {
    const open = payload.sessionId ? await bridge.client.call('open', { sid: payload.sessionId }, signal) : null;
    if (!bridge.modelSnapshot) await bridge.refresh(signal);
    const prov = providerOf(open || bridge.sessions.get(payload.sessionId));
    const groups = [];
    const failures = [];
    const claude = bridge.modelSnapshot || {};
    groups.push({
      id: PROVIDER_IDS.claude, name: PROVIDER_LABELS.claude,
      models: (claude.list || []).map(model => ({ id: model.id, name: model.label || model.id, description: model.desc || '' })),
    });
    for (const id of ['codex', 'agy']) {
      try {
        const result = await bridge.client.call('prov-models', {
          prov: id, ...(open && providerOf(open) === id ? { sid: payload.sessionId } : {}),
        }, signal);
        groups.push({
          id: PROVIDER_IDS[id], name: PROVIDER_LABELS[id],
          models: (result.models || []).map(model => ({
            id: model.id, name: model.label || model.id, description: model.desc || '',
            ...(Array.isArray(model.efforts) ? { reasoning: { efforts: model.efforts.map(effort => ({ id: effort, name: effort })) } } : {}),
          })),
        });
      } catch (error) { failures.push({ id: PROVIDER_IDS[id], name: PROVIDER_LABELS[id], message: error.message }); }
    }
    const current = open ? selectedOf(open, prov) : null;
    const defaultId = claude.defaultId || (claude.list && claude.list[0] && claude.list[0].id) || '';
    return ok({
      ...(current ? { current } : {}),
      ...(defaultId ? { defaultModel: { provider: PROVIDER_IDS.claude, model: defaultId } } : {}),
      routable: true,
      routableProviders: Object.values(PROVIDER_IDS),
      groups,
      ...(failures.length ? { failures } : {}),
    });
  } catch (error) { return fail(asError(error)); }
}

async function selectModel(bridge, payload, signal) {
  try {
    const open = await bridge.client.call('open', { sid: payload.sessionId }, signal);
    const current = providerId(providerOf(open));
    if (payload.provider !== current) {
      return fail({
        code: 'session/model-unavailable', message: '不能在已有会话中更换 CLI；请新建对应 CLI 的会话',
        details: { provider: payload.provider, current },
      });
    }
    const result = await bridge.client.call('control', {
      sid: payload.sessionId, model: payload.model,
      ...(payload.reasoningEffort ? { effort: payload.reasoningEffort } : {}),
    }, signal);
    return ok({
      selected: { provider: payload.provider, model: payload.model, ...(payload.reasoningEffort ? { reasoningEffort: payload.reasoningEffort } : {}) },
      pending: result.pending === true,
    });
  } catch (error) { return fail(asError(error, 'session/model-unavailable')); }
}

async function projections(bridge, payload, signal) {
  try {
    const open = await bridge.client.call('open', { sid: payload.sessionId }, signal);
    const selected = selectedOf(open, providerOf(open));
    return ok({
      values: {
        ...(selected.model ? { modelSelection: { next: selected } } : {}),
        ...(open.runner && open.runner.ctx ? { contextPressure: open.runner.ctx } : {}),
      },
    });
  } catch (error) { return fail(asError(error)); }
}

module.exports = { models, selectModel, projections, selectedOf };
