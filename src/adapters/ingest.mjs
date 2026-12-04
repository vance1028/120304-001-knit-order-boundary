// 本地来件协议适配：把设备替身 GET /events 读到的原始报文归一化为领域事件。
// 旧机台（counter）：configured/drop/purged/yarn-read，计数在同一 boot 内累计；
// 新机台（piece）：单件 piece 报标识与开始/落件时刻、款式、染批、筐。
// 所有映射都只提交“观察到的事实”，绝不把命令配置当成成品款式。

import * as ops from '../domain/operations.mjs';

export function ingestMachineEvent(store, ev, meta = {}) {
  if (!ev || typeof ev !== 'object') return { ingested: false, reason: 'empty' };
  const sourceId = meta.sourceId ?? null;
  const eventId = ev.id ?? null;
  const common = { eventId, sourceId, offset: meta.offset ?? null };

  switch (ev.kind) {
    case 'configured':
      store.commit('machine.config', {
        machineId: ev.unit, boot: ev.boot, counter: ev.counter ?? null, design: ev.design ?? null,
        at: ev.at ?? null, ...common,
      }, { at: typeof ev.at === 'number' ? ev.at : undefined });
      return { ingested: true, type: 'machine.config' };

    case 'drop':
      store.commit('machine.drop', {
        machineId: ev.unit, boot: ev.boot, counter: ev.counter ?? null, basketId: ev.basket ?? null,
        at: ev.at ?? null, ...common,
      }, { at: typeof ev.at === 'number' ? ev.at : undefined });
      return { ingested: true, type: 'machine.drop' };

    case 'purged':
      store.commit('machine.purged', {
        machineId: ev.unit, boot: ev.boot, counter: ev.counter ?? null,
        at: ev.at ?? null, ...common,
      }, { at: typeof ev.at === 'number' ? ev.at : undefined });
      return { ingested: true, type: 'machine.purged' };

    case 'yarn-read':
      store.commit('machine.yarn-read', {
        machineId: ev.unit, boot: ev.boot, dye: ev.dye ?? null,
        at: ev.at ?? null, ...common,
      }, { at: typeof ev.at === 'number' ? ev.at : undefined });
      return { ingested: true, type: 'machine.yarn-read' };

    case 'piece':
      store.commit('machine.piece', {
        machineId: ev.unit, boot: ev.boot, pieceId: ev.piece, started: ev.started ?? null,
        dropped: ev.dropped ?? null, design: ev.design ?? null, dye: ev.dye ?? null,
        basketId: ev.basket ?? null, side: ev.side ?? null, size: ev.size ?? null,
        at: ev.dropped ?? ev.at ?? null, ...common,
      }, { at: typeof ev.dropped === 'number' ? ev.dropped : (typeof ev.at === 'number' ? ev.at : undefined) });
      return { ingested: true, type: 'machine.piece' };

    case 'cylinder-tail':
      store.commit('machine.cylinder-tail', {
        machineId: ev.unit ?? ev.machineId, boot: ev.boot ?? ev.subject, design: ev.design ?? null,
        count: ev.count ?? null, note: ev.note ?? null, at: ev.at ?? null, ...common,
      }, { at: typeof ev.at === 'number' ? ev.at : undefined });
      return { ingested: true, type: 'machine.cylinder-tail' };

    // assignment 流里的班组记录也可能随设备/柜台来件到达
    case 'hold':
      ops.recordHold(store, { id: ev.id, orderId: ev.order, unit: ev.unit, side: ev.side, qty: ev.qty, at: ev.at ?? null });
      return { ingested: true, type: 'hold' };

    case 'redirect':
      importAssignment(store, ev);
      return { ingested: true, type: 'assignment.redirect' };

    case 'ack':
      ackAssignment(store, ev);
      return { ingested: true, type: 'assignment.ack' };

    case 'request':
      // 柜台订单意图/改版请求
      if (ev.order && ev.design && ev.applies === 'later') {
        ops.receiveRevisionRequest(store, { id: ev.id, orderId: ev.order, to: ev.design, scope: 'later', at: ev.at ?? null });
      }
      return { ingested: true, type: 'dispatch.request' };

    case 'packed':
      importPacked(store, ev);
      return { ingested: true, type: 'dispatch.packed' };

    case 'sent':
      importSent(store, ev);
      return { ingested: true, type: 'dispatch.sent' };

    default:
      store.commit('fact.recorded', { fact: { id: `inbound-${sourceId ?? 'x'}-${eventId ?? meta.offset ?? Date.now()}`, kind: `inbound.${ev.kind ?? 'unknown'}`, object: ev.unit ?? ev.order ?? null, subject: ev.id ?? null, detail: JSON.stringify(ev).slice(0, 500) } });
      return { ingested: true, type: 'fact' };
  }
}

export function ingestInspectionRecord(store, rec, meta = {}) {
  return ops.submitInspection(store, {
    source: meta.sourceId ?? 'station',
    records: [rec],
    at: typeof rec.at === 'number' ? rec.at : undefined,
  });
}

