'use strict';

function channel() {
  const values = [];
  const waiters = [];
  let closed = false;
  return {
    push(value) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value, done: false });
      else values.push(value);
    },
    close() {
      closed = true;
      for (const waiter of waiters.splice(0)) waiter({ value: undefined, done: true });
    },
    next(signal) {
      if (values.length) return Promise.resolve({ value: values.shift(), done: false });
      if (closed || signal?.aborted) return Promise.resolve({ value: undefined, done: true });
      return new Promise(resolve => {
        const waiter = (result) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(result);
        };
        const onAbort = () => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          waiter({ value: undefined, done: true });
        };
        waiters.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

function requestPayload(request) {
  return request && request.payload && typeof request.payload === 'object' ? request.payload : {};
}

function eventFrame(sessionId, event) {
  return { payload: { type: 'session/event', sessionId, event } };
}

/** Build the old apiProxy.events.mux stream consumed by upstream mobile SSE. */
function mux(bridge, request, signal) {
  const sid = requestPayload(request).sessionId || '';
  const queue = channel();
  const subscriber = { sid, queue };
  return (async function* run() {
    bridge.subscribers.add(subscriber);
    bridge.ensureEvents();
    let cursor = 0;
    let liveText = '';
    let chunkIndex = 0;
    let currentTurn = 1;
    let wasRunning = false;

    const syncHistory = async function* () {
      const refreshed = await bridge.history({ sessionId: sid }, signal);
      if (!refreshed.result || !refreshed.result.ok) return;
      for (const item of refreshed.result.value.events || []) {
        if (item.seq <= cursor) continue;
        cursor = item.seq;
        if (item.type === 'turn/start' && item.data && Number.isSafeInteger(item.data.turn)) currentTurn = item.data.turn;
        yield eventFrame(sid, item);
      }
    };

    try {
      if (!sid) {
        const snapshot = await bridge.refresh(signal);
        yield { payload: { type: 'host/workspace', ...snapshot.workspaces } };
        yield { payload: { type: 'session/summary', items: snapshot.summaries } };
      } else {
        const initial = await bridge.history({ sessionId: sid }, signal);
        if (initial.result && initial.result.error) throw initial.result.error;
        for (const event of initial.result.value.events || []) {
          if (event.type === 'turn/start' && event.data && Number.isSafeInteger(event.data.turn)) currentTurn = event.data.turn;
          cursor = Math.max(cursor, event.seq || 0);
          yield eventFrame(sid, event);
        }
        const open = bridge.openCache.get(sid);
        wasRunning = !!(open && open.runner && (open.runner.turn || open.runner.busy));
        liveText = open && open.runner && typeof open.runner.live === 'string' ? open.runner.live : '';
        for (const req of (open && open.perms) || []) yield { rpcId: req.rid, payload: bridge.interactionFrame(req) };
        const { projections } = require('./models.js');
        const projection = await projections(bridge, { sessionId: sid }, signal);
        if (projection.result && projection.result.ok) {
          yield { payload: { type: 'session/projection', sessionId: sid, seq: cursor, values: projection.result.value.values } };
        }
      }

      while (!signal.aborted) {
        const next = await queue.next(signal);
        if (next.done || signal.aborted) break;
        const event = next.value || {};

        if (!sid) {
          if (event.type === 'sessions' || event.type === 'workbench/reconnect') {
            try {
              const snapshot = await bridge.refresh(signal);
              yield { payload: { type: 'host/workspace', ...snapshot.workspaces } };
              yield { payload: { type: 'session/summary', items: snapshot.summaries } };
            } catch { /* keep the last good list */ }
          } else if (event.type === 'perm' && event.req) {
            yield { rpcId: event.req.rid, payload: bridge.interactionFrame(event.req) };
          } else if (event.type === 'perm-done' || event.type === 'workbench/resolved') {
            yield { payload: bridge.resolvedInteraction(event.rid, event.outcome) };
          } else if (event.type === 'runner' && event.sid) {
            const summary = bridge.sessions.get(event.sid);
            if (summary) {
              const running = !!(event.state && (event.state.turn || event.state.busy));
              const nextSummary = { ...summary, running, updatedAt: Date.now() };
              bridge.sessions.set(event.sid, nextSummary);
              yield { payload: { type: 'session/summary', summary: nextSummary } };
            }
          }
          continue;
        }

        if (event.type === 'perm' && event.req) {
          yield { rpcId: event.req.rid, payload: bridge.interactionFrame(event.req) };
          continue;
        }
        if (event.type === 'perm-done' || event.type === 'workbench/resolved') {
          yield { payload: bridge.resolvedInteraction(event.rid, event.outcome) };
          continue;
        }
        if (event.type === 'runner' && event.state) {
          const running = !!(event.state.turn || event.state.busy);
          const live = typeof event.state.live === 'string' ? event.state.live : '';
          if (live && live !== liveText) {
            let text;
            if (liveText && live.startsWith(liveText)) text = live.slice(liveText.length);
            else { chunkIndex += 1; text = live; }
            liveText = live;
            if (text) {
              yield eventFrame(sid, {
                type: 'assistant/chunk', time: Date.now(),
                data: { turn: currentTurn, step: 1, chunk: { type: 'text-delta', index: chunkIndex, text } },
              });
            }
          }
          if (running !== wasRunning) {
            wasRunning = running;
            yield* syncHistory();
          }
          continue;
        }
        if (event.type === 'items' || event.type === 'reset' || event.type === 'marks' || event.type === 'workbench/reconnect') {
          yield* syncHistory();
        }
      }
    } finally {
      bridge.subscribers.delete(subscriber);
      queue.close();
    }
  })();
}

module.exports = { mux, channel };
