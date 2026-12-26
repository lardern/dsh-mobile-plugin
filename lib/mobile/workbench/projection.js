'use strict';

const crypto = require('node:crypto');

const PROVIDER_IDS = { claude: 'cwb-claude', codex: 'cwb-codex', agy: 'cwb-antigravity' };
const PROVIDER_LABELS = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const EVENT_SLOT = 8;

function providerOf(value) {
  const prov = value && typeof value.prov === 'string' ? value.prov : 'claude';
  return PROVIDER_IDS[prov] ? prov : 'claude';
}

function providerId(prov) {
  return PROVIDER_IDS[providerOf({ prov })] || PROVIDER_IDS.claude;
}

function workspaceId(cwd) {
  return `cwb-${crypto.createHash('sha256').update(String(cwd || '')).digest('hex').slice(0, 24)}`;
}

function milliseconds(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : 0;
}

function summaryOf(session, project) {
  const cwd = project.cwd;
  const prov = providerOf(session);
  const updatedAt = milliseconds(session.mtime || project.mtime);
  return {
    sessionId: session.sid,
    cwd,
    workspaceId: workspaceId(cwd),
    updatedAt,
    // Workbench running means the CLI is alive, even when idle between turns.
    running: !!session.busy,
    blank: false,
    agentPreset: PROVIDER_IDS[prov],
    ...(session.attention ? { pendingInteraction: 'approval' } : {}),
    projections: { values: { title: session.title || project.name || '新对话' } },
  };
}

/** Translate the workbench project tree into the two snapshots the mobile handlers expect. */
function projectSnapshot(data, blanks = new Map()) {
  const workspaces = [];
  const summaries = [];
  const archived = new Set();
  const pinned = new Set();
  for (const project of (data && data.projects) || []) {
    if (!project || typeof project.cwd !== 'string' || !project.cwd) continue;
    const id = workspaceId(project.cwd);
    const sessions = Array.isArray(project.sessions) ? project.sessions : [];
    const sessionIds = [];
    for (const session of sessions) {
      if (!session || typeof session.sid !== 'string') continue;
      const summary = summaryOf(session, project);
      summaries.push(summary);
      sessionIds.push(session.sid);
      if (session.archived) archived.add(session.sid);
      if (session.pinned) pinned.add(session.sid);
    }
    workspaces.push({
      workspaceId: id,
      path: project.cwd,
      title: project.name || project.cwd.split('/').filter(Boolean).pop() || project.cwd,
      sessionIds,
      createdAt: 0,
      updatedAt: milliseconds(project.mtime),
    });
  }
  // Codex/Antigravity create their native session lazily. Keep mobile-created
  // blank rows visible until the workbench project list includes them.
  for (const [sid, blank] of blanks) {
    if (summaries.some(item => item.sessionId === sid)) continue;
    summaries.push(blank);
    const workspace = workspaces.find(item => item.workspaceId === blank.workspaceId);
    if (workspace) workspace.sessionIds.unshift(sid);
  }
  summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    summaries,
    workspaces: {
      items: workspaces,
      archivedSessionIds: [...archived],
      pinnedSessionIds: [...pinned],
    },
    models: data && data.models,
  };
}

function textContent(text) {
  return [{ type: 'text', text: String(text || '') }];
}

function toolArguments(item) {
  const input = item.in !== undefined ? item.in : item.input;
  if (typeof input === 'string') return input;
  if (input !== undefined) { try { return JSON.stringify(input); } catch { /* fall through */ } }
  return JSON.stringify({ description: item.desc || '', path: item.path || '' });
}

function toolResultText(item) {
  if (typeof item.out === 'string') return item.out;
  if (typeof item.desc === 'string') return item.desc;
  return item.error ? '工具执行失败' : '工具执行完成';
}

