'use strict';

const { WorkbenchClient } = require('./client.js');
const { Outbox } = require('./outbox.js');
const { PROVIDER_IDS, providerOf, workspaceId, projectSnapshot, historyFromOpen } = require('./projection.js');
const { ok, fail } = require('../host-bridge/transport.js');
const { interactionFrame, resolvedFrame, answerBody } = require('./interactions.js');

function asError(error, fallback = 'workbench-call-failed') {
  return {
    code: error && typeof error.code === 'string' ? error.code : fallback,
    message: error && error.message ? error.message : String(error),
    ...(error && error.details && typeof error.details === 'object' ? { details: error.details } : {}),
  };
}

class WorkbenchBridge {
  constructor(options = {}) {
    this.client = options.client || new WorkbenchClient(options);
    this.outbox = options.outbox || new Outbox(options.outboxFile);
    this.sessions = new Map();
    this.workspaces = new Map();
    this.blanks = new Map();
    this.pending = new Map();
    this.subscribers = new Set();
    this.openCache = new Map();
    this.modelSnapshot = null;
    this.eventsStarted = false;
  }

  async call(name, body, signal) {
    try { return ok(await this.client.call(name, body, signal)); }
    catch (error) { return fail(asError(error)); }
  }

  // /sessions and /monitor read the summary, not the per-session SSE stream.
  attachCards(summary, perms) {
    const requests = perms.filter(req => req?.rid && req.sid === summary.sessionId);
    for (const req of requests) this.pending.set(req.rid, req);
    if (requests.length) {
      const card = this.interactionFrame(requests[0]);
      summary.pendingInteraction = card.type === 'question/requested' ? 'question' : 'approval';
      summary.pendingCard = card;
    }
    return requests;
  }

  async refresh(signal, replayOwners = new Set()) {
    const data = await this.client.call('projects', {}, signal);
    const snapshot = projectSnapshot(data, this.blanks);
    snapshot.permissions = new Map();
    for (const summary of snapshot.summaries) {
      const sid = summary.sessionId;
      if (!summary.pendingInteraction && !replayOwners.has(sid)) continue;
      let open;
      try { open = await this.client.call('open', { sid }, signal); }
      catch (error) {
        if (signal?.aborted) throw error;
        continue; // Keep the attention flag; a failed read is not a resolution.
      }
      if (Array.isArray(open.perms)) snapshot.permissions.set(sid, this.attachCards(summary, open.perms));
    }
    this.modelSnapshot = snapshot.models || this.modelSnapshot;
    this.sessions.clear();
    this.workspaces.clear();
    for (const workspace of snapshot.workspaces.items) this.workspaces.set(workspace.workspaceId, workspace);
    for (const summary of snapshot.summaries) this.sessions.set(summary.sessionId, summary);
    return snapshot;
  }

  async list(_payload, signal) {
    try { return ok({ items: (await this.refresh(signal)).summaries }); }
    catch (error) { return fail(asError(error)); }
  }

  async workspaceList(_payload, signal) {
    try { return ok(projectSnapshot(await this.client.call('projects', {}, signal), this.blanks).workspaces); }
    catch (error) { return fail(asError(error)); }
  }

  async history(payload, signal) {
    try {
      const sid = payload.sessionId;
      const open = await this.client.call('open', {
        sid, ...(Number.isSafeInteger(payload.beforeSeq) ? { all: true } : {}),
      }, signal);
      this.openCache.set(sid, open);
      const prov = providerOf(open);
      const summary = this.sessions.get(sid) || this.blanks.get(sid);
      const running = !!(open.runner && (open.runner.turn || open.runner.busy));
      const next = {
        sessionId: sid, cwd: open.cwd || summary?.cwd || '',
        workspaceId: workspaceId(open.cwd || summary?.cwd || ''), updatedAt: Date.now(), running,
        blank: !Array.isArray(open.items) || open.items.length === 0,
        agentPreset: PROVIDER_IDS[prov],
        projections: { values: { title: open.title || summary?.projections?.values?.title || '新对话' } },
      };
      this.attachCards(next, open.perms || []);
      this.sessions.set(sid, next);
      if (this.blanks.has(sid)) this.blanks.set(sid, next);
      const value = historyFromOpen(open, payload);
      this.outbox.reconcile(sid, value.events);
      return ok(value);
    } catch (error) {
      const normalized = asError(error);
      if (error && error.status === 400) normalized.code = 'session-not-found';
      return fail(normalized);
    }
  }

  async resolveWorkspace(payload, signal) {
    if (payload.cwd) return payload.cwd;
    if (payload.workspaceId) {
      if (!this.workspaces.has(payload.workspaceId)) await this.refresh(signal);
      const workspace = this.workspaces.get(payload.workspaceId);
      if (!workspace) throw Object.assign(new Error('找不到这个工作区'), { code: 'workspace-not-found' });
      return workspace.path;
    }
    throw Object.assign(new Error('需要 workspaceId 或 cwd'), { code: 'bad-request' });
  }

