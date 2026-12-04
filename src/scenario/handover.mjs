// handover-scenario.json 回放器。
// before 是共用前序；branches[0]/branches[1] 是两组互斥后续（A：D7 给旧单移产；
// B：旧单延期等尾、D7 给早交新单在备用机另开配对组）。每次回放使用独立数据目录，
// 与 inputs.json 的现场历史分开。脚本事件被映射为同一套领域办理动作，而不是直接写结论。

import { rmSync } from 'node:fs';
import { Store } from '../domain/store.mjs';
import * as ops from '../domain/operations.mjs';
import { reconcileDelivery, reconcileAll } from '../domain/selectors.mjs';

const SIZE = 39;
const BRANCH_NAMES = { A: 0, B: 1 };

export function branchIndex(branch) {
  if (typeof branch === 'number') return branch;
  const key = String(branch).toUpperCase();
  if (key === 'A' || key === '0') return 0;
  if (key === 'B' || key === '1') return 1;
  throw new Error(`未知分支：${branch}（应为 A 或 B）`);
}

export async function loadScenarioDoc(path = new URL('../../handover-scenario.json', import.meta.url)) {
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(await readFile(path, 'utf8'));
}

export function runHandoverBranch(options) {
  const { doc, branch = 'A', dir, reset = true } = options;
  if (!doc) throw new Error('需要 handover-scenario 文档');
  if (!dir) throw new Error('需要独立数据目录 dir');
  if (reset) rmSync(dir, { recursive: true, force: true });
  const store = new Store(dir);
  const c = doc.contracts;
  const bi = branchIndex(branch);
  const branchEvents = doc.branches[bi];
  const branchLabel = bi === 0 ? 'A（reserved-for-old：D7 先保旧单，旧单移产备用机）' : 'B（delayed-approved：旧单等原机尾，备用机给新单另开配对组）';

  const steps = [];
  const phaseReports = [];
  const snap = (phase, at) => {
    const report = {
      phase, at,
      old: reconcileDelivery(store.state, 'D-OLD'),
      new: reconcileDelivery(store.state, 'D-NEW'),
      all: reconcileAll(store.state),
    };
    phaseReports.push(report);
    return report;
  };
  const step = (event, mapped, extra = {}) => {
    steps.push({ at: event.at, kind: event.kind, object: event.object ?? null, subject: event.subject ?? null, mapped, ...extra });
  };

  // ---------- 共用前序的实体种子（来自 contracts 的实物现状） ----------
  const spareSide = bi === 0 ? 'R' : 'L'; // A：备用机补旧单右侧；B：备用机补新单左侧
  ops.registerMachine(store, { id: 'M-OLD', kind: 'counter', side: 'R', name: '原机（针筒可能有旧款尾段）' });
  ops.registerMachine(store, { id: 'M-SPARE', kind: 'counter', side: spareSide, name: `备用机（接${spareSide}侧，boot 独立计数）` });

  ops.createOrder(store, {
    id: 'O-OLD', name: '续做旧订单（承诺箱 box-O）', design: 'deer-classic', size: SIZE,
    sameDye: true, dyeLot: c.dyeLot, firstPairs: 1, requiredPairs: 1,
    deliveryId: 'D-OLD', deadlineAt: c.old.latestAt,
  });
  ops.createOrder(store, {
    id: 'O-NEW', name: '同色档早交订单（承诺箱 box-N，改版已确认）', design: 'deer-festive-v2', size: SIZE,
    sameDye: true, dyeLot: c.dyeLot, firstPairs: 1, requiredPairs: 1,
    deliveryId: 'D-NEW', deadlineAt: c.new.latestAt,
  });

  store.commit('box.planned', {
    box: { id: c.old.box, deliveryId: 'D-OLD', state: 'planned', pairs: [], swaps: [], dispositions: [], basis: [{ type: 'contract', ...c.old }], history: [], createdSeq: 1 },
  }, { at: 20 });
  store.commit('box.planned', {
    box: { id: c.new.box, deliveryId: 'D-NEW', state: 'planned', pairs: [], swaps: [], dispositions: [], basis: [{ type: 'contract', ...c.new }], history: [], createdSeq: 2 },
  }, { at: 20 });

  // 合同载明的两侧已检验就绪实物（leftReady / rightReady）
  ops.submitInspection(store, {
    at: 20, source: 'contract-seed',
    records: [
      { id: 'SEED-I-OLD-L', basket: 'B-OLD-LEFT', at: 20, note: `contracts.old.leftReady=${c.old.leftReady}`, pieces: [{ ref: 'old-left-D7', label: 'box-O 已就绪左侧', side: 'L', design: 'deer-classic', dye: c.dyeLot, size: SIZE }] },
      { id: 'SEED-I-NEW-R', basket: 'B-NEW-RIGHT', at: 20, note: `contracts.new.rightReady=${c.new.rightReady}`, pieces: [{ ref: 'new-right-D7', label: 'box-N 已就绪右侧', side: 'R', design: 'deer-festive-v2', dye: c.dyeLot, size: SIZE }] },
    ],
  });
  ops.reserveItem(store, { itemId: 'u:B-OLD-LEFT:old-left-D7', boxId: c.old.box, at: 20 });
  ops.reserveItem(store, { itemId: 'u:B-NEW-RIGHT:new-right-D7', boxId: c.new.box, at: 20 });

  // ---------- 回放 before ----------
  for (const ev of doc.before ?? []) {
    switch (ev.kind) {
      case 'old-machine-has-tail':
        store.commit('machine.cylinder-tail', {
          machineId: 'M-OLD', boot: 'boot-old', design: 'deer-classic', count: null,
          note: '原机针筒内已有几只开始编织、尚未落筐的旧款；命令签收不能证明清空', at: ev.at, eventId: ev.kind,
        }, { at: ev.at });
        step(ev, 'machine.cylinder-tail');
        break;
      case 'yarn-sealed-received':
        ops.registerYarnLot(store, {
          id: c.dyeLot, dye: c.dyeLot, at: ev.at, spareYarnPairs: c.spareYarnPairs, capacitySides: 1,
          note: `同一卷经确认色纱（spareYarnPairs=${c.spareYarnPairs}）；本次现场只够完成一侧，实物领料后才进入排产`,
          compatibleOrders: ['O-OLD', 'O-NEW'],
        });
        step(ev, 'yarn.registered');
        break;
      case 'spare-fits-both-orders':
        ops.recordFact(store, { kind: 'spare-fits-both-orders', at: ev.at, object: ev.object, subject: ev.subject, detail: 'D7 同色档同时满足两张交付，但物理纱卷同一时刻只能领料给一组' });
        step(ev, 'fact.recorded');
        break;
      case 'new-order-change-confirmed':
        ops.receiveRevisionRequest(store, { id: 'REV-NEW-CHANGE', orderId: 'O-NEW', from: 'deer-festive', to: 'deer-festive-v2', scope: 'current', at: ev.at, requestRef: ev.kind });
        ops.confirmRevision(store, { revisionId: 'REV-NEW-CHANGE', deliveryId: 'D-NEW', requiredPairs: 1, at: ev.at });
        step(ev, 'revision.confirmed');
        break;
      default:
        ops.recordFact(store, { kind: ev.kind, at: ev.at, object: ev.object ?? null, subject: ev.subject ?? null });
        step(ev, 'fact.recorded');
    }
  }

  // ---------- 回放所选分支 ----------
  for (const ev of branchEvents) {
    handleBranchEvent(store, ev, bi, { c, step, snap });
  }

  const finalReport = snap('final', store.state.clock);
  const result = buildResult(store, bi, branchLabel, phaseReports);
  return { doc, branch: String.fromCharCode(65 + bi), branchLabel, dir, store, steps, phaseReports, result };
}

