'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { projectSnapshot, historyFromOpen, PROVIDER_IDS, workspaceId } = require('../lib/mobile/workbench/projection.js');
const { deriveMessages } = require('../lib/mobile/history-derive.js');
const { answerBody } = require('../lib/mobile/workbench/interactions.js');
const { createWorkbenchApiProxy } = require('../lib/mobile/workbench/proxy.js');

function projectsFixture() {
  return {
    models: { defaultId: 'sonnet', list: [{ id: 'sonnet', label: 'Sonnet' }] },
    projects: [{
      cwd: '/work/demo', name: 'Demo', mtime: 20,
      sessions: [{ sid: 's1', title: '测试', mtime: 10, archived: false, pinned: 1, prov: 'codex' }],
    }],
  };
}

function openFixture() {
  return {
    sid: 's1', cwd: '/work/demo', title: '测试', hidden: 0, prov: 'codex',
    opts: { model: 'gpt-test', effort: 'high' },
    runner: { busy: false, turn: false, ctx: { pct: 12 } },
    items: [
      { id: 'u1', k: 'user', text: '你好', at: 1 },
      { id: 'call1', k: 'tool', name: 'Bash', in: { command: 'pwd' }, out: '/work/demo', done: true, at: 2 },
      { id: 'a1', k: 'text', text: '完成了', at: 3 },
    ],
    perms: [],
  };
}

function fakeClient(overrides = {}) {
  const calls = [];
  return {
    calls,
    async call(name, body) {
      calls.push({ name, body });
      if (name === 'projects') return projectsFixture();
      if (name === 'open') return openFixture();
      if (name === 'prov-models') return { models: [{ id: 'gpt-test', label: 'GPT Test', efforts: ['high'] }] };
      if (name === 'send') return { ok: true, queued: body.now !== true, now: body.now === true };
      if (name === 'perm') return { ok: true };
      if (name === 'control') return { ok: true, pending: false };
      return { ok: true };
    },
    async uploadImage(block) { calls.push({ name: 'upload', body: block }); return '/tmp/image.png'; },
    async runEvents() { /* no event source needed for these unit tests */ },
    ...overrides,
  };
}

function fakeOutbox() {
  return { begin() {}, accept() {}, reconcile(_sid, events) { return events; } };
}

test('工作台项目树映射为 AI-HUB 工作区和三家 CLI 摘要', () => {
  const blank = {
    sessionId: 'blank', cwd: '/work/demo', workspaceId: workspaceId('/work/demo'), updatedAt: 30,
    running: false, blank: true, agentPreset: PROVIDER_IDS.agy, projections: { values: { title: '新对话' } },
  };
  const snapshot = projectSnapshot(projectsFixture(), new Map([['blank', blank]]));
  assert.equal(snapshot.summaries.length, 2);
  assert.equal(snapshot.summaries.find(row => row.sessionId === 's1').agentPreset, PROVIDER_IDS.codex);
  assert.equal(snapshot.workspaces.items[0].sessionIds.includes('blank'), true);
  assert.deepEqual(snapshot.workspaces.pinnedSessionIds, ['s1']);
});

test('会话列表只为忙碌的对话转圈，常驻的空闲终端不算忙碌', () => {
  const data = projectsFixture();
  const session = data.projects[0].sessions[0];
  session.running = true;
  session.busy = false;
  assert.equal(projectSnapshot(data).summaries[0].running, false);
  session.busy = true;
  assert.equal(projectSnapshot(data).summaries[0].running, true);
});

test('工作台时间线经官方 history-derive 生成用户、工具和助手消息', () => {
  const history = historyFromOpen(openFixture());
  const messages = deriveMessages(history.events, 's1');
  assert.deepEqual(history.events.map(event => event.type), [
    'turn/start', 'user/message', 'assistant/message', 'tool/result', 'assistant/message', 'turn/end',
  ]);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].text, '你好');
  assert.equal(messages[1].role, 'assistant');
  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[2].text, '完成了');
});

test('工作台分页 hidden 参与绝对序号，向前加载不重排已有事件', () => {
  const first = historyFromOpen(openFixture());
  const earlier = openFixture();
  earlier.hidden = 2;
  const withEarlier = historyFromOpen(earlier);
  assert.equal(withEarlier.events[0].seq, first.events[0].seq + 16);
  assert.equal(withEarlier.hasMore, true);
});

test('AI-HUB 提问答案映射为工作台 AskUserQuestion updatedInput', () => {
  const req = {
    rid: 'r1', tool: 'AskUserQuestion', input: { questions: [{ question: '选哪个', options: [] }] },
  };
  const body = answerBody(req, { answer: { answers: [{ id: 'q-0', selected: ['A'], custom: '补充' }] } });
  assert.equal(body.decision, 'allow');
  assert.deepEqual(body.updatedInput.answers, { 选哪个: 'A, 补充' });
});

