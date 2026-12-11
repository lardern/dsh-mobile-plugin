'use strict';

const fs = require('node:fs');
const path = require('node:path');

class WorkbenchError extends Error {
  constructor(message, code = 'workbench-call-failed', status = 0, details) {
    super(message);
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) signal.addEventListener('abort', resolve, { once: true });
  });
}

/**
 * Small local client for pty-cli-workbench. The workbench master token never
 * leaves the loopback API and is never included in log messages.
 */
class WorkbenchClient {
  constructor(options = {}) {
    const env = options.env || process.env;
    const port = String(options.port || env.CWB_PORT || 47821);
    this.baseUrl = options.baseUrl || `http://127.0.0.1:${port}`;
    this.root = options.root || env.CWB_WORKBENCH_ROOT || path.resolve(__dirname, '../../../../pty-cli-workbench');
    this.token = options.token || env.CWB_TOKEN || '';
    this.tokenPath = options.tokenPath || path.join(this.root, '.run', `token-${port}`);
  }

  credential() {
    if (!this.token) {
      try {
        this.token = fs.readFileSync(this.tokenPath, 'utf8').trim();
      } catch (error) {
        throw new WorkbenchError(`读取工作台令牌失败：${error.message}`, 'workbench-token-unavailable');
      }
    }
    if (!this.token) throw new WorkbenchError('工作台令牌为空', 'workbench-token-unavailable');
    return this.token;
  }

  async call(name, body = {}, signal) {
    let response;
    try {
      response = await fetch(`${this.baseUrl}/api/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-token': this.credential() },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal && signal.aborted) throw error;
      throw new WorkbenchError(`连接工作台失败：${error.message}`, 'workbench-unavailable');
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new WorkbenchError(`工作台 ${name} 返回了非 JSON 响应`, 'workbench-bad-response', response.status);
    }
    if (!response.ok || (data && data.error)) {
      const message = data && typeof data.error === 'string' ? data.error : `工作台 ${name} 请求失败`;
      throw new WorkbenchError(message, 'workbench-api-error', response.status, data && data.blocked ? { blocked: true } : undefined);
    }
    return data || {};
  }

  async uploadImage(block, signal) {
    const name = typeof block.name === 'string' && block.name ? block.name : `image.${String(block.mediaType || 'image/png').split('/')[1] || 'png'}`;
    const uploaded = await this.call('upload', { name, type: block.mediaType, data: block.data }, signal);
    if (!uploaded.path) throw new WorkbenchError('工作台没有返回图片路径', 'workbench-bad-response');
    return uploaded.path;
  }

  /** Subscribe to the existing workbench SSE, rebuilding state after every reconnect. */
  async runEvents(onEvent, onOpen, signal) {
    let delay = 500;
    while (!signal.aborted) {
      try {
        const response = await fetch(`${this.baseUrl}/events?t=${encodeURIComponent(this.credential())}`, {
          headers: { accept: 'text/event-stream' },
          signal,
        });
        if (!response.ok || !response.body) throw new WorkbenchError(`工作台事件流返回 HTTP ${response.status}`, 'workbench-events-unavailable');
        delay = 500;
        await onOpen();
        const decoder = new TextDecoder();
        let pending = '';
        for await (const chunk of response.body) {
          pending += decoder.decode(chunk, { stream: true });
          for (;;) {
            const end = pending.indexOf('\n\n');
            if (end < 0) break;
            const record = pending.slice(0, end);
            pending = pending.slice(end + 2);
            for (const line of record.split('\n')) {
              if (!line.startsWith('data:')) continue;
              try { onEvent(JSON.parse(line.slice(5).trim())); } catch { /* ignore malformed/non-JSON keepalive lines */ }
            }
          }
        }
        throw new WorkbenchError('工作台事件流已结束', 'workbench-events-ended');
      } catch (error) {
        if (signal.aborted) return;
        try { onEvent({ type: 'workbench/reconnect' }); } catch { /* subscriber is leaving */ }
      }
      await sleep(delay, signal);
      delay = Math.min(5000, delay * 2);
    }
  }
}

module.exports = { WorkbenchClient, WorkbenchError, sleep };