function handleBranchEvent(store, ev, bi, ctx) {
  const { c, step, snap } = ctx;
  const D7 = c.dyeLot;

  if (bi === 0) {
    // ===== 分支 A：reserved-for-old =====
    switch (ev.kind) {
      case 'reserved-for-old': {
        ops.applyMove(store, {
          id: 'MOVE-A', kind: 'transfer', orderId: 'O-OLD', deliveryId: 'D-OLD',
          fromMachineId: 'M-OLD', toMachineId: 'M-SPARE', side: 'R', qty: 1, at: ev.at,
          reason: '同色档交付承诺仍有效；D7 卷保留给现有旧订单，把确定可补齐的右侧移到备用机；原机旧尾另候检验',
        });
        ops.allocateYarn(store, { id: 'AL-D7-OLD', rollId: D7, targetType: 'move', targetId: 'MOVE-A', orderId: 'O-OLD', moveId: 'MOVE-A', at: ev.at, reason: 'reserved-for-old' });
        ops.approveMove(store, { moveId: 'MOVE-A', at: ev.at, commandId: 'CMD-A-23', boot: 'boot-spare' });
        ops.ackMove(store, { moveId: 'MOVE-A', boot: 'boot-spare', eventId: 'ACK-A-23', at: ev.at });
        step(ev, 'move+allocation+ack');
        snap('after-decision', ev.at);
        break;
      }
      case 'actual-yarn-loaded': {
        ops.issueYarn(store, { allocationId: 'AL-D7-OLD', machineId: 'M-SPARE', boot: 'boot-spare', at: ev.at, yarnReadEventId: 'YARN-A-24' });
        store.commit('move.updated', { moveId: 'MOVE-A', patch: { status: 'in-production' } }, { at: ev.at });
        step(ev, 'yarn.issued + machine.yarn-read');
        snap('before-inspection', ev.at);
        break;
      }
      case 'piece-inspected': {
        ops.submitInspection(store, {
          at: ev.at, source: 'inspection',
          records: [{ id: 'INSP-A-RIGHT', basket: 'B-SPARE-A', machineId: 'M-SPARE', bootId: 'boot-spare', at: ev.at, note: '备用机补齐的旧单右侧 D7 经检验确认', pieces: [{ ref: 'right-D7', label: 'right-D7', side: 'R', design: 'deer-classic', dye: D7, size: SIZE }] }],
        });
        ops.completeMove(store, { moveId: 'MOVE-A', at: ev.at });
        step(ev, 'inspection.submitted + move.done');
        snap('after-inspection', ev.at);
        break;
      }
      case 'box-handed-out': {
        ops.packBox(store, { boxId: c.old.box, deliveryId: 'D-OLD', at: ev.at, pairs: [{ leftItemId: 'u:B-OLD-LEFT:old-left-D7', rightItemId: 'u:B-SPARE-A:right-D7' }] });
        ops.sealBox(store, { boxId: c.old.box, at: ev.at });
        ops.shipBox(store, { boxId: c.old.box, at: ev.at, destination: '旧订单交付去向（box-O 交出）', transportRef: 'HANDOUT-O-26' });
        step(ev, 'box packed+sealed+shipped');
        snap('box-shipped', ev.at);
        break;
      }
      case 'makeup-slot-accepted': {
        ops.negotiateCommitment(store, {
          deliveryId: 'D-NEW', boxId: c.new.box, action: 'accept-makeup', at: ev.at,
          note: 'D7 同一卷已领料用于 box-O；box-N 已检右侧保留，缺失左侧接受补做槽位',
          makeupTasks: [{ id: 'MK-NEW-L', side: 'L', carryItemId: 'u:B-NEW-RIGHT:new-right-D7', qty: 1, reason: '备用 D7 纱只够完成一侧且占用不可同时生效' }],
        });
        step(ev, 'commitment.negotiated(accept-makeup)');
        snap('final', ev.at);
        break;
      }
      default:
        ops.recordFact(store, { kind: ev.kind, at: ev.at, object: ev.object ?? null, subject: ev.subject ?? null });
        step(ev, 'fact.recorded');
    }
    return;
  }

  // ===== 分支 B：delayed-approved =====
  switch (ev.kind) {
    case 'delayed-approved': {
      ops.negotiateCommitment(store, {
        deliveryId: 'D-OLD', boxId: c.old.box, action: 'delay-approved', at: ev.at,
        newStatus: 'delayed', note: '旧单协商延期：其缺失右侧只能等 M-OLD/boot-old 已开工旧款尾数的检验确认；D7 卷不占用给旧单',
        waitingTail: { machineId: 'M-OLD', boot: 'boot-old', design: 'deer-classic', dye: D7, raisedAt: 21 },
      });
      step(ev, 'commitment.negotiated(delay)');
      snap('after-decision', ev.at);
      break;
    }
    case 'actual-yarn-loaded': {
      ops.applyMove(store, {
        id: 'MOVE-B', kind: 'open-group', orderId: 'O-NEW', deliveryId: 'D-NEW',
        fromMachineId: null, toMachineId: 'M-SPARE', side: 'L', qty: 1, at: ev.at,
        reason: '同色档新单在备用机另开一组配对：已检右侧就绪，D7 新纱只够补左侧',
      });
      ops.allocateYarn(store, { id: 'AL-D7-NEW', rollId: D7, targetType: 'move', targetId: 'MOVE-B', orderId: 'O-NEW', moveId: 'MOVE-B', at: ev.at, reason: 'delayed-approved 释放旧单占用可能后，D7 实际领料给新单' });
      ops.approveMove(store, { moveId: 'MOVE-B', at: ev.at, commandId: 'CMD-B-24', boot: 'boot-spare' });
      ops.ackMove(store, { moveId: 'MOVE-B', boot: 'boot-spare', eventId: 'ACK-B-24', at: ev.at });
      ops.issueYarn(store, { allocationId: 'AL-D7-NEW', machineId: 'M-SPARE', boot: 'boot-spare', at: ev.at, yarnReadEventId: 'YARN-B-24' });
      store.commit('move.updated', { moveId: 'MOVE-B', patch: { status: 'in-production' } }, { at: ev.at });
      step(ev, 'open-group move + yarn allocated/issued');
      snap('before-inspection', ev.at);
      break;
    }
    case 'piece-inspected': {
      ops.submitInspection(store, {
        at: ev.at, source: 'inspection',
        records: [{ id: 'INSP-B-LEFT', basket: 'B-SPARE-B', machineId: 'M-SPARE', bootId: 'boot-spare', at: ev.at, note: '备用机为新单补齐的左侧 D7 经检验确认', pieces: [{ ref: 'left-D7', label: 'left-D7', side: 'L', design: 'deer-festive-v2', dye: D7, size: SIZE }] }],
      });
      ops.completeMove(store, { moveId: 'MOVE-B', at: ev.at });
      step(ev, 'inspection.submitted + move.done');
      snap('after-inspection', ev.at);
      break;
    }
    case 'box-handed-out': {
      ops.packBox(store, { boxId: c.new.box, deliveryId: 'D-NEW', at: ev.at, pairs: [{ leftItemId: 'u:B-SPARE-B:left-D7', rightItemId: 'u:B-NEW-RIGHT:new-right-D7' }] });
      ops.sealBox(store, { boxId: c.new.box, at: ev.at });
      ops.shipBox(store, { boxId: c.new.box, at: ev.at, destination: '新订单交付去向（box-N 交出，早于 latestAt=27）', transportRef: 'HANDOUT-N-26' });
      step(ev, 'box packed+sealed+shipped');
      snap('box-shipped', ev.at);
      break;
    }
    case 'inspect-old-tail-asked': {
      ops.requestInspection(store, {
        id: 'IR-OLD-TAIL', subject: 'M-OLD/boot-old 针筒内旧款尾数（deer-classic/D7 待证）',
        machineId: 'M-OLD', bootId: 'boot-old', boxId: c.old.box, deliveryId: 'D-OLD', at: ev.at,
        reason: '请检验员按筐和实物确认旧尾款式与染批；确认后才能与已就绪 old-left-D7 配对',
      });
      ops.recordFact(store, { kind: 'inspect-old-tail-asked', at: ev.at, object: ev.object ?? 'old', subject: ev.subject ?? c.old.box });
      step(ev, 'inspection.requested');
      snap('final', ev.at);
      break;
    }
    default:
      ops.recordFact(store, { kind: ev.kind, at: ev.at, object: ev.object ?? null, subject: ev.subject ?? null });
      step(ev, 'fact.recorded');
  }
}