/**
 * Convert workbench timeline items into the durable event shapes consumed by
 * lib/mobile/history-derive.js. Sequence numbers use the item's absolute index
 * (hidden + window index), so loading an earlier page does not renumber events.
 */
function historyFromOpen(open, options = {}) {
  const events = [];
  const items = Array.isArray(open && open.items) ? open.items : [];
  const hidden = Number.isSafeInteger(open && open.hidden) ? open.hidden : 0;
  const runner = open && open.runner;
  const running = !!(runner && (runner.turn || runner.busy));
  let turn = 0;
  let step = 0;
  let lastBase = 0;

  const push = (seq, type, data) => events.push({ seq, type, time: Date.now(), data });
  const endTurn = (seq, interrupted = false) => {
    if (turn <= 0) return;
    push(seq, 'turn/end', { turn, reason: interrupted ? { kind: 'interrupted' } : { kind: 'completed' } });
  };

  items.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const absolute = hidden + index;
    const base = absolute * EVENT_SLOT + 1;
    const time = milliseconds(item.at) || Date.now();
    const id = typeof item.id === 'string' && item.id ? item.id : `cwb-${absolute}`;
    lastBase = base;
    if (item.k === 'user') {
      if (turn > 0) endTurn(base - 1);
      turn += 1;
      step = 0;
      events.push({ seq: base, type: 'turn/start', time, data: { turn } });
      const clientMessageId = item.clientMessageId || item.cwbClientMessageId;
      events.push({
        seq: base + 1,
        type: 'user/message',
        time,
        data: {
          id, turn, role: 'user', content: textContent(item.text),
          source: { kind: 'user', ...(clientMessageId ? { rpcId: `mobile:${clientMessageId}` } : {}) },
        },
      });
      return;
    }
    step += 1;
    if (item.k === 'tool') {
      const callId = id;
      events.push({
        seq: base + 1, type: 'assistant/message', time,
        data: { turn, step, message: { id, role: 'assistant', content: [{ type: 'tool-call', id: callId, name: item.name || 'tool', arguments: toolArguments(item) }] } },
      });
      if (item.done || item.error || item.out !== undefined) {
        events.push({
          seq: base + 2, type: 'tool/result', time,
          data: { turn, step, message: { source: { callId }, isError: !!item.error, content: textContent(toolResultText(item)) } },
        });
      }
      return;
    }
    let blocks = null;
    if (item.k === 'thought') blocks = [{ type: 'reasoning', text: String(item.text || '') }];
    else if (item.k === 'text' || item.k === 'error' || item.k === 'note' || item.k === 'cmd' || item.k === 'sys') blocks = textContent(item.text || item.desc);
    if (!blocks || !blocks.some(block => block.text)) return;
    events.push({ seq: base + 1, type: 'assistant/message', time, data: { turn, step, message: { id, role: 'assistant', content: blocks } } });
  });
  if (turn > 0 && (!running || items.length === 0)) endTurn(lastBase + EVENT_SLOT - 1, !!open.interrupted);

  let filtered = events;
  if (Number.isSafeInteger(options.beforeSeq)) filtered = filtered.filter(event => event.seq < options.beforeSeq);
  if (Number.isSafeInteger(options.afterSeq)) filtered = filtered.filter(event => event.seq > options.afterSeq);
  const max = Number.isSafeInteger(options.maxMessages) && options.maxMessages > 0
    ? Math.min(Math.max(options.maxMessages * 4, options.maxMessages), 4000)
    : filtered.length;
  if (filtered.length > max) filtered = filtered.slice(-max);
  return {
    events: filtered,
    hasMore: hidden > 0 || filtered.length < events.length,
    cursor: events.length ? events[events.length - 1].seq : 0,
  };
}

module.exports = {
  EVENT_SLOT,
  PROVIDER_IDS,
  PROVIDER_LABELS,
  providerOf,
  providerId,
  workspaceId,
  milliseconds,
  projectSnapshot,
  summaryOf,
  historyFromOpen,
};
