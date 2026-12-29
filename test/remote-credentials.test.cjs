// 2026-11-30：需求变为不接老权限缺省——老记录缺位补成显式，已有显式权限原样保留。
'use strict';
// 电脑网页授权必须落盘且可撤销；普通手机凭据不能被默认提升为电脑授权。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-credentials-'));
process.env.DEVICE_CREDENTIALS_FILE = path.join(home, 'credentials.json');
const credentials = require('../dsh-mobile-credentials/lib/credentials.js');
test('电脑网页能力独立落盘，权限调整会收回它，手机签发不能获得它', () => {
  credentials.resetForTest();
  const phone = credentials.issue('A', { deviceId: 'phone' }, '', undefined, { permissions: ['manage'] });
  assert.notEqual(credentials.find(phone.credential, 'A').remoteWeb, true);
  const desktop = credentials.issue('A', { deviceId: 'B', platform: 'computer' }, '', undefined, {
    deviceKey: 'k'.repeat(43), keyId: 'a'.repeat(16), permissions: [], remoteWeb: true,
  });
  credentials.resetForTest();
  assert.equal(credentials.find(desktop.credential, 'A').remoteWeb, true);
  // 需求变为不接老权限缺省：加载时不再 delete 显式权限，缺位的才补成显式全权。
  assert.deepEqual(credentials.find(desktop.credential, 'A').permissions, [], '显式权限原样保留');
  assert.deepEqual(credentials.listDevices('A').map(row => row.deviceId), ['phone']);
  assert.equal(credentials.activeDigests('A').length, 1, '电脑网页凭据不授予手机镜像读取');
  assert.deepEqual(credentials.listRemoteComputers('A').map(row => row.deviceId), ['B']);
  assert.deepEqual(credentials.listRemoteComputers('other-instance'), []);
  assert.doesNotMatch(JSON.stringify(credentials.listRemoteComputers('A')), /credential|hash|deviceKey/);
  credentials.setDevicePermissions('A', 'B', ['view']);
  assert.equal(credentials.find(desktop.credential, 'A').remoteWeb, false);
  credentials.revokeDevice('A', 'B');
  assert.equal(credentials.find(desktop.credential, 'A'), null);
  assert.ok(credentials.find(phone.credential, 'A'));
});

test('工作台授权随绑定落盘，不提升已有 DSH 或手机凭据', () => {
  const extra = { deviceKey: 'w'.repeat(43), keyId: '1'.repeat(16), permissions: [], remoteWeb: true };
  const dsh = credentials.issue('C', { deviceId: 'dsh' }, '', undefined, extra);
  const desk = credentials.issue('C', { deviceId: 'desk' }, '', undefined, {
    ...extra, keyId: '2'.repeat(16), remoteWorkbench: true,
  });
  const phone = credentials.issue('C', { deviceId: 'phone' }, '', undefined, { remoteWorkbench: true });
  credentials.resetForTest();
  assert.equal(credentials.find(desk.credential, 'C').remoteWorkbench, true);
  assert.equal(credentials.find(dsh.credential, 'C').remoteWorkbench, undefined);
  assert.equal(credentials.find(phone.credential, 'C').remoteWorkbench, undefined);
});