function buildResult(store, bi, branchLabel, phaseReports) {
  const boxes = Object.values(store.state.boxes);
  const shipped = boxes.filter((b) => b.state === 'shipped').map((b) => b.id);
  const allocations = Object.values(store.state.allocations);
  const roll = Object.values(store.state.yarnLots)[0] ?? null;
  return {
    branchLabel,
    shippedBoxes: shipped,
    boxStates: Object.fromEntries(boxes.map((b) => [b.id, b.state])),
    yarnRoll: roll ? { id: roll.id, dye: roll.dye, status: roll.status, activeAllocationId: roll.activeAllocationId } : null,
    allocations: allocations.map((a) => ({ id: a.id, rollId: a.rollId, target: `${a.targetType}:${a.targetId}`, status: a.status })),
    moves: Object.values(store.state.moves).map((m) => ({ id: m.id, orderId: m.orderId, side: m.side, from: m.fromMachineId, to: m.toMachineId, status: m.status, feasible: m.feasibility.ok, blockers: m.feasibility.blockers.map((b) => b.code) })),
    inspectionRequests: Object.keys(store.state.inspectionRequests),
    negotiations: store.state.negotiations.map((n) => ({ deliveryId: n.deliveryId, action: n.action, at: n.at })),
    phaseReports: phaseReports.map((r) => ({
      phase: r.phase, at: r.at,
      old: compactCounts(r.old),
      new: compactCounts(r.new),
    })),
    finalReconcile: reconcileAll(store.state),
  };
}

function compactCounts(r) {
  if (!r) return null;
  return {
    status: r.status,
    design: r.design,
    dyeLot: r.dyeLot,
    requiredPairs: r.requiredPairs,
    counts: r.counts,
    nextPacking: r.nextPacking.map((p) => ({ left: p.leftItemId, right: p.rightItemId, dye: p.dye })),
    swapRequired: r.swapRequired.length,
  };
}

/** 两个分支分别在独立目录回放（演示脚本与测试共用）。 */
export function runBothBranches({ baseDir, doc } = {}) {
  return {
    A: runHandoverBranch({ doc, branch: 'A', dir: `${baseDir}/handover-A` }),
    B: runHandoverBranch({ doc, branch: 'B', dir: `${baseDir}/handover-B` }),
  };
}
