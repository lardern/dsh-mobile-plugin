'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Persistent delivery receipts for AI-HUB's clientMessageId. The workbench does
 * not currently accept that ID, so history projection reconciles the receipt to
 * the first matching user message at/after the original send time.
 */
class Outbox {
  constructor(file) {
    this.file = file || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'cwb-ai-hub-outbox.json');
    this.rows = [];
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(value)) this.rows = value.filter(row => row && typeof row.sid === 'string' && typeof row.clientMessageId === 'string');
    } catch { /* first run */ }
  }

  save() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.rows.slice(-1000)), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  begin(sid, clientMessageId, text) {
    if (!clientMessageId) return;
    const key = `${sid}:${clientMessageId}`;
    if (this.rows.some(row => `${row.sid}:${row.clientMessageId}` === key)) return;
    this.rows.push({ sid, clientMessageId, text, at: Date.now(), accepted: false });
    this.save();
  }

  accept(sid, clientMessageId) {
    const row = this.rows.find(item => item.sid === sid && item.clientMessageId === clientMessageId);
    if (!row) return;
    row.accepted = true;
    this.save();
  }

  /** Add DSH's mobile source identity to reconciled user events, in place. */
  reconcile(sid, events) {
    const candidates = events.filter(event => event && event.type === 'user/message' && event.data);
    for (const row of this.rows) {
      if (row.sid !== sid) continue;
      const text = typeof row.text === 'string' ? row.text : '';
      const hit = candidates.find(event => {
        const content = Array.isArray(event.data.content) ? event.data.content : [];
        const eventText = content.filter(block => block && block.type === 'text').map(block => block.text || '').join('\n');
        return eventText === text && Number(event.time || 0) >= Number(row.at || 0) - 5000;
      });
      if (!hit) continue;
      hit.data.source = { ...(hit.data.source || {}), kind: 'user', rpcId: `mobile:${row.clientMessageId}` };
      row.delivered = true;
    }
    return events;
  }
}

module.exports = { Outbox };