  async create(payload, signal) {
    try {
      const cwd = await this.resolveWorkspace(payload, signal);
      const preset = typeof payload.agentPreset === 'string' ? payload.agentPreset : PROVIDER_IDS.claude;
      const prov = Object.keys(PROVIDER_IDS).find(key => PROVIDER_IDS[key] === preset) || 'claude';
      const data = await this.client.call(prov === 'claude' ? 'new' : 'prov-new', { cwd, ...(prov === 'claude' ? {} : { prov }) }, signal);
      const sid = data.sid;
      if (!sid) throw new Error('工作台新建会话没有返回 sid');
      const summary = {
        sessionId: sid, cwd: data.cwd || cwd, workspaceId: workspaceId(data.cwd || cwd), updatedAt: Date.now(),
        running: false, blank: true, agentPreset: PROVIDER_IDS[prov],
        projections: { values: { title: data.title || '新对话' } },
      };
      this.blanks.set(sid, summary);
      this.sessions.set(sid, summary);
      this.openCache.set(sid, data);
      return ok({ sessionId: sid, cwd: data.cwd || cwd, agentPreset: PROVIDER_IDS[prov] });
    } catch (error) { return fail(asError(error)); }
  }

  async prompt(payload, signal) {
    const sid = payload.sessionId;
    const content = Array.isArray(payload.content) ? payload.content : [];
    const text = content.filter(block => block && block.type === 'text').map(block => block.text || '').join('\n').trim();
    const clientMessageId = typeof payload.requestId === 'string' && payload.requestId.startsWith('mobile:') ? payload.requestId.slice(7) : '';
    this.outbox.begin(sid, clientMessageId, text);
    try {
      const images = [];
      for (const block of content) {
        if (block && block.type === 'image' && typeof block.data === 'string') images.push(await this.client.uploadImage(block, signal));
      }
      const result = await this.client.call('send', { sid, text, images, now: payload.mode === 'steer' }, signal);
      this.outbox.accept(sid, clientMessageId);
      return ok({ accepted: true, queued: result.queued === true, now: result.now === true });
    } catch (error) { return fail(asError(error, 'prompt-failed')); }
  }

  async cancel(payload, signal) { return this.call('interrupt', { sid: payload.sessionId }, signal); }
  async rename(payload, signal) { return this.call('rename', { sid: payload.sessionId, name: payload.title }, signal); }
  async archive(payload, signal, on = true) { return this.call('archive', { sid: payload.sessionId, on }, signal); }
  async pin(payload, signal, on = true) { return this.call('pin', { sid: payload.sessionId, on }, signal); }
  async markRead(payload, signal) { return this.call('mark-seen', { sid: payload.sessionId }, signal); }

  async updateQueue(payload, signal) {
    const action = payload.action || {};
    if (action.kind === 'steer') return this.call('send-now', { sid: payload.sessionId }, signal);
    if (action.kind === 'remove') return this.call('unqueue', { sid: payload.sessionId }, signal);
    return fail({ code: 'host-unsupported', message: '当前工作台不支持逐条编辑排队消息' });
  }

  async createWorkspace(payload, signal) {
    const result = await this.call('remote-add-folder', { path: payload.path }, signal);
    const cwd = result.result && result.result.ok && result.result.value && result.result.value.cwd;
    if (!cwd) return result;
    return ok({ created: true, workspace: { workspaceId: workspaceId(cwd), path: cwd, title: cwd.split('/').filter(Boolean).pop() || cwd, sessionIds: [] } });
  }

  interactionFrame(req) { return interactionFrame(req); }
  resolvedInteraction(rid, outcome) { return resolvedFrame(this.pending.get(rid), rid, outcome); }

  async respond(message) {
    try {
      const rid = message && message.rpcId;
      const value = message && message.result && message.result.value;
      const req = this.pending.get(rid);
      const body = answerBody(req, value);
      if (!body) return { accepted: false };
      const result = await this.client.call('perm', body);
      if (!result.ok) return { accepted: false };
      this.broadcast({ type: 'workbench/resolved', sid: req.sid, rid, outcome: value.outcome || 'allowed-once' });
      return { accepted: true };
    } catch { return { accepted: false }; }
  }

  broadcast(event) {
    for (const subscriber of [...this.subscribers]) {
      if (subscriber.sid && event.sid && subscriber.sid !== event.sid) continue;
      subscriber.queue.push(event);
    }
  }

  ensureEvents() {
    if (this.eventsStarted) return;
    this.eventsStarted = true;
    const controller = new AbortController();
    this.eventsController = controller;
    void this.client.runEvents(event => {
      let outgoing = event;
      if (event && event.type === 'perm' && event.req && event.req.rid) {
        this.pending.set(event.req.rid, event.req);
        outgoing = { ...event, sid: event.req.sid };
      }
      if (event && event.type === 'perm-done' && event.rid && !event.sid) {
        outgoing = { ...event, sid: this.pending.get(event.rid)?.sid };
      }
      this.broadcast(outgoing);
    }, async () => { this.broadcast({ type: 'workbench/reconnect' }); }, controller.signal)
      .catch(() => { this.eventsStarted = false; });
  }

  close() {
    if (this.eventsController) this.eventsController.abort();
    for (const subscriber of this.subscribers) subscriber.queue.close();
    this.subscribers.clear();
  }
}

module.exports = { WorkbenchBridge, asError };