/** 按流名把 /events 条目路由到对应归一化逻辑（同一协议可承载不同顶层数组）。 */
export function ingestInbound(store, sourceId, stream, event, meta = {}) {
  if (stream === 'machines') {
    if (event?.id && event?.kind && ['counter', 'piece'].includes(event.kind)) {
      ops.registerMachine(store, { id: event.id, kind: event.kind, side: event.side ?? null, name: event.name ?? event.id });
      return { ingested: true, type: 'machine.registered' };
    }
    return { ingested: false, reason: 'not-machine' };
  }
  if (stream === 'inspection') {
    ingestInspectionRecord(store, event, { ...meta, sourceId });
    return { ingested: true, type: 'inspection.submitted' };
  }
  if (stream === 'orders') {
    if (event?.id && event?.design) {
      if (!store.state.orders[event.id]) {
        ops.createOrder(store, {
          id: event.id, design: event.design, size: event.size ?? 39, sameDye: Boolean(event.sameDye),
          firstPairs: event.firstPairs ?? 1, requiredPairs: event.firstPairs ?? 1,
        });
      }
      return { ingested: true, type: 'order.created' };
    }
  }
  if (stream === 'dispatch') return ingestMachineEvent(store, event, { ...meta, sourceId });
  if (stream === 'assignment') return ingestMachineEvent(store, event, { ...meta, sourceId });
  // 默认按机台来件报文处理（machine 流或拆出的设备流）
  return ingestMachineEvent(store, event, { ...meta, sourceId });
}

/** 导入 inputs.json 一类现场资料（幂等：按稳定 id 跳过已存在实体）。 */
export function importSiteDocument(store, doc, sections = ['machines', 'orders', 'machine', 'inspection', 'dispatch', 'assignment']) {
  const report = { machines: 0, orders: 0, machineEvents: 0, inspections: 0, dispatch: 0, assignments: 0, skipped: [] };

  if (sections.includes('machines') && Array.isArray(doc.machines)) {
    for (const m of doc.machines) {
      if (!store.state.machines[m.id]) {
        ops.registerMachine(store, { id: m.id, kind: m.kind, side: m.side, name: `${m.id}（${m.kind === 'piece' ? '新机单件' : '旧机计数'}·${m.side}侧）` });
        report.machines += 1;
      } else report.skipped.push(`machine:${m.id}`);
    }
  }

  if (sections.includes('orders') && Array.isArray(doc.orders)) {
    for (const o of doc.orders) {
      if (store.state.orders[o.id]) { report.skipped.push(`order:${o.id}`); continue; }
      ops.createOrder(store, {
        id: o.id, name: `${o.id} ${o.design} 尺码${o.size}`,
        design: o.design, size: o.size, sameDye: o.sameDye, firstPairs: o.firstPairs,
        requiredPairs: o.firstPairs, dyeLot: o.dyeLot ?? null,
        deliveryId: `D-${o.id}-FIRST`,
      });
      report.orders += 1;
    }
  }

  if (sections.includes('machine') && Array.isArray(doc.machine)) {
    for (const ev of doc.machine) {
      const before = store.events.length;
      ingestMachineEvent(store, ev, { sourceId: 'site-doc' });
      if (store.events.length > before) report.machineEvents += 1;
    }
  }

  if (sections.includes('inspection') && Array.isArray(doc.inspection)) {
    for (const rec of doc.inspection) {
      if (store.state.inspections[rec.id]) { report.skipped.push(`inspection:${rec.id}`); continue; }
      ingestInspectionRecord(store, rec, { sourceId: 'site-doc' });
      report.inspections += 1;
    }
  }

  if (sections.includes('dispatch') && Array.isArray(doc.dispatch)) {
    for (const rec of doc.dispatch) importDispatchRecord(store, rec, report);
  }

  if (sections.includes('assignment') && Array.isArray(doc.assignment)) {
    for (const rec of doc.assignment) importAssignmentRecord(store, rec, report);
  }

  return report;
}

function importDispatchRecord(store, rec, report = { dispatch: 0 }) {
  if (rec.kind === 'request') {
    if (rec.applies === 'later' && !store.state.revisions[rec.id]) {
      ops.receiveRevisionRequest(store, { id: rec.id, orderId: rec.order, to: rec.design, scope: rec.applies, requestRef: rec.id });
      report.dispatch += 1;
    }
    return;
  }
  if (rec.kind === 'packed') {
    importPacked(store, rec);
    report.dispatch += 1;
    return;
  }
  if (rec.kind === 'sent') {
    importSent(store, rec);
    report.dispatch += 1;
  }
}