test('发送映射 queue/steer、图片上传和模型选择', async () => {
  const client = fakeClient();
  const proxy = createWorkbenchApiProxy({ client, outbox: fakeOutbox() });
  const sent = await proxy.sessions.prompt({ payload: {
    sessionId: 's1', requestId: 'mobile:c1', mode: 'steer',
    content: [{ type: 'text', text: '继续' }, { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }],
  } });
  assert.equal(sent.result.ok, true);
  const send = client.calls.find(call => call.name === 'send');
  assert.deepEqual(send.body, { sid: 's1', text: '继续', images: ['/tmp/image.png'], now: true });

  const selected = await proxy.sessions.selectModel({ payload: { sessionId: 's1', provider: PROVIDER_IDS.codex, model: 'gpt-test', reasoningEffort: 'high' } });
  assert.equal(selected.result.ok, true);
  assert.deepEqual(client.calls.find(call => call.name === 'control').body, { sid: 's1', model: 'gpt-test', effort: 'high' });
});

test('已有会话不能跨 CLI 切换模型提供方', async () => {
  const proxy = createWorkbenchApiProxy({ client: fakeClient(), outbox: fakeOutbox() });
  const result = await proxy.sessions.selectModel({ payload: { sessionId: 's1', provider: PROVIDER_IDS.claude, model: 'sonnet' } });
  assert.equal(result.result.ok, false);
  assert.equal(result.result.error.code, 'session/model-unavailable');
});

test('新建 Codex 会话走 prov-new，并在列表中保留空会话', async () => {
  const client = fakeClient();
  client.call = async (name, body) => {
    client.calls.push({ name, body });
    if (name === 'prov-new') return { sid: 'new-codex', cwd: '/work/demo', title: '新对话' };
    if (name === 'projects') return projectsFixture();
    return { ok: true };
  };
  const proxy = createWorkbenchApiProxy({ client, outbox: fakeOutbox() });
  const created = await proxy.sessions.create({ payload: { cwd: '/work/demo', agentPreset: PROVIDER_IDS.codex } });
  assert.equal(created.result.value.sessionId, 'new-codex');
  const list = await proxy.sessions.list({ payload: {} });
  assert.equal(list.result.value.items.some(row => row.sessionId === 'new-codex' && row.blank), true);
});

test('Outbox 重投记录不会重复写入', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-outbox-test-'));
  const file = path.join(dir, 'outbox.json');
  const { Outbox } = require('../lib/mobile/workbench/outbox.js');
  const outbox = new Outbox(file);
  outbox.begin('s1', 'c1', '你好');
  outbox.begin('s1', 'c1', '你好');
  assert.equal(outbox.rows.length, 1);
  outbox.accept('s1', 'c1');
  const restored = new Outbox(file);
  assert.equal(restored.rows[0].accepted, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mux 输出 AI-HUB 持久事件、实时正文增量，并在断流时结束', async () => {
  let emit;
  const client = fakeClient({
    async runEvents(onEvent, _onOpen, _signal) { emit = onEvent; },
  });
  const proxy = createWorkbenchApiProxy({ client, outbox: fakeOutbox() });
  const ac = new AbortController();
  const stream = proxy.events.mux({ payload: { sessionId: 's1' } }, ac.signal);
  const initial = [];
  for (let i = 0; i < 6; i += 1) initial.push((await stream.next()).value.payload.event.type);
  assert.deepEqual(initial, ['turn/start', 'user/message', 'assistant/message', 'tool/result', 'assistant/message', 'turn/end']);
  assert.equal((await stream.next()).value.payload.type, 'session/projection');
  emit({ type: 'runner', sid: 's1', state: { turn: true, busy: true, live: '实时正文' } });
  const live = (await stream.next()).value.payload.event;
  assert.equal(live.type, 'assistant/chunk');
  assert.equal(live.data.chunk.text, '实时正文');
  ac.abort();
  assert.equal((await stream.next()).done, true);
});

test('仅工作台显式离线时关闭自动中转', () => {
  const { offlineTransport } = require('../lib/mobile/workbench/config.js');
  assert.equal(offlineTransport({ CWB_AI_HUB_OFFLINE: '1' }), false);
  assert.equal(offlineTransport({ CWB_AI_HUB: '1' }), false);
  assert.equal(offlineTransport({ CWB_AI_HUB: '1', CWB_AI_HUB_OFFLINE: '1' }), true);
});

test('确认理由优先使用工作台的提示，不使用对话标题', () => {
  const { approvalFrame } = require('../lib/mobile/workbench/interactions.js');
  const req = { title: '对话标题', tool: 'Bash', input: { command: 'pwd', description: '查看目录' },
    pvView: { title: '运行命令', reason: '是否允许查看目录？' } };
  assert.equal(approvalFrame(req).reason, '是否允许查看目录？');
  assert.equal(approvalFrame(req).command, 'pwd');
  req.pvView.reason = ' ';
  assert.equal(approvalFrame(req).reason, '查看目录');
  delete req.input.description;
  assert.equal(approvalFrame(req).reason, '运行命令');
});

