import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHandoverBranch } from '../src/scenario/handover.mjs';
import * as ops from '../src/domain/operations.mjs';
import { reconcileDelivery, traceBox } from '../src/domain/selectors.mjs';

const doc = JSON.parse(readFileSync(new URL('../handover-scenario.json', import.meta.url), 'utf8'));

function tempDir(name) {
  return mkdtempSync(join(tmpdir(), `knit-ho-${name}-`));
}

test('分支 A：D7 保留给旧单并移产备用机 -> box-O 按时交出，box-N 接受补做', (t) => {
  const dir = tempDir('A');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runHandoverBranch({ doc, branch: 'A', dir });

  assert.deepEqual(r.result.shippedBoxes, ['box-O']);
  assert.equal(r.result.boxStates['box-N'], 'planned');
  const boxO = r.store.state.boxes['box-O'];
  assert.equal(boxO.state, 'shipped');
  assert.equal(boxO.pairs[0].leftItemId, 'u:B-OLD-LEFT:old-left-D7');
  assert.equal(boxO.pairs[0].rightItemId, 'u:B-SPARE-A:right-D7');
  assert.equal(boxO.pairs[0].dye, 'D7');
  assert.equal(boxO.destination, '旧订单交付去向（box-O 交出）');

  // 纱卷唯一占用且已领料
  assert.equal(r.result.allocations.length, 1);
  assert.equal(r.result.allocations[0].status, 'issued');
  assert.equal(r.result.yarnRoll.status, 'issued');
  assert.equal(r.store.state.boots['M-SPARE::boot-spare'].yarn.dye, 'D7');

  // 新单保留已就绪右侧、登记补做
  const dNew = r.store.state.deliveries['D-NEW'];
  assert.equal(dNew.status, 'makeup-accepted');
  assert.equal(dNew.makeupTasks[0].side, 'L');
  assert.equal(r.store.state.items['u:B-NEW-RIGHT:new-right-D7'].boxId, null);

  // 检验前后数量
  const before = r.phaseReports.find((p) => p.phase === 'before-inspection').old.counts;
  const after = r.phaseReports.find((p) => p.phase === 'after-inspection').old.counts;
  assert.equal(before.packableNow, 0);
  assert.equal(after.packableNow, 1);

  // 溯源链完整
  const trace = traceBox(r.store.state, 'box-O');
  assert.ok(trace.inspections.some((i) => i.id === 'INSP-A-RIGHT'));
  assert.equal(trace.yarnAllocations.length, 1);
  assert.ok(trace.moves.some((m) => m.id === 'MOVE-A'));

  // 原机旧尾事实没有变成可装箱实物
  assert.equal(r.store.state.boots['M-OLD::boot-old'].tail.status, 'started-not-dropped');
  assert.equal(Object.values(r.store.state.items).some((i) => i.machineId === 'M-OLD'), false);
});

test('分支 B：旧单延期等原机尾，D7 给新单备用机另开组 -> box-N 提前交出，旧尾补交后可续配', (t) => {
  const dir = tempDir('B');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runHandoverBranch({ doc, branch: 'B', dir });

  assert.deepEqual(r.result.shippedBoxes, ['box-N']);
  assert.equal(r.result.boxStates['box-O'], 'planned');
  const boxN = r.store.state.boxes['box-N'];
  assert.equal(boxN.pairs[0].leftItemId, 'u:B-SPARE-B:left-D7');
  assert.equal(boxN.pairs[0].rightItemId, 'u:B-NEW-RIGHT:new-right-D7');
  assert.equal(boxN.pairs[0].design, 'deer-festive-v2');

  const dOld = r.store.state.deliveries['D-OLD'];
  assert.equal(dOld.status, 'delayed');
  assert.equal(dOld.waitingTail.boot, 'boot-old');
  assert.ok(r.result.inspectionRequests.includes('IR-OLD-TAIL'));

  // D7 只占用给新单
  assert.equal(r.result.allocations.length, 1);
  assert.equal(r.result.allocations[0].target, 'move:MOVE-B');
  assert.equal(r.store.state.allocations['AL-D7-OLD'], undefined);

  const before = r.phaseReports.find((p) => p.phase === 'before-inspection').new.counts;
  const after = r.phaseReports.find((p) => p.phase === 'after-inspection').new.counts;
  assert.equal(before.packableNow, 0);
  assert.equal(after.packableNow, 1);

  // 决策当刻的区分：旧单只能等尾（0 可装），新单检验后可装
  const decision = r.phaseReports.find((p) => p.phase === 'after-decision');
  assert.equal(decision.old.status, 'delayed');
  assert.equal(decision.old.counts.packableNow, 0);

  // 检验分次补交旧尾证据 -> 旧单立即能与已就绪左侧配对，并可实际装箱交运
  ops.submitInspection(r.store, { at: 28, source: 'inspection', records: [{
    id: 'INSP-B-TAIL', basket: 'B-OLD-TAIL', machineId: 'M-OLD', bootId: 'boot-old', at: 28,
    pieces: [{ ref: 'tail-right-D7', side: 'R', design: 'deer-classic', dye: 'D7', size: 39 }],
  }] });
  const later = reconcileDelivery(r.store.state, 'D-OLD');
  assert.equal(later.counts.packableNow, 1);
  ops.packBox(r.store, { boxId: 'box-O', deliveryId: 'D-OLD', at: 29, pairs: [{
    leftItemId: 'u:B-OLD-LEFT:old-left-D7', rightItemId: 'u:B-OLD-TAIL:tail-right-D7',
  }] });
  ops.sealBox(r.store, { boxId: 'box-O', at: 29 });
  ops.shipBox(r.store, { boxId: 'box-O', at: 30, destination: '旧单续交付', transportRef: 'TRK-OLD-TAIL' });
  assert.equal(r.store.state.boxes['box-O'].state, 'shipped');
  const trace = traceBox(r.store.state, 'box-O');
  assert.ok(trace.inspections.some((i) => i.id === 'INSP-B-TAIL'));
});

test('两个分支使用独立数据目录，重放互不污染；重复回放 reset 后结果一致', (t) => {
  const dirA = tempDir('isoA');
  const dirB = tempDir('isoB');
  t.after(() => { rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); });
  const a1 = runHandoverBranch({ doc, branch: 'A', dir: dirA });
  const b1 = runHandoverBranch({ doc, branch: 'B', dir: dirB });
  assert.ok(a1.store.state.boxes['box-O'].state === 'shipped');
  assert.ok(b1.store.state.boxes['box-N'].state === 'shipped');
  assert.equal(a1.store.state.boxes['box-N'].state, 'planned');
  assert.equal(b1.store.state.boxes['box-O'].state, 'planned');
  // 同一目录再回放（reset）不产生重复箱/重复纱占用
  const a2 = runHandoverBranch({ doc, branch: 'A', dir: dirA, reset: true });
  assert.equal(Object.keys(a2.store.state.boxes).length, 2);
  assert.equal(Object.keys(a2.store.state.allocations).length, 1);
  assert.equal(a2.result.shippedBoxes.length, 1);
});
