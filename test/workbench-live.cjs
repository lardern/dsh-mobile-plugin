'use strict';

// Opt-in live smoke test for an already running isolated workbench AI-HUB host.
// Credentials and pairing ticket are never printed. No prompt is sent.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const e2ee = require('../lib/shared/e2ee.js');
const { unwrapper } = require('../lib/shared/e2ee-request.js');

const HOME = process.env.DSH_HOME;
const PORT = Number(process.env.AI_HUB_LAN_PORT || 51887);
const BASE = `http://127.0.0.1:${PORT}`;

async function jsonFetch(pathname, options = {}) {
  const response = await fetch(`${BASE}${pathname}`, options);
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`HTTP ${response.status}: non-JSON response`); }
  if (!response.ok) throw new Error(`${pathname} returned HTTP ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

async function main() {
  assert.ok(HOME, 'Set DSH_HOME to the isolated test host home');
  const state = JSON.parse(fs.readFileSync(path.join(HOME, 'relay.json'), 'utf8'));
  assert.equal(state.enabled, true, 'Enable the LAN-only host from the local panel first');
  assert.ok(!state.relayUrl, 'Live test requires the relay URL to remain empty');
  const instanceId = state.instanceId;
  const deviceKey = crypto.randomBytes(32);
  const keyId = crypto.randomBytes(8).toString('hex');
  const pairKey = e2ee.derivePairKey(Buffer.from(state.pairingTicket, 'base64url'), instanceId);
  const pairPlain = Buffer.from(JSON.stringify({
    deviceKey: deviceKey.toString('base64url'), keyId,
    device: { name: 'CWB protocol smoke test', platform: 'test' },
  }), 'utf8');
  const pairBody = await jsonFetch('/api/mobile/v1/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ instanceId, sealed: e2ee.seal(pairKey, pairPlain, e2ee.pairAad(instanceId)).toString('base64') }),
  });
  assert.ok(pairBody.sealed, 'pair response must be encrypted');
  const grant = JSON.parse(e2ee.open(pairKey, Buffer.from(pairBody.sealed, 'base64'), e2ee.pairAad(instanceId)).toString('utf8'));
  const keys = e2ee.deriveSessionKeys(deviceKey);

  async function call(method, pathname, query = '', plain = null) {
    const ts = Date.now();
    const nonceBytes = crypto.randomBytes(12);
    const nonce = e2ee.b64url(nonceBytes);
    const bodyBytes = plain === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(plain), 'utf8');
    const sealed = e2ee.sealWithNonce(keys.up, nonceBytes, bodyBytes, e2ee.upAad(method, pathname));
    const wire = plain === null ? '' : JSON.stringify({ v: 2, c: Buffer.from(sealed).toString('base64') });
    const canonical = e2ee.canonicalString({ method, path: pathname, query, ts, nonce, bodyBytes: wire ? Buffer.from(wire, 'utf8') : Buffer.alloc(0) });
    const body = await jsonFetch(`${pathname}${query}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-dsh-device-credential': grant.deviceCredential,
        'x-dsh-proto': '2', 'x-dsh-key-id': keyId, 'x-dsh-ts': String(ts), 'x-dsh-nonce': nonce,
        'x-dsh-sig': e2ee.sign(keys.sig, canonical),
      },
      ...(wire ? { body: wire } : {}),
    });
    const envelope = body.env && body.env.c ? body.env : body;
    if (!envelope.c) return body; // Plain errors are intentional; successful calls here are encrypted.
    const decoded = JSON.parse(e2ee.open(keys.down, unwrapper(envelope), e2ee.downAad(method, pathname, ts, nonce)).toString('utf8'));
    if (body.env && body.env.c) {
      const { env: _encrypted, ...outer } = body;
      return { ...outer, ...decoded };
    }
    return decoded;
  }

  try {
    const sessions = await call('GET', '/api/mobile/v1/sessions');
    assert.equal(sessions.ok, true, `sessions response keys: ${Object.keys(sessions).join(',')}`);
    assert.ok(Array.isArray(sessions.items));
    console.log(`encrypted mobile sessions: ${sessions.items.length}`);
    if (sessions.items.length) {
      const sid = sessions.items[0].sessionId;
      const history = await call('GET', '/api/mobile/v1/session/messages', `?sessionId=${encodeURIComponent(sid)}&limit=20`);
      assert.equal(history.ok, true);
      assert.ok(Array.isArray(history.items));
      console.log(`encrypted mobile history items: ${history.items.length}`);
    }
  } finally {
    await call('POST', '/api/mobile/v1/device-credential/revoke', '', {}).catch(() => {});
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