test('会话重连时即使历史未变化也补发审批，实时重复帧和其他会话不串入', async () => {
  let emit;
  const open = openFixture();
  const client = fakeClient({
    async runEvents(onEvent) { emit = onEvent; },
    async call(name) { return name === 'open' ? open : {}; },
  });
  const proxy = createWorkbenchApiProxy({ client, outbox: fakeOutbox() });
  const ac = new AbortController();
  const stream = proxy.events.mux({ payload: { sessionId: 's1' } }, ac.signal);
  for (let i = 0; i < 7; i++) await stream.next();
  const req = { sid: 's1', rid: 'a', tool: 'Bash' };
  open.perms = [req];
  emit({ type: 'workbench/reconnect' });
  assert.equal((await stream.next()).value.payload.approvalId, 'a');
  emit({ type: 'perm', req });
  emit({ type: 'perm', req: { ...req, sid: 's2', rid: 'b' } });
  open.perms = [];
  emit({ type: 'workbench/reconnect' });
  const resolved = (await stream.next()).value.payload;
  assert.equal(resolved.type, 'approval/resolved');
  assert.equal(resolved.approvalId, 'a');
  await stream.return();
});

test('手机设备流重新连接后从黄点会话恢复可回答的审批', async () => {
  const projects = projectsFixture();
  projects.projects[0].sessions[0].attention = true;
  const req = { sid: 's1', rid: 'a', tool: 'Bash' };
  const client = fakeClient({
    async call(name, body) {
      if (name === 'projects') return projects;
      if (name === 'open') return { perms: [req] };
      assert.deepEqual(body, { rid: 'a', decision: 'allow' });
      return { ok: true };
    },
  });
  const proxy = createWorkbenchApiProxy({ client, outbox: fakeOutbox() });
  const stream = proxy.events.mux({ payload: {} }, new AbortController().signal);
  await stream.next();
  await stream.next();
  const frame = (await stream.next()).value;
  assert.equal(frame.payload.type, 'approval/requested');
  assert.equal(frame.rpcId, 'a');
  assert.deepEqual(await proxy.respond({ rpcId: frame.rpcId, result: { value: { outcome: 'allowed-once' } } }), { accepted: true });
  await stream.return();
});

test('未订阅实时流时，手机列表和 monitor 也返回同一张可回答的工作台卡片', async () => {
  const { buildSessionsResponse } = require('../lib/mobile/sessions.js');
  const { buildMonitorState } = require('../lib/mobile/monitor.js');
  const projects = projectsFixture();
  const session = projects.projects[0].sessions[0];
  session.attention = true;
  const open = openFixture();
  open.perms = [{ sid: 's1', rid: 'confirm1', tool: 'Bash', title: '对话标题',
    pvView: { reason: '是否允许查看目录？' }, input: { command: 'pwd' } }];
  const answers = [];
  const client = fakeClient({
    async call(name, body) {
      if (name === 'projects') return projects;
      if (name === 'open') return open;
      if (name === 'perm') answers.push(body);
      return { ok: true };
    },
  });
  const ctx = { apiProxy: createWorkbenchApiProxy({ client, outbox: fakeOutbox() }) };
  const list = await buildSessionsResponse(ctx, 'test', undefined, false, false, null, { skipPreviews: true });
  const card = list.body.items[0].pendingCard;
  assert.deepEqual(card, { type: 'approval/requested', sessionId: 's1', rpcId: 'confirm1', approvalId: 'confirm1',
    toolName: 'Bash', reason: '是否允许查看目录？', command: 'pwd' });
  const monitor = await buildMonitorState(ctx, 'test');
  assert.deepEqual(monitor.items[0].pendingCard, card);
  await ctx.apiProxy.respond({ rpcId: card.rpcId, result: { value: { outcome: 'denied' } } });
  assert.deepEqual(answers, [{ rid: 'confirm1', decision: 'deny' }]);
  session.attention = false;
  open.perms = [];
  await buildSessionsResponse(ctx, 'test', undefined, true, false, null, { skipPreviews: true });
  assert.equal((await buildMonitorState(ctx, 'test')).items[0].pendingCard, null);
});

test('镜像摘要随实时审批立即出卡和清卡，不依赖下一次列表刷新', async () => {
  let emit;
  const client = fakeClient({ async runEvents(onEvent) { emit = onEvent; } });
  const proxy = createWorkbenchApiProxy({ client, outbox: fakeOutbox() });
  const stream = proxy.events.mux({ payload: {} }, new AbortController().signal);
  await stream.next();
  await stream.next();
  emit({ type: 'perm', req: { sid: 's1', rid: 'p1', tool: 'Bash' } });
  const card = (await stream.next()).value.payload;
  assert.equal(card.type, 'approval/requested');
  assert.deepEqual((await stream.next()).value.payload.summary.pendingCard, card);
  emit({ type: 'perm-done', rid: 'p1' });
  assert.equal((await stream.next()).value.payload.type, 'approval/resolved');
  const cleared = (await stream.next()).value.payload.summary;
  assert.equal(cleared.pendingCard, null);
  assert.equal(cleared.pendingInteraction, null);
  await stream.return();
});
