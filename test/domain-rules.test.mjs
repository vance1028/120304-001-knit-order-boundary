import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/domain/store.mjs';
import * as ops from '../src/domain/operations.mjs';
import { matchAvailable, machineStatus, reconcileDelivery, evaluateMove, traceBox } from '../src/domain/selectors.mjs';
import { ingestMachineEvent } from '../src/adapters/ingest.mjs';

function freshStore() {
  const dir = mkdtempSync(join(tmpdir(), 'knit-domain-'));
  const store = new Store(dir);
  return { store, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('旧机台计数协议：配置是意图，purged 划出清筒边界，清筒前旧款不进新批', (t) => {
  const { store, cleanup } = freshStore();
  t.after(cleanup);
  ops.registerMachine(store, { id: 'L1', kind: 'counter', side: 'L' });
  ingestMachineEvent(store, { id: 'mf', kind: 'configured', unit: 'L1', boot: 'l1', counter: 21, design: 'deer-v2', at: 20 });
  ingestMachineEvent(store, { id: 'e20', kind: 'drop', unit: 'L1', boot: 'l1', counter: 23, basket: 'L-7', at: 22 });
  ingestMachineEvent(store, { id: 'p34', kind: 'purged', unit: 'L1', boot: 'l1', counter: 24, at: 23 });
  ingestMachineEvent(store, { id: 'e40', kind: 'drop', unit: 'L1', boot: 'l1', counter: 25, basket: 'L-10', at: 25 });
  ops.submitInspection(store, { at: 24, records: [
    { id: 'i1', basket: 'L-7', at: 24, confirmed: { design: 'deer-v1', dye: 'D4', quantity: 1 } },
    { id: 'i7', basket: 'L-10', at: 26, pieces: [{ ref: '1', side: 'L', design: 'deer-v2', dye: 'D9', size: 39 }] },
  ] });

  const status = machineStatus(store.state, 'L1');
  const boot = status.activeBoot;
  assert.equal(boot.currentDesign, 'deer-v2');
  assert.deepEqual(boot.basis, ['configured', 'purged']);
  assert.ok(boot.warnings.some((w) => w.includes('清筒边界') && w.includes('deer-v1') && w.includes('counter=23')));
  assert.equal(boot.prePurgeEvidence.some((e) => e.itemId === 'u:L-7:1'), true);
  assert.equal(store.state.items['u:L-7:1'].design, 'deer-v1');
  // 检验补登的归属必须继承落筐来件建立的机台/启动段
  assert.equal(store.state.baskets['L-7'].machineId, 'L1');
  assert.equal(store.state.baskets['L-7'].bootId, 'l1');
  assert.equal(store.state.items['u:L-7:1'].machineId, 'L1');
  assert.equal(store.state.items['u:L-10:1'].bootId, 'l1');
});

test('备用机接侧启用新 boot：累计计数独立清零，与旧 boot 互不影响', (t) => {
  const { store, cleanup } = freshStore();
  t.after(cleanup);
  ops.registerMachine(store, { id: 'R2', kind: 'counter', side: 'R' });
  ingestMachineEvent(store, { id: 'old-drop', kind: 'drop', unit: 'R2', boot: 'r2', counter: 99, basket: 'R-0', at: 1 });
  ingestMachineEvent(store, { id: 'e51', kind: 'drop', unit: 'R2', boot: 'r2-new', counter: 1, basket: 'R-8', at: 2 });
  ingestMachineEvent(store, { id: 'a3', kind: 'yarn-read', unit: 'R2', boot: 'r2-new', dye: 'D6', at: 2 });
  const status = machineStatus(store.state, 'R2');
  assert.equal(status.boots.length, 2);
  const fresh = status.boots.find((b) => b.bootId === 'r2-new');
  assert.equal(fresh.counterMax, 1);
  assert.equal(fresh.yarnDye, 'D6');
  assert.equal(status.activeBoot.bootId, 'r2-new');
});

test('配对引擎：同款同尺码且满足染批规则才成 pairs；不一致半成品只列落选不自动配对', (t) => {
  const { store, cleanup } = freshStore();
  t.after(cleanup);
  ops.createOrder(store, { id: 'O1', design: 'deer-a', size: 39, sameDye: true, dyeLot: 'D7', firstPairs: 3, deliveryId: 'D1' });
  ops.submitInspection(store, { at: 1, records: [
    { id: 'I-L1', basket: 'B-L1', pieces: [{ ref: '1', side: 'L', design: 'deer-a', dye: 'D7', size: 39 }] },
    { id: 'I-R1', basket: 'B-R1', pieces: [{ ref: '1', side: 'R', design: 'deer-a', dye: 'D7', size: 39 }] },
    { id: 'I-L2', basket: 'B-L2', pieces: [{ ref: '1', side: 'L', design: 'deer-b', dye: 'D7', size: 39 }] },
    { id: 'I-R2', basket: 'B-R2', pieces: [{ ref: '1', side: 'R', design: 'deer-a', dye: 'D6', size: 39 }] },
    { id: 'I-L3', basket: 'B-L3', pieces: [{ ref: '1', side: 'L', design: 'deer-a', dye: 'D7', size: 40 }] },
  ] });
  // 新机台单件报告但未经检验：不能进配对池
  ingestMachineEvent(store, { id: 'px1', kind: 'piece', unit: 'M9', boot: 'b9', piece: 'px1', started: 1, dropped: 2, design: 'deer-a', dye: 'D7', basket: 'B-PX' });

  const delivery = store.state.deliveries.D1;
  const matching = matchAvailable(store.state, delivery);
  assert.equal(matching.pairs.length, 1);
  assert.deepEqual(matching.pairs[0], {
    leftItemId: 'u:B-L1:1', rightItemId: 'u:B-R1:1', design: 'deer-a', dye: 'D7', size: 39, evidence: ['I-L1', 'I-R1'],
  });
  const leftoverIds = matching.leftover.map((l) => l.itemId);
  const incompatibleIds = matching.incompatible.map((l) => l.itemId);
  assert.ok(incompatibleIds.includes('u:B-L2:1'), '版型不一致实物进入 incompatible 清单');
  assert.ok(incompatibleIds.includes('u:B-R2:1'), '染批不在指定 D7 进入 incompatible 清单');
  assert.ok(incompatibleIds.includes('u:B-L3:1'), '尺码不一致进入 incompatible 清单');
  assert.equal(leftoverIds.length, 0);
  assert.ok(!Object.values(store.state.items).some((i) => i.id === 'p:px1' && i.status === 'confirmed'));
});

test('sameDye=false 时不同染批可配对；same-pair 模式要求一对同染批且染批已知', (t) => {
  const { store, cleanup } = freshStore();
  t.after(cleanup);
  ops.createOrder(store, { id: 'O2', design: 'deer-c', size: 39, sameDye: false, firstPairs: 1, deliveryId: 'D2' });
  ops.submitInspection(store, { at: 1, records: [
    { id: 'I-A', basket: 'BA', pieces: [{ ref: '1', side: 'L', design: 'deer-c', dye: 'D4', size: 39 }] },
    { id: 'I-B', basket: 'BB', pieces: [{ ref: '1', side: 'R', design: 'deer-c', dye: 'D9', size: 39 }] },
  ] });
  assert.equal(matchAvailable(store.state, store.state.deliveries.D2).pairs.length, 1);

  const store2 = freshStore();
  t.after(store2.cleanup);
  ops.createOrder(store2.store, { id: 'O3', design: 'deer-c', size: 39, sameDye: true, firstPairs: 1, deliveryId: 'D3' });
  ops.submitInspection(store2.store, { at: 1, records: [
    { id: 'I-C', basket: 'BC', pieces: [{ ref: '1', side: 'L', design: 'deer-c', dye: 'D4', size: 39 }] },
    { id: 'I-D', basket: 'BD', pieces: [{ ref: '1', side: 'R', design: 'deer-c', dye: 'D6', size: 39 }] },
  ] });
  assert.equal(matchAvailable(store2.store.state, store2.store.state.deliveries.D3).pairs.length, 0);
});

test('装箱状态机：未检验/错配拒绝；封箱后可换侧；交运后不可改但可登记明确去向处置', (t) => {
  const { store, cleanup } = freshStore();
  t.after(cleanup);
  ops.createOrder(store, { id: 'O4', design: 'deer-d', size: 39, sameDye: true, dyeLot: 'D7', firstPairs: 2, deliveryId: 'D4' });
  ops.submitInspection(store, { at: 1, records: [
    { id: 'I-L', basket: 'BL', pieces: [{ ref: '1', side: 'L', design: 'deer-d', dye: 'D7', size: 39 }] },
    { id: 'I-R', basket: 'BR', pieces: [{ ref: '1', side: 'R', design: 'deer-d', dye: 'D7', size: 39 }] },
    { id: 'I-L2', basket: 'BL2', pieces: [{ ref: '1', side: 'L', design: 'deer-d', dye: 'D7', size: 39 }] },
  ] });

  // 未检验实物不能装箱
  ingestMachineEvent(store, { id: 'px9', kind: 'piece', unit: 'MX', boot: 'bx', piece: 'px9', dropped: 5, design: 'deer-d', dye: 'D7', basket: 'BP' });
  assert.throws(() => ops.packBox(store, { deliveryId: 'D4', pairs: [{ leftItemId: 'p:px9', rightItemId: 'u:BR:1' }] }), /尚未经检验/);

  const box = ops.packBox(store, { boxId: 'BX1', deliveryId: 'D4', at: 2, pairs: [{ leftItemId: 'u:BL:1', rightItemId: 'u:BR:1' }] });
  assert.equal(box.state, 'packed');
  assert.equal(store.state.items['u:BL:1'].boxId, 'BX1');
  // 同一实物不能再进别的箱
  assert.throws(() => ops.packBox(store, { boxId: 'BX2', deliveryId: 'D4', pairs: [{ leftItemId: 'u:BL:1', rightItemId: 'u:BR:1' }] }), /已在箱/);

  ops.sealBox(store, { boxId: 'BX1', at: 3 });
  // 复检把左件染批更正为 D5 -> 核对报告要求换侧
  ops.submitInspection(store, { at: 4, records: [{ id: 'I-CORR', basket: 'BL', corrections: [{ itemId: 'u:BL:1', dye: 'D5', reason: '混纱' }] }] });
  const report = reconcileDelivery(store.state, 'D4');
  assert.ok(report.swapRequired.some((s) => s.boxId === 'BX1'));
  // 换入合格的第二只 L
  const swapped = ops.swapBoxSide(store, {
    boxId: 'BX1', side: 'L', outItemId: 'u:BL:1', inItemId: 'u:BL2:1', at: 5,
    reason: '染批不符', disposition: { type: 'quarantine', destination: '混纱待判区' },
  });
  assert.equal(swapped.pairs[0].leftItemId, 'u:BL2:1');
  assert.equal(store.state.items['u:BL:1'].status, 'quarantined');
  assert.equal(reconcileDelivery(store.state, 'D4').swapRequired.length, 0);

  ops.shipBox(store, { boxId: 'BX1', at: 6, destination: '一号仓', transportRef: 'T1' });
  assert.throws(() => ops.swapBoxSide(store, {
    boxId: 'BX1', side: 'L', outItemId: 'u:BL2:1', inItemId: 'u:BL:1',
    disposition: { type: 'quarantine', destination: 'x' },
  }), /已交运/);
  const disp = ops.disposeBoxItem(store, { boxId: 'BX1', itemId: 'u:BL2:1', type: 'return', destination: '供应商返厂点', reason: '客商退回一只' });
  assert.equal(disp.destination, '供应商返厂点');
  const trace = traceBox(store.state, 'BX1');
  assert.equal(trace.box.state, 'shipped');
  assert.equal(trace.box.dispositions.length, 1);
  assert.ok(trace.pairTraces[0].left.inspectionRecords.some((r) => r.id === 'I-L2'));
});

test('纱卷占用互斥：同一卷不能同时占用给两个目标，释放后可再用', (t) => {
  const { store, cleanup } = freshStore();
  t.after(cleanup);
  ops.registerYarnLot(store, { id: 'D7', dye: 'D7', capacitySides: 1 });
  const a = ops.allocateYarn(store, { id: 'AL1', rollId: 'D7', targetType: 'box', targetId: 'box-O', at: 1 });
  assert.equal(a.status, 'reserved');
  assert.throws(() => ops.allocateYarn(store, { id: 'AL2', rollId: 'D7', targetType: 'box', targetId: 'box-N', at: 2 }), /已被/);
  ops.releaseYarnAllocation(store, { allocationId: 'AL1', at: 3 });
  const b = ops.allocateYarn(store, { id: 'AL2', rollId: 'D7', targetType: 'box', targetId: 'box-N', at: 4 });
  assert.equal(b.status, 'reserved');
  assert.equal(store.state.yarnLots.D7.status, 'reserved');
});

test('移产可行性核对：款式/侧别/染批/纱占用阻断与对侧短缺警告', (t) => {
  const { store, cleanup } = freshStore();
  t.after(cleanup);
  ops.registerMachine(store, { id: 'MOLD', kind: 'counter', side: 'R' });
  ops.registerMachine(store, { id: 'MSPARE', kind: 'counter', side: 'R' });
  ops.createOrder(store, { id: 'OZ', design: 'deer-z', size: 39, sameDye: true, dyeLot: 'D7', firstPairs: 1, deliveryId: 'DZ' });
  // 目标机实际生效 deer-old / D6（配置读数之外有检验证据）
  ingestMachineEvent(store, { id: 'c1', kind: 'configured', unit: 'MSPARE', boot: 'b', counter: 0, design: 'deer-old', at: 1 });
  ingestMachineEvent(store, { id: 'y1', kind: 'yarn-read', unit: 'MSPARE', boot: 'b', dye: 'D6', at: 1 });
  ingestMachineEvent(store, { id: 'd1', kind: 'drop', unit: 'MSPARE', boot: 'b', counter: 1, basket: 'BZ' });
  ops.submitInspection(store, { at: 2, records: [{ id: 'IZ', basket: 'BZ', pieces: [{ ref: '1', side: 'R', design: 'deer-old', dye: 'D6', size: 39 }] }] });
  ops.registerYarnLot(store, { id: 'D7', dye: 'D7' });

  const blocked = evaluateMove(store.state, { orderId: 'OZ', deliveryId: 'DZ', fromMachineId: 'MOLD', toMachineId: 'MSPARE', side: 'R', qty: 1 });
  assert.equal(blocked.ok, false);
  const codes = blocked.blockers.map((b) => b.code);
  assert.ok(codes.includes('design-mismatch'));
  assert.ok(codes.includes('dye-lot-mismatch'));

  // 侧别不匹配
  const sideBad = evaluateMove(store.state, { orderId: 'OZ', deliveryId: 'DZ', toMachineId: 'MSPARE', side: 'L', qty: 1 });
  assert.ok(sideBad.blockers.some((b) => b.code === 'side-mismatch'));
  // 未登记机台
  const unknown = evaluateMove(store.state, { orderId: 'OZ', deliveryId: 'DZ', toMachineId: 'NOPE', side: 'R' });
  assert.ok(unknown.blockers.some((b) => b.code === 'unknown-target'));

  // 可行路径：目标款式染批一致，且对侧已就绪
  ops.registerMachine(store, { id: 'MOK', kind: 'piece', side: 'R' });
  ingestMachineEvent(store, { id: 'c2', kind: 'configured', unit: 'MOK', boot: 'b2', counter: 0, design: 'deer-z', at: 1 });
  ops.submitInspection(store, { at: 2, records: [
    { id: 'I-LZ', basket: 'BLZ', pieces: [{ ref: '1', side: 'L', design: 'deer-z', dye: 'D7', size: 39 }] },
    { id: 'I-RZ', basket: 'BRZ', pieces: [{ ref: '1', side: 'R', design: 'deer-z', dye: 'D7', size: 39 }] },
  ] });
  const ok = evaluateMove(store.state, { orderId: 'OZ', deliveryId: 'DZ', toMachineId: 'MOK', side: 'R', qty: 1 });
  assert.equal(ok.ok, true, JSON.stringify(ok.blockers));
});

test('账本重放：新 Store 实例从 ledger.jsonl 完整恢复', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'knit-reload-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store1 = new Store(dir);
  ops.createOrder(store1, { id: 'O-RL', design: 'd', size: 39, firstPairs: 1 });
  ops.registerMachine(store1, { id: 'M1', kind: 'piece', side: 'L' });
  const store2 = new Store(dir);
  assert.equal(store2.state.orders['O-RL'].design, 'd');
  assert.equal(store2.state.machines['M1'].kind, 'piece');
  assert.ok(store2.events.length >= 2);
});
