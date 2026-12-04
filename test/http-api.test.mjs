import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from '../src/app.mjs';
import { createApiServer } from '../src/http.mjs';
import { startStation } from '../src/adapters/station-launcher.mjs';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

test('HTTP API 全链路：来源同步 -> 检验证据 -> 新订单 -> 配对装箱 -> 封箱交运 -> 溯源与命令下发', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'knit-http-data-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'knit-http-fixture-'));
  t.after(() => { rmSync(dataDir, { recursive: true, force: true }); rmSync(fixtureDir, { recursive: true, force: true }); });

  const fixturePath = join(fixtureDir, 'm9.json');
  writeFileSync(fixturePath, JSON.stringify({
    machines: [{ id: 'M9', kind: 'counter', side: 'L' }],
    machine: [
      { id: 'f1', kind: 'drop', unit: 'M9', boot: 'b1', counter: 1, basket: 'B9' },
      { id: 'f2', kind: 'yarn-read', unit: 'M9', boot: 'b1', dye: 'D1' },
    ],
  }));
  const station = startStation(fixturePath, { port: 0, label: 'http-test' });
  const { port: stationPort } = await station.ready;
  t.after(() => station.stop());

  const app = new App({ dataDir });
  const server = createApiServer(app);
  const apiPort = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${apiPort}`;
  const api = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };

  // 控制台静态页
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /成对袜/);

  assert.equal((await api('GET', '/api/health')).status, 200);

  // 注册并同步设备源
  const reg = await api('POST', '/api/sources', { id: 'M9', baseUrl: `http://127.0.0.1:${stationPort}`, streams: ['machines', 'machine'] });
  assert.equal(reg.status, 201);
  const sync = await api('POST', '/api/sources/M9/sync');
  assert.equal(sync.status, 200);
  assert.equal(sync.data.ok, true);
  assert.equal(sync.data.fetched, 3); // machines 1 + machine 2
  assert.equal(app.state.cursors.M9.machine, 2);

  // 检验证据（两只不同筐的同款对）
  const insp = await api('POST', '/api/inspections', {
    batchId: 'B1', records: [
      { id: 'I-L', basket: 'B9', machineId: 'M9', bootId: 'b1', pieces: [{ ref: '1', side: 'L', design: 'deer-x', dye: 'D1', size: 39 }] },
      { id: 'I-R', basket: 'B10', pieces: [{ ref: '1', side: 'R', design: 'deer-x', dye: 'D1', size: 39 }] },
    ],
  });
  assert.equal(insp.status, 201);

  // 新订单（sameDye + 指定 D1）
  const order = await api('POST', '/api/orders', { id: 'O9', design: 'deer-x', size: 39, sameDye: true, dyeLot: 'D1', firstPairs: 1 });
  assert.equal(order.status, 201);
  assert.equal(app.state.deliveries['D-O9-FIRST'].dyeLot, 'D1');
  // 客商指定色纱批 D1 的已封纱卷到场登记（纱线通道读数 f2 已由设备流报来）
  const yarn = await api('POST', '/api/yarn/lots', { id: 'D1', dye: 'D1', capacitySides: 2 });
  assert.equal(yarn.status, 201);

  // 错配装箱被拒（染批不同的 R：先造一只 D2）
  await api('POST', '/api/inspections', { records: [{ id: 'I-R2', basket: 'B11', pieces: [{ ref: '1', side: 'R', design: 'deer-x', dye: 'D2', size: 39 }] }] });
  const badPack = await api('POST', '/api/boxes/pack', { deliveryId: 'D-O9-FIRST', pairs: [{ leftItemId: 'u:B9:1', rightItemId: 'u:B11:1' }] });
  assert.equal(badPack.status, 422);
  assert.equal(badPack.data.code, 'PAIR_RULE');

  // 正确装箱 -> 封箱 -> 交运
  const pack = await api('POST', '/api/boxes/pack', { boxId: 'box9', deliveryId: 'D-O9-FIRST', pairs: [{ leftItemId: 'u:B9:1', rightItemId: 'u:B10:1' }] });
  assert.equal(pack.status, 201);
  assert.equal(pack.data.state, 'packed');
  const seal = await api('POST', '/api/boxes/box9/seal', {});
  assert.equal(seal.status, 200);
  const ship = await api('POST', '/api/boxes/box9/ship', { destination: '测试仓', transportRef: 'T9' });
  assert.equal(ship.status, 200);
  assert.equal(ship.data.state, 'shipped');

  // 已交运箱换侧 409
  const swap = await api('POST', '/api/boxes/box9/swap', {
    side: 'R', outItemId: 'u:B10:1', inItemId: 'u:B11:1',
    disposition: { type: 'quarantine', destination: '待判区' },
  });
  assert.equal(swap.status, 409);
  assert.equal(swap.data.code, 'BOX_SHIPPED_IMMUTABLE');

  // 溯源
  const trace = await api('GET', '/api/boxes/box9/trace');
  assert.equal(trace.status, 200);
  assert.equal(trace.data.pairTraces.length, 1);
  assert.ok(trace.data.pairTraces[0].left.inspectionRecords.some((i) => i.id === 'I-L'));

  // 移产批准并真实下发命令到替身站（202 + wire 落标准输出）
  const move = await api('POST', '/api/moves', {
    id: 'MV9', orderId: 'O9', deliveryId: 'D-O9-FIRST', toMachineId: 'M9', side: 'L', qty: 1,
  });
  assert.equal(move.status, 201);
  assert.equal(move.data.feasibility.ok, true, JSON.stringify(move.data.feasibility.blockers));
  const approve = await api('POST', '/api/moves/MV9/approve', { dispatch: true, boot: 'b1' });
  assert.equal(approve.status, 200);
  assert.equal(approve.data.status, 'command-sent');
  assert.equal(approve.data.command.transport.kind, 'received');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(station.wireLogs.some((w) => w.id === approve.data.command.id), '命令 wire 到达设备替身站');

  // 404 路由
  const missing = await api('GET', '/api/nope');
  assert.equal(missing.status, 404);
});