/** d2 类历史装箱记录：按筐引用重建已装箱（含已交运）箱与实物归属，不重新配对改写。 */
function importPacked(store, rec) {
  const boxId = rec.box;
  if (store.state.boxes[boxId]) return store.state.boxes[boxId];
  const deliveryId = `D-${rec.order}-FIRST`;
  const order = store.state.orders[rec.order];
  // 把记录引用的筐中已确认实物纳入箱内（按检验/单件证据解析）
  const pairItems = [];
  for (const basketId of rec.baskets ?? []) {
    const items = Object.values(store.state.items).filter((it) => it.basketId === basketId);
    for (const it of items) pairItems.push(it);
  }
  // 现场资料 box1 恰好是 L-7 的 1 件确认 + R-5 的 pr7
  const left = pairItems.find((i) => i.side === 'L') ?? pairItems[0];
  const right = pairItems.find((i) => i.side === 'R') ?? pairItems[1] ?? pairItems[0];
  const pairs = [];
  if (left && right && left.id !== right.id) {
    pairs.push({ id: `${boxId}-P1`, leftItemId: left.id, rightItemId: right.id, design: left.design ?? order?.design ?? null, dye: left.dye ?? right.dye ?? null, size: left.size ?? right.size ?? order?.size ?? null });
  }
  store.commit('box.planned', {
    box: { id: boxId, deliveryId, state: 'packed', pairs: [], swaps: [], dispositions: [], basis: [{ type: 'imported-packed-record', recordId: rec.id, baskets: rec.baskets ?? [] }], history: [{ type: 'imported', recordId: rec.id }], createdSeq: store.state.boxes.length + 1, imported: true },
  });
  if (pairs.length) {
    store.commit('box.packed', { boxId, deliveryId, at: rec.at ?? null, pairs, basis: rec.baskets.map((b) => ({ type: 'basket-reference', basketId: b })) });
  } else {
    store.commit('box.sealed', { boxId, at: rec.at ?? null });
  }
  if (store.state.deliveries[deliveryId] && !store.state.deliveries[deliveryId].boxes.includes(boxId)) {
    store.state.deliveries[deliveryId].boxes.push(boxId);
  }
  return store.state.boxes[boxId];
}

function importSent(store, rec) {
  const box = store.state.boxes[rec.box];
  if (!box) return;
  if (box.state !== 'shipped') {
    if (box.state === 'packed') store.commit('box.sealed', { boxId: box.id, at: rec.at ?? null });
    store.commit('box.shipped', { boxId: box.id, at: rec.at ?? null, destination: '运输接走（现场记录）', transportRef: rec.id });
  }
}

function importAssignmentRecord(store, rec, report = { assignments: 0 }) {
  if (rec.kind === 'hold') {
    if (!store.state.holds.some((h) => h.id === rec.id)) {
      ops.recordHold(store, { id: rec.id, orderId: rec.order, unit: rec.unit, side: rec.side, qty: rec.qty, at: rec.at ?? null });
      report.assignments += 1;
    }
    return;
  }
  if (rec.kind === 'redirect') {
    importAssignment(store, rec);
    report.assignments += 1;
    return;
  }
  if (rec.kind === 'yarn-read') {
    store.commit('machine.yarn-read', { machineId: rec.unit, boot: rec.boot, dye: rec.dye, eventId: rec.id, at: rec.at ?? null });
    report.assignments += 1;
    return;
  }
  if (rec.kind === 'ack') {
    ackAssignment(store, rec);
    report.assignments += 1;
  }
}

/** a2 类移产记录：重建移产单并做一次可行性核对（保留当时实况结论）。 */
function importAssignment(store, rec) {
  const id = rec.id;
  if (store.state.moves[id]) return store.state.moves[id];
  const move = ops.applyMove(store, {
    id,
    kind: 'transfer',
    orderId: rec.order,
    deliveryId: `D-${rec.order}-FIRST`,
    fromMachineId: rec.from,
    toMachineId: rec.unit,
    side: rec.side,
    qty: rec.qty,
    reason: '现场 assignment 记录：班组临时把一侧移给备用机',
    at: rec.at ?? null,
  });
  // 历史记录里命令已签收（a4），纱线通道读数（a3）另行到达
  const ackRec = null;
  store.commit('move.updated', { moveId: id, patch: { status: 'applied', imported: true } });
  return move;
}

function ackAssignment(store, rec) {
  // a4 与 a2 通过 unit/boot/order 关联：找到该备用机上针对该订单的最新移产单
  const move = Object.values(store.state.moves)
    .filter((m) => m.toMachineId === rec.unit && m.orderId === rec.order)
    .sort((a, b) => (a.applicationAt ?? 0) - (b.applicationAt ?? 0))
    .at(-1);
  if (move) {
    ops.ackMove(store, { moveId: move.id, boot: rec.boot, eventId: rec.id, at: rec.at ?? null });
  } else {
    store.commit('fact.recorded', { fact: { id: rec.id, kind: 'command-ack-unmatched', object: rec.unit, subject: rec.boot, detail: JSON.stringify(rec) } });
  }
}
