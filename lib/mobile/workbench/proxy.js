'use strict';

const { WorkbenchBridge } = require('./bridge.js');
const { models, selectModel, projections } = require('./models.js');
const { mux } = require('./mux.js');
const { ENDPOINTS } = require('../host-bridge/endpoints.js');
const { ok, unsupported } = require('../host-bridge/transport.js');
const { PROVIDER_IDS, PROVIDER_LABELS } = require('./projection.js');

function payloadOf(request) {
  return request && request.payload && typeof request.payload === 'object' ? request.payload : {};
}

/** Create the apiProxy-shaped service used by the existing AI-HUB handlers. */
function createWorkbenchApiProxy(options = {}) {
  const bridge = new WorkbenchBridge(options);
  const sessions = {};
  const bind = (target, name, fn) => { target[name] = (request, signal) => fn(payloadOf(request), signal); };
  bind(sessions, 'list', (payload, signal) => bridge.list(payload, signal));
  bind(sessions, 'history', (payload, signal) => bridge.history(payload, signal));
  bind(sessions, 'create', (payload, signal) => bridge.create(payload, signal));
  bind(sessions, 'prompt', (payload, signal) => bridge.prompt(payload, signal));
  bind(sessions, 'cancel', (payload, signal) => bridge.cancel(payload, signal));
  bind(sessions, 'rename', (payload, signal) => bridge.rename(payload, signal));
  bind(sessions, 'updateQueue', (payload, signal) => bridge.updateQueue(payload, signal));
  bind(sessions, 'models', (payload, signal) => models(bridge, payload, signal));
  bind(sessions, 'selectModel', (payload, signal) => selectModel(bridge, payload, signal));
  bind(sessions, 'projections', (payload, signal) => projections(bridge, payload, signal));
  bind(sessions, 'read', (payload, signal) => bridge.markRead(payload, signal));
  sessions.search = () => ok({ items: [] });
  sessions.fork = () => unsupported('工作台会话分叉');
  sessions.attachment = () => unsupported('按附件 ID 读取工作台图片');

  const workspace = {};
  bind(workspace, 'list', (payload, signal) => bridge.workspaceList(payload, signal));
  bind(workspace, 'create', (payload, signal) => bridge.createWorkspace(payload, signal));
  bind(workspace, 'archiveSession', (payload, signal) => bridge.archive(payload, signal, true));
  bind(workspace, 'unarchiveSession', (payload, signal) => bridge.archive(payload, signal, false));
  bind(workspace, 'pinSession', (payload, signal) => bridge.pin(payload, signal, true));
  bind(workspace, 'unpinSession', (payload, signal) => bridge.pin(payload, signal, false));
  for (const name of ['delete', 'rename', 'insertBefore', 'insertSessionBefore']) {
    workspace[name] = () => unsupported(`工作台 ${name}`);
  }

  const presets = Object.entries(PROVIDER_IDS).map(([prov, id]) => ({
    id, trust: 'system', isDefault: prov === 'claude', name: PROVIDER_LABELS[prov],
    description: `使用工作台中的 ${PROVIDER_LABELS[prov]} 官方 CLI`,
  }));
  const agentPresets = {
    list: () => ok({ presets, authorable: false, hasDocument: false }),
    read: request => {
      const id = payloadOf(request).agentPreset;
      const preset = presets.find(item => item.id === id);
      return preset
        ? ok({ agentPreset: id, trust: 'system', content: '', name: preset.name, description: preset.description })
        : require('../host-bridge/transport.js').fail({ code: 'agent-preset-not-found', message: '未知 CLI 预设' });
    },
    select: () => unsupported('更换已有会话的 CLI'),
    copy: () => unsupported('新建 CLI 预设'),
    remove: () => unsupported('删除 CLI 预设'),
  };

  return {
    sessions, workspace, agentPresets,
    host: {
      listDirectory: (request, signal) => ENDPOINTS['host.listDirectory'](options.ctx, payloadOf(request), signal),
      createDirectory: (request, signal) => ENDPOINTS['host.createDirectory'](options.ctx, payloadOf(request), signal),
    },
    events: {
      mux: (request, signal) => mux(bridge, request, signal),
      host: (request, signal) => mux(bridge, request, signal),
    },
    respond: message => bridge.respond(message),
    downloads: { sessionLog: () => unsupported('AI-HUB 会话日志导出') },
    workbenchBridge: bridge,
  };
}

module.exports = { createWorkbenchApiProxy };
