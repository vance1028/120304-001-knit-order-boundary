import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from '../src/app.mjs';
import { Store } from '../src/domain/store.mjs';
import * as ops from '../src/domain/operations.mjs';
import { startStation, freePort } from '../src/adapters/station-launcher.mjs';

function writeFixture(dir, name, events) {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify({ machine: events }));
  return path;
}

const events5 = [
  { id: 'd1', kind: 'drop', unit: 'M1', boot: 'b1', counter: 1, basket: 'B1' },
  { id: 'd2', kind: 'drop', unit: 'M1', boot: 'b1', counter: 2, basket: 'B2' },
  { id: 'd3', kind: 'drop', unit: 'M1', boot: 'b1', counter: 3, basket: 'B3' },
  { id: 'd4', kind: 'drop', unit: 'M1', boot: 'b1', counter: 4, basket: 'B4' },
  { id: 'd5', kind: 'drop', unit: 'M1', boot: 'b1', counter: 5, basket: 'B5' },
];

test('来件断点续取：游标持久化；断连不炸；同端口重启后续取不重复；离线检验补交后重启可恢复', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'knit-resil-data-'));
  const fixDir = mkdtempSync(join(tmpdir(), 'knit-resil-fix-'));
  t.after(() => { rmSync(dataDir, { recursive: true, force: true }); rmSync(fixDir, { recursive: true, force: true }); });
  const fixture = writeFixture(fixDir, 'm1.json', events5);
  const port = await freePort();

  // 第一次启动替身站并同步全部 5 条
  const station1 = startStation(fixture, { port, label: 'resil-1' });
  await station1.ready;
  const app = new App({ dataDir });
  ops.registerSource(app.store, { id: 'S1', baseUrl: `http://127.0.0.1:${port}`, streams: ['machine'] });
  const r1 = await app.syncSource('S1');
  assert.equal(r1.ok, true);
  assert.equal(r1.fetched, 5);
  assert.equal(app.state.cursors.S1.machine, 5);
  const dropEvents = () => app.store.events.filter((e) => e.type === 'machine.drop');
  assert.equal(dropEvents().length, 5);

  // 模拟机台/网络断开：停止替身站，同步返回 offline 结果而不是抛出
  await station1.stop();
  const rDown = await app.syncSource('S1');
  assert.equal(rDown.ok, false);
  assert.match(rDown.error, /fetch|ECONNREFUSED|Failed|fetch failed/i);
  assert.equal(app.state.sources.S1.online, false);
  assert.ok(app.state.sources.S1.lastError);

  // 检验台脱网期间集中补交证据（走业务 API/用例，始终落本地账本）
  ops.submitInspection(app.store, { batchId: 'OFFLINE-BATCH', at: 40, source: 'offline-batch', records: [
    { id: 'IOFF1', basket: 'B1', pieces: [{ ref: '1', side: 'L', design: 'deer-r', dye: 'D7', size: 39 }] },
  ] });

  // 机台重启：同一端口、同一资料；新 App 实例从账本恢复游标后续取
  const station2 = startStation(fixture, { port, label: 'resil-2' });
  await station2.ready;
  t.after(() => station2.stop());

  const app2 = new App({ dataDir });
  assert.equal(app2.state.cursors.S1.machine, 5, '游标从账本恢复');
  assert.equal(app2.state.inspections['IOFF1'].id, 'IOFF1', '离线补交证据在重启后仍在');
  const r2 = await app2.syncSource('S1');
  assert.equal(r2.ok, true);
  assert.equal(r2.fetched, 0, '从偏移 5 续取：没有重复来件');
  assert.equal(dropEvents2(app2).length, 5, '机台落件事件没有重复入账');
  assert.equal(app2.state.sources.S1.online, true);

  // 再次重启整个业务进程（第三个 Store）：箱/订单/证据全部可查
  const app3 = new App({ dataDir });
  assert.equal(app3.state.items['u:B1:1'].design, 'deer-r');
  assert.equal(app3.state.cursors.S1.machine, 5);
});

function dropEvents2(app) {
  return app.store.events.filter((e) => e.type === 'machine.drop');
}

test('游标偏移是读取位置而非设备动作号：同偏移重取保持原报文（协议层已由基线测试覆盖，这里验证客户端分页）', async (t) => {
  const fixDir = mkdtempSync(join(tmpdir(), 'knit-page-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'knit-page-data-'));
  t.after(() => { rmSync(fixDir, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); });
  const fixture = writeFixture(fixDir, 'p.json', events5);
  const station = startStation(fixture, { port: 0, label: 'paging' });
  const { port } = await station.ready;
  t.after(() => station.stop());

  const app = new App({ dataDir });
  ops.registerSource(app.store, { id: 'P', baseUrl: `http://127.0.0.1:${port}`, streams: ['machine'] });
  // 直接用客户端小页读取，验证 after/next 分页
  const client = app.client;
  const page1 = await client.getEvents(`http://127.0.0.1:${port}`, 'machine', 0, 2);
  assert.equal(page1.items.length, 2);
  assert.equal(page1.next, 2);
  assert.equal(page1.complete, false);
  const page2 = await client.getEvents(`http://127.0.0.1:${port}`, 'machine', page1.next, 2);
  assert.deepEqual(page2.items.map((i) => i.event.id), ['d3', 'd4']);
  const page3 = await client.getEvents(`http://127.0.0.1:${port}`, 'machine', page2.next, 2);
  assert.equal(page3.complete, true);
  assert.deepEqual(page3.items.map((i) => i.event.id), ['d5']);
});
