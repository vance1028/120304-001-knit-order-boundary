// 班组/检验/装箱台的实际办理动作。每个函数先做业务校验，再向账本提交事件。
// HTTP、CLI、演示脚本、场景回放与测试都只通过这里改变状态。

import { DomainError, fail, requireFields } from './errors.mjs';
import { evaluateMove, pairIssues, reconcileDelivery, unitItemId } from './selectors.mjs';

const now = (input) => (typeof input?.at === 'number' ? input.at : undefined);

// ---------- 基础登记 ----------

export function registerSource(store, input) {
  requireFields(input, ['id', 'baseUrl', 'streams'], '来件源');
  if (store.state.sources[input.id]) {
    // 允许更新地址/流（重启换端口等）
    store.commit('source.registered', { source: { ...store.state.sources[input.id], ...input } }, { at: now(input) });
  } else {
    store.commit('source.registered', { source: { id: input.id, name: input.name ?? input.id, generation: input.generation ?? null, baseUrl: input.baseUrl, streams: input.streams } }, { at: now(input) });
  }
  return store.state.sources[input.id];
}

export function registerMachine(store, input) {
  requireFields(input, ['id', 'kind'], '机台');
  if (!['counter', 'piece'].includes(input.kind)) {
    fail('BAD_REQUEST', `机台代际只能是 counter（旧机计数）或 piece（新机单件），收到 ${input.kind}`);
  }
  store.commit('machine.registered', {
    machine: { id: input.id, kind: input.kind, side: input.side ?? null, name: input.name ?? input.id },
  }, { at: now(input) });
  return store.state.machines[input.id];
}

export function recordFact(store, input) {
  requireFields(input, ['kind'], '现场事实');
  store.commit('fact.recorded', { fact: { id: input.id ?? `fact-${store.state.facts.length + 1}`, kind: input.kind, object: input.object ?? null, subject: input.subject ?? null, detail: input.detail ?? null } }, { at: now(input) });
  return store.state.facts.at(-1);
}

// ---------- 订单与改版 ----------

export function createOrder(store, input) {
  requireFields(input, ['id', 'design', 'size'], '新订单');
  if (store.state.orders[input.id]) fail('CONFLICT', `订单 ${input.id} 已存在`);
  const order = {
    id: input.id,
    name: input.name ?? input.id,
    design: input.design,
    size: Number(input.size),
    sameDye: Boolean(input.sameDye),
    firstPairs: Number(input.firstPairs ?? 0),
    dyeLot: input.dyeLot ?? null,
    status: 'active',
    createdAt: input.at ?? null,
  };
  store.commit('order.created', { order }, { at: now(input) });
  if (input.delivery !== false) {
    const deliveryId = input.deliveryId ?? `D-${input.id}-FIRST`;
    if (!store.state.deliveries[deliveryId]) {
      createDelivery(store, {
        id: deliveryId,
        orderId: input.id,
        design: input.design,
        size: Number(input.size),
        dyeLot: input.dyeLot ?? (input.sameDye ? null : null),
        sameDye: Boolean(input.sameDye),
        requiredPairs: Number(input.requiredPairs ?? input.firstPairs ?? 1),
        deadlineAt: input.deadlineAt ?? null,
        scope: 'first',
        at: input.at,
      });
    }
  }
  return store.state.orders[input.id];
}

export function createDelivery(store, input) {
  requireFields(input, ['id', 'orderId', 'design'], '交付承诺');
  if (!store.state.orders[input.orderId]) fail('NOT_FOUND', `订单 ${input.orderId} 不存在`);
  if (store.state.deliveries[input.id]) fail('CONFLICT', `交付承诺 ${input.id} 已存在`);
  const delivery = {
    id: input.id,
    orderId: input.orderId,
    design: input.design,
    size: input.size ?? store.state.orders[input.orderId].size ?? null,
    dyeLot: input.dyeLot ?? null,
    sameDye: input.sameDye ?? store.state.orders[input.orderId].sameDye ?? false,
    requiredPairs: Number(input.requiredPairs ?? 1),
    deadlineAt: input.deadlineAt ?? null,
    scope: input.scope ?? 'normal',
    status: 'open',
    note: input.note ?? null,
    createdAt: input.at ?? null,
  };
  store.commit('delivery.created', { delivery }, { at: now(input) });
  return store.state.deliveries[input.id];
}

/** 客商在首批确认后修改后半批图案：生成改版记录与后半批交付；已封/已交箱绝不回写。 */
export function reviseOrder(store, input) {
  requireFields(input, ['orderId', 'to'], '改版');
  const order = store.state.orders[input.orderId];
  if (!order) fail('NOT_FOUND', `订单 ${input.orderId} 不存在`);
  const revisionId = input.id ?? `REV-${input.orderId}-${store.state.revisions[`REV-${input.orderId}-LATER`] ? Date.now() : 'LATER'}`;
  if (store.state.revisions[revisionId]) fail('CONFLICT', `改版 ${revisionId} 已办理`);
  const revision = {
    id: revisionId,
    orderId: input.orderId,
    from: input.from ?? order.design,
    to: input.to,
    scope: input.scope ?? 'later', // later=后半批；first 不应改动已确认首批
    status: 'confirmed',
    reason: input.reason ?? '客商在首批确认后修改后半批图案',
    requestRef: input.requestRef ?? null,
    at: input.at ?? null,
  };
  const deliveryId = input.deliveryId ?? `D-${input.orderId}-LATER`;
  const delivery = {
    id: deliveryId,
    orderId: input.orderId,
    design: input.to,
    size: order.size,
    dyeLot: input.dyeLot ?? order.dyeLot ?? null,
    sameDye: order.sameDye,
    requiredPairs: Number(input.requiredPairs ?? input.laterPairs ?? 4),
    deadlineAt: input.deadlineAt ?? null,
    scope: 'later',
    status: 'open',
    revisionId,
    note: '后半批按改版图案生产；首批已封/已交箱保持原款式依据',
    createdAt: input.at ?? null,
  };
  store.commit('order.revised', { revision, delivery }, { at: now(input) });
  return { revision: store.state.revisions[revisionId], delivery: store.state.deliveries[deliveryId] };
}

/** 导入柜台已收到的改版请求（如 inputs.json 的 d1），先登记为 requested，再由班组确认。 */
export function receiveRevisionRequest(store, input) {
  requireFields(input, ['id', 'orderId', 'to'], '改版请求');
  if (store.state.revisions[input.id]) return store.state.revisions[input.id];
  const revision = {
    id: input.id,
    orderId: input.orderId,
    from: input.from ?? store.state.orders[input.orderId]?.design ?? null,
    to: input.to,
    scope: input.scope ?? input.applies ?? 'later',
    status: 'requested',
    reason: input.reason ?? '柜台收到客商改版请求',
    requestRef: input.requestRef ?? input.id,
    at: input.at ?? null,
  };
  store.commit('order.revised', { revision }, { at: now(input) });
  return revision;
}

export function confirmRevision(store, input) {
  requireFields(input, ['revisionId'], '改版确认');
  const revision = store.state.revisions[input.revisionId];
  if (!revision) fail('NOT_FOUND', `改版 ${input.revisionId} 不存在`);
  if (revision.status === 'confirmed') return revision;
  const order = store.state.orders[revision.orderId];
  const deliveryId = input.deliveryId ?? `D-${revision.orderId}-LATER`;
  const delivery = store.state.deliveries[deliveryId] ?? {
    id: deliveryId,
    orderId: revision.orderId,
    design: revision.to,
    size: order?.size ?? null,
    dyeLot: order?.dyeLot ?? null,
    sameDye: order?.sameDye ?? false,
    requiredPairs: Number(input.requiredPairs ?? 4),
    deadlineAt: input.deadlineAt ?? null,
    scope: 'later',
    status: 'open',
    revisionId: revision.id,
    note: '后半批按改版图案生产；首批已封/已交箱保持原款式依据',
    createdAt: input.at ?? null,
  };
  store.commit('revision.confirmed', { revisionId: revision.id, delivery }, { at: now(input) });
  return { revision: store.state.revisions[revision.id], delivery: store.state.deliveries[deliveryId] };
}

// ---------- 检验证据 ----------

/**
 * 提交检验证据批次（检验台脱网后可集中补交）。
 * 支持两种记录：
 *  - 现场资料形状 { basket, id, confirmed:{design,dye,quantity,size} }
 *  - 办理形状 { basketId/basket, id, pieces:[{ref,side,design,dye,size}], corrections:[...] }
 */
export function submitInspection(store, input) {
  requireFields(input, ['records'], '检验证据批次');
  const batchId = input.batchId ?? `BATCH-${input.at ?? store.state.clock}-${store.state.inspections.length + 1}`;
  const inspections = [];
  for (const raw of input.records) {
    const id = raw.id ?? `INSP-${batchId}-${inspections.length + 1}`;
    if (store.state.inspections[id]) {
      inspections.push(store.state.inspections[id]);
      continue;
    }
    const basketId = raw.basketId ?? raw.basket ?? null;
    const units = [];
    const corrections = [];
    if (Array.isArray(raw.pieces)) {
      for (const p of raw.pieces) {
        const ref = p.ref ?? `${units.length + 1}`;
        units.push({
          itemId: p.itemId ?? unitItemId(basketId, ref),
          ref: p.ref ?? ref,
          label: p.label ?? (p.ref ? `${basketId}#${p.ref}` : `${basketId}#${ref}`),
          basketId,
          machineId: raw.machineId ?? p.machineId ?? null,
          bootId: raw.bootId ?? p.bootId ?? null,
          side: p.side ?? raw.side ?? null,
          design: p.design ?? raw.confirmed?.design ?? null,
          dye: p.dye ?? raw.confirmed?.dye ?? null,
          size: p.size ?? raw.confirmed?.size ?? null,
        });
      }
    } else if (raw.confirmed) {
      const qty = Number(raw.confirmed.quantity ?? 1);
      for (let k = 1; k <= qty; k += 1) {
        const ref = raw.confirmed.refs?.[k - 1] ?? `${k}`;
        units.push({
          itemId: unitItemId(basketId, ref),
          ref,
          label: `${basketId}#${ref}`,
          basketId,
          machineId: raw.machineId ?? null,
          bootId: raw.bootId ?? null,
          side: raw.side ?? null,
          design: raw.confirmed.design ?? null,
          dye: raw.confirmed.dye ?? null,
          size: raw.confirmed.size ?? null,
        });
      }
    }
    if (Array.isArray(raw.corrections)) {
      for (const c of raw.corrections) {
        corrections.push({ itemId: c.itemId, reason: c.reason ?? null, patch: c.patch ?? pickPatch(c) });
      }
    }
    inspections.push({
      id,
      batchId,
      basketId,
      machineId: raw.machineId ?? null,
      bootId: raw.bootId ?? null,
      side: raw.side ?? null,
      source: input.source ?? raw.source ?? 'inspection',
      at: raw.at ?? input.at ?? null,
      note: raw.note ?? input.note ?? null,
      receivedAt: new Date().toISOString(),
      confirmed: raw.confirmed ?? null,
      units,
      corrections,
    });
  }
  store.commit('inspection.submitted', { inspections }, { at: input.at ?? undefined });
  return { batchId, inspections: inspections.map((i) => store.state.inspections[i.id] ?? i) };
}

function pickPatch(c) {
  const patch = {};
  for (const key of ['design', 'dye', 'size', 'side', 'status']) if (c[key] !== undefined) patch[key] = c[key];
  return patch;
}

export function requestInspection(store, input) {
  requireFields(input, ['id', 'subject'], '补确认请求');
  if (store.state.inspectionRequests[input.id]) return store.state.inspectionRequests[input.id];
  const request = {
    id: input.id,
    subject: input.subject,
    basketId: input.basketId ?? null,
    machineId: input.machineId ?? null,
    bootId: input.bootId ?? null,
    boxId: input.boxId ?? null,
    deliveryId: input.deliveryId ?? null,
    reason: input.reason ?? '混纱或证据不清落筐段，按筐和实物补确认',
    status: 'requested',
    at: input.at ?? null,
  };
  store.commit('inspection.requested', { request }, { at: now(input) });
  return request;
}

// ---------- 纱卷与占用 ----------

export function registerYarnLot(store, input) {
  requireFields(input, ['id', 'dye'], '纱卷');
  if (store.state.yarnLots[input.id]) return store.state.yarnLots[input.id];
  const lot = {
    id: input.id,
    dye: input.dye,
    status: 'sealed', // sealed -> reserved -> issued
    sealedAt: input.at ?? null,
    capacitySides: Number(input.capacitySides ?? input.availableSides ?? 1),
    spareYarnPairs: input.spareYarnPairs ?? null,
    note: input.note ?? null,
    compatibleOrders: input.compatibleOrders ?? [],
    activeAllocationId: null,
  };
  store.commit('yarn.registered', { lot }, { at: now(input) });
  return lot;
}

export function allocateYarn(store, input) {
  requireFields(input, ['rollId', 'targetId'], '纱占用');
  const lot = store.state.yarnLots[input.rollId];
  if (!lot) fail('NOT_FOUND', `纱卷 ${input.rollId} 未登记`);
  const active = Object.values(store.state.allocations).find(
    (a) => a.rollId === input.rollId && (a.status === 'reserved' || a.status === 'issued'),
  );
  if (active && input.allowOverride !== true) {
    fail('YARN_OCCUPIED', `纱卷 ${input.rollId}（染批 ${lot.dye}）已被 ${active.targetType}:${active.targetId} 占用且未释放；占用不能同时生效`, {
      allocationId: active.id,
      targetId: active.targetId,
    });
  }
  const id = input.id ?? `AL-${input.rollId}-${store.state.allocations.length + 1}`;
  const allocation = {
    id,
    rollId: input.rollId,
    dye: lot.dye,
    targetType: input.targetType ?? 'delivery', // delivery | box | move
    targetId: input.targetId,
    orderId: input.orderId ?? null,
    moveId: input.moveId ?? null,
    status: 'reserved',
    reason: input.reason ?? null,
    at: input.at ?? null,
  };
  store.commit('yarn.allocated', { allocation }, { at: now(input) });
  return allocation;
}

/** 实物领料/上机：只有这一步之后纱才真正进入排产。 */
export function issueYarn(store, input) {
  requireFields(input, ['allocationId', 'machineId'], '纱领料上机');
  const allocation = store.state.allocations[input.allocationId];
  if (!allocation) fail('NOT_FOUND', `纱占用 ${input.allocationId} 不存在`);
  if (allocation.status === 'released') fail('CONFLICT', '该纱占用已释放，不能领料');
  store.commit('yarn.issued', {
    allocationId: allocation.id,
    rollId: allocation.rollId,
    machineId: input.machineId,
    boot: input.boot ?? null,
    at: input.at ?? null,
  }, { at: now(input) });
  // 纱线通道读数（旧机台的实际换款/染批证据之一）
  const lot = store.state.yarnLots[allocation.rollId];
  if (input.recordYarnRead !== false && input.boot) {
    store.commit('machine.yarn-read', { machineId: input.machineId, boot: input.boot, dye: lot?.dye ?? allocation.dye, eventId: input.yarnReadEventId ?? `yarn-${allocation.id}`, at: input.at ?? null }, { at: now(input) });
  }
  return store.state.allocations[allocation.id];
}

export function releaseYarnAllocation(store, input) {
  requireFields(input, ['allocationId'], '释放纱占用');
  const allocation = store.state.allocations[input.allocationId];
  if (!allocation) fail('NOT_FOUND', `纱占用 ${input.allocationId} 不存在`);
  store.commit('yarn.released', { allocationId: allocation.id, rollId: allocation.rollId, reason: input.reason ?? null }, { at: now(input) });
  return store.state.allocations[allocation.id];
}

// ---------- 移产 ----------

export function applyMove(store, input) {
  requireFields(input, ['orderId', 'toMachineId', 'side'], '移产申请');
  const order = store.state.orders[input.orderId];
  if (!order) fail('NOT_FOUND', `订单 ${input.orderId} 不存在`);
  const id = input.id ?? `MOVE-${store.state.moves.length + 1}`;
  if (store.state.moves[id]) fail('CONFLICT', `移产单 ${id} 已存在`);
  const feasibility = evaluateMove(store.state, input);
  const move = {
    id,
    kind: input.kind ?? (input.fromMachineId ? 'transfer' : 'open-group'),
    orderId: input.orderId,
    deliveryId: input.deliveryId ?? null,
    fromMachineId: input.fromMachineId ?? null,
    toMachineId: input.toMachineId,
    side: input.side,
    qty: Number(input.qty ?? 1),
    reason: input.reason ?? null,
    status: 'applied', // applied -> approved -> command-sent -> acked -> done
    feasibility,
    command: null,
    ack: null,
    yarnAllocationId: input.yarnAllocationId ?? null,
    applicationAt: input.at ?? null,
    history: [{ at: input.at ?? null, type: 'applied', feasibilityOk: feasibility.ok }],
  };
  store.commit('move.applied', { move }, { at: now(input) });
  return move;
}

export function approveMove(store, input) {
  requireFields(input, ['moveId'], '移产批准');
  const move = store.state.moves[input.moveId];
  if (!move) fail('NOT_FOUND', `移产单 ${input.moveId} 不存在`);
  if (['shipped', 'done', 'cancelled'].includes(move.status)) fail('CONFLICT', `移产单 ${move.id} 已处于 ${move.status}`);
  if (!move.feasibility.ok && input.override !== true) {
    fail('MOVE_NOT_FEASIBLE', '移产可行性核对存在硬性阻断，不能批准；如需强制请带 override 并记录原因', { blockers: move.feasibility.blockers });
  }
  const commandId = input.commandId ?? `CMD-${move.id}-${store.events.length + 1}`;
  const command = {
    id: commandId,
    type: input.commandType ?? 'assign-side',
    data: input.commandData ?? {
      type: 'change-design',
      orderId: move.orderId,
      deliveryId: move.deliveryId,
      design: store.state.deliveries[move.deliveryId]?.design ?? store.state.orders[move.orderId]?.design ?? null,
      side: move.side,
      qty: move.qty,
      toMachine: move.toMachineId,
      boot: input.boot ?? null,
    },
    status: 'pending', // pending -> received（替身 HTTP 202 仅传输收讫）
    transport: null,
    sentAt: input.at ?? null,
  };
  store.commit('move.updated', {
    moveId: move.id,
    patch: {
      status: 'approved',
      approvedAt: input.at ?? null,
      approvedBy: input.approvedBy ?? '班组',
      override: input.override === true,
      overrideReason: input.overrideReason ?? null,
      command,
      history: [...move.history, { at: input.at ?? null, type: 'approved', override: input.override === true }],
    },
  }, { at: now(input) });
  return store.state.moves[move.id];
}

export function noteCommandReceipt(store, input) {
  const move = store.state.moves[input.moveId];
  if (!move) fail('NOT_FOUND', `移产单 ${input.moveId} 不存在`);
  const command = { ...move.command, status: input.ok === false ? 'transport-error' : 'received', transport: input.transport ?? null };
  store.commit('move.updated', {
    moveId: move.id,
    patch: {
      status: input.ok === false ? 'approved' : 'command-sent',
      command,
      history: [...move.history, { at: input.at ?? null, type: 'command-transport', ok: input.ok !== false, detail: input.transport ?? null }],
    },
  }, { at: now(input) });
  return store.state.moves[move.id];
}

/** 机台级签收（ack）：只证明命令到达机台/启动段，不证明针筒清空。 */
export function ackMove(store, input) {
  requireFields(input, ['moveId', 'boot'], '机台签收');
  const move = store.state.moves[input.moveId];
  if (!move) fail('NOT_FOUND', `移产单 ${input.moveId} 不存在`);
  const ack = { boot: input.boot, eventId: input.eventId ?? `ack-${move.id}`, at: input.at ?? null, note: '命令签收不证明针筒已清空' };
  store.commit('move.updated', {
    moveId: move.id,
    patch: { status: 'acked', ack, ackedAt: input.at ?? null, history: [...move.history, { at: input.at ?? null, type: 'acked', boot: input.boot }] },
  }, { at: now(input) });
  return store.state.moves[move.id];
}

export function completeMove(store, input) {
  const move = store.state.moves[input.moveId];
  if (!move) fail('NOT_FOUND', `移产单 ${input.moveId} 不存在`);
  store.commit('move.updated', {
    moveId: move.id,
    patch: { status: 'done', completedAt: input.at ?? null, history: [...move.history, { at: input.at ?? null, type: 'completed' }] },
  }, { at: now(input) });
  return store.state.moves[move.id];
}

export function cancelMove(store, input) {
  const move = store.state.moves[input.moveId];
  if (!move) fail('NOT_FOUND', `移产单 ${input.moveId} 不存在`);
  if (['done', 'shipped'].includes(move.status)) fail('CONFLICT', `移产单 ${move.id} 已完成，不能取消`);
  store.commit('move.updated', {
    moveId: move.id,
    patch: { status: 'cancelled', cancelReason: input.reason ?? null, history: [...move.history, { at: input.at ?? null, type: 'cancelled', reason: input.reason ?? null }] },
  }, { at: now(input) });
  return store.state.moves[move.id];
}

export function recordHold(store, input) {
  requireFields(input, ['id', 'orderId', 'unit', 'side', 'qty'], '保留收尾记录');
  const hold = { id: input.id, kind: 'hold', orderId: input.orderId, unit: input.unit, side: input.side, qty: Number(input.qty), at: input.at ?? null };
  store.commit('hold.recorded', { hold }, { at: now(input) });
  return hold;
}

// ---------- 承诺协商 ----------

export function negotiateCommitment(store, input) {
  requireFields(input, ['deliveryId', 'action'], '交付协商');
  const delivery = store.state.deliveries[input.deliveryId];
  if (!delivery) fail('NOT_FOUND', `交付承诺 ${input.deliveryId} 不存在`);
  const negotiation = {
    id: input.id ?? `NEG-${store.state.negotiations.length + 1}`,
    deliveryId: input.deliveryId,
    boxId: input.boxId ?? null,
    action: input.action, // delay-approved | accept-makeup | change-color-grade ...
    reason: input.reason ?? null,
    newDeadlineAt: input.newDeadlineAt ?? null,
    at: input.at ?? null,
    terms: input.terms ?? null,
  };
  const patch = { status: input.newStatus ?? defaultNegotiatedStatus(input.action) };
  if (input.newDeadlineAt != null) patch.deadlineAt = input.newDeadlineAt;
  if (input.note) patch.note = input.note;
  if (Array.isArray(input.makeupTasks)) patch.makeupTasks = input.makeupTasks;
  if (input.waitingTail) patch.waitingTail = input.waitingTail;
  store.commit('commitment.negotiated', { negotiation, deliveryId: input.deliveryId, patch }, { at: now(input) });
  return { negotiation, delivery: store.state.deliveries[input.deliveryId] };
}

function defaultNegotiatedStatus(action) {
  if (action === 'delay-approved') return 'delayed';
  if (action === 'accept-makeup') return 'makeup-accepted';
  if (action === 'retain-original') return 'retained-on-original';
  return 'renegotiated';
}

// ---------- 装箱 / 封箱 / 交运 / 换侧 / 处置 ----------

function assertItemPackable(store, itemId, boxId) {
  const item = store.state.items[itemId];
  if (!item) fail('ITEM_NOT_FOUND', `实物 ${itemId} 不存在`);
  if (item.status !== 'confirmed') fail('ITEM_NOT_INSPECTED', `实物 ${itemId}（${item.label ?? itemId}）尚未经检验确认，不能装箱`);
  if (item.disposition) fail('ITEM_DISPOSED', `实物 ${itemId} 已有处置去向，不能装箱`, { disposition: item.disposition });
  if (item.boxId && item.boxId !== boxId) fail('ITEM_ALREADY_BOXED', `实物 ${itemId} 已在箱 ${item.boxId} 中`);
  if (item.reservation?.boxId && item.reservation.boxId !== boxId) {
    fail('ITEM_RESERVED_ELSEWHERE', `实物 ${itemId} 已预留给计划箱 ${item.reservation.boxId}`);
  }
  return item;
}

/** 装箱：按本次交付承诺凑齐已检验的同款同尺码对；可一次传多对。 */
export function packBox(store, input) {
  requireFields(input, ['deliveryId', 'pairs'], '装箱');
  const delivery = store.state.deliveries[input.deliveryId];
  if (!delivery) fail('NOT_FOUND', `交付承诺 ${input.deliveryId} 不存在`);
  const order = store.state.orders[delivery.orderId];
  const boxId = input.boxId ?? `BOX-${input.deliveryId}-${store.state.boxes.length + 1}`;
  const existingBox = store.state.boxes[boxId];
  if (existingBox && ['sealed', 'shipped'].includes(existingBox.state)) {
    fail('BOX_LOCKED', `箱 ${boxId} 已${existingBox.state === 'shipped' ? '交运' : '封箱'}，不能再装箱`);
  }
  if (input.pairs.length === 0) fail('EMPTY_PAIRS', '装箱至少需要一对左右袜');

  const prepared = [];
  for (const [idx, pairInput] of input.pairs.entries()) {
    const left = assertItemPackable(store, pairInput.leftItemId, boxId);
    const right = assertItemPackable(store, pairInput.rightItemId, boxId);
    if (left.side !== 'L' || right.side !== 'R') {
      fail('SIDE_REQUIRED', `第 ${idx + 1} 对必须左 ${left.id}（side=${left.side}）配右 ${right.id}（side=${right.side}）`);
    }
    const pair = {
      leftItemId: left.id,
      rightItemId: right.id,
      design: left.design,
      dye: left.dye,
      size: left.size ?? right.size ?? delivery.size ?? null,
    };
    const issues = pairIssues(store.state, { ...pair, id: 'preview' }, delivery, order);
    const blocking = issues.filter((i) => !['not-inspected'].includes(i.code));
    if (blocking.length) fail('PAIR_RULE', `第 ${idx + 1} 对不满足配对规则：${blocking.map((i) => i.message).join('；')}`, { issues: blocking });
    prepared.push(pair);
  }

  const basis = [];
  for (const pair of prepared) {
    for (const itemId of [pair.leftItemId, pair.rightItemId]) {
      const item = store.state.items[itemId];
      basis.push({
        itemId,
        label: item.label,
        basketId: item.basketId,
        machineId: item.machineId,
        bootId: item.bootId,
        inspectionIds: (item.evidence ?? []).map((e) => e.inspectionId).filter(Boolean),
        provenance: item.provenance,
      });
    }
  }

  if (!existingBox) {
    store.commit('box.planned', {
      box: { id: boxId, deliveryId: input.deliveryId, state: 'planned', pairs: [], swaps: [], dispositions: [], basis: [], history: [], createdSeq: store.state.boxes.length + 1, createdAt: input.at ?? null },
    }, { at: now(input) });
  }
  store.commit('box.packed', { boxId, deliveryId: input.deliveryId, at: input.at ?? null, pairs: prepared.map((p, i) => ({ ...p, id: `${boxId}-P${(existingBox?.pairs.length ?? 0) + i + 1}` })), basis }, { at: now(input) });
  return store.state.boxes[boxId];
}

export function sealBox(store, input) {
  requireFields(input, ['boxId'], '封箱');
  const box = store.state.boxes[input.boxId];
  if (!box) fail('NOT_FOUND', `箱 ${input.boxId} 不存在`);
  if (box.state === 'shipped') fail('BOX_SHIPPED', `箱 ${box.id} 已交运，不能封箱`);
  if (box.pairs.length === 0) fail('EMPTY_BOX', `箱 ${box.id} 还没有配对，不能封箱`);
  const delivery = store.state.deliveries[box.deliveryId];
  const order = delivery ? store.state.orders[delivery.orderId] : null;
  const invalid = box.pairs.flatMap((p) => pairIssues(store.state, p, delivery, order).map((i) => ({ pairId: p.id, ...i })));
  if (invalid.length) fail('BOX_PAIR_INVALID', `封箱前核对失败：${invalid.map((i) => i.message).join('；')}`, { issues: invalid });
  store.commit('box.sealed', { boxId: box.id, at: input.at ?? null, basis: box.basis }, { at: now(input) });
  return store.state.boxes[box.id];
}

export function shipBox(store, input) {
  requireFields(input, ['boxId', 'destination'], '交运');
  const box = store.state.boxes[input.boxId];
  if (!box) fail('NOT_FOUND', `箱 ${input.boxId} 不存在`);
  if (box.state === 'shipped') fail('BOX_SHIPPED', `箱 ${box.id} 已交运，不能重复交运`);
  if (box.state !== 'sealed' && input.allowUnsealed !== true) {
    fail('NOT_SEALED', `箱 ${box.id} 当前为 ${box.state}，须先封箱才能交运`);
  }
  store.commit('box.shipped', {
    boxId: box.id,
    at: input.at ?? null,
    destination: input.destination,
    transportRef: input.transportRef ?? null,
  }, { at: now(input) });
  return store.state.boxes[box.id];
}

/** 已封箱未交运：把问题一侧换出，换入已检验合格实物；已交运箱禁止修改装箱构成。 */
export function swapBoxSide(store, input) {
  requireFields(input, ['boxId', 'side', 'outItemId', 'inItemId', 'disposition'], '换侧');
  const box = store.state.boxes[input.boxId];
  if (!box) fail('NOT_FOUND', `箱 ${input.boxId} 不存在`);
  if (box.state === 'shipped') {
    fail('BOX_SHIPPED_IMMUTABLE', `箱 ${box.id} 已交运，原装箱依据不可改写；只能对具体实物发起去向明确的处置（dispose）`, { boxId: box.id });
  }
  if (!['packed', 'sealed'].includes(box.state)) fail('BOX_STATE', `箱 ${box.id} 状态 ${box.state}，不能换侧`);
  if (input.side !== 'L' && input.side !== 'R') fail('BAD_REQUEST', 'side 只能是 L 或 R');
  const pair = box.pairs.find((p) => (input.side === 'L' ? p.leftItemId : p.rightItemId) === input.outItemId);
  if (!pair) fail('ITEM_NOT_IN_BOX', `实物 ${input.outItemId} 不在箱 ${box.id} 的${input.side}侧`);
  const incoming = assertItemPackable(store, input.inItemId, box.id);
  if (incoming.side !== input.side) fail('SIDE_REQUIRED', `换入实物 ${input.inItemId} 是 ${incoming.side} 侧，与换出侧 ${input.side} 不符`);
  const disposition = {
    type: input.disposition.type ?? 'quarantine',
    destination: input.disposition.destination ?? null,
    reason: input.reason ?? null,
    at: input.at ?? null,
  };
  if (!disposition.destination) fail('BAD_REQUEST', '换出实物必须给出去向明确的处置目的地');
  const swap = {
    at: input.at ?? null,
    side: input.side,
    pairId: pair.id,
    outItemId: input.outItemId,
    inItemId: input.inItemId,
    reason: input.reason ?? null,
    disposition,
    operator: input.operator ?? '装箱台',
  };
  // 换后配对必须重新满足规则
  const candidatePair = { ...pair, [input.side === 'L' ? 'leftItemId' : 'rightItemId']: input.inItemId, design: incoming.design, dye: incoming.dye, size: incoming.size ?? pair.size };
  const delivery = store.state.deliveries[box.deliveryId];
  const order = delivery ? store.state.orders[delivery.orderId] : null;
  const issues = pairIssues(store.state, candidatePair, delivery, order);
  if (issues.length) fail('SWAP_PAIR_RULE', `换入后配对仍不合格：${issues.map((i) => i.message).join('；')}`, { issues });
  store.commit('box.swapped', { boxId: box.id, swap }, { at: now(input) });
  return store.state.boxes[box.id];
}

/** 已交运箱的实物处置：只登记去向明确的处置，原装箱依据保留可查。 */
export function disposeBoxItem(store, input) {
  requireFields(input, ['boxId', 'destination', 'type'], '实物处置');
  const box = store.state.boxes[input.boxId];
  if (!box) fail('NOT_FOUND', `箱 ${input.boxId} 不存在`);
  if (input.itemId && ![...box.pairs.flatMap((p) => [p.leftItemId, p.rightItemId])].includes(input.itemId)) {
    fail('ITEM_NOT_IN_BOX', `实物 ${input.itemId} 不属于箱 ${box.id}`);
  }
  const disposition = {
    id: input.id ?? `DISP-${store.state.boxes[input.boxId].dispositions.length + 1}`,
    type: input.type, // return | rework | quarantine | scrap | redirect
    destination: input.destination,
    itemId: input.itemId ?? null,
    reason: input.reason ?? null,
    operator: input.operator ?? '运输/仓储',
    at: input.at ?? null,
  };
  store.commit('box.disposed', { boxId: box.id, itemId: input.itemId ?? null, disposition }, { at: now(input) });
  return disposition;
}

/** 把已检验实物预留到计划箱（场景种子用）。 */
export function reserveItem(store, input) {
  requireFields(input, ['itemId', 'boxId'], '实物预留');
  const item = store.state.items[input.itemId];
  if (!item) fail('ITEM_NOT_FOUND', `实物 ${input.itemId} 不存在`);
  if (item.status !== 'confirmed') fail('ITEM_NOT_INSPECTED', `实物 ${input.itemId} 未检验`);
  const box = store.state.boxes[input.boxId];
  if (!box) fail('NOT_FOUND', `计划箱 ${input.boxId} 不存在`);
  item.reservation = { boxId: input.boxId, at: input.at ?? null };
  item.history.push({ at: input.at ?? null, type: 'reserved', boxId: input.boxId });
  // 通过一次轻量事件保留审计：直接记录事实
  store.commit('fact.recorded', { fact: { id: `reserve-${input.itemId}-${input.boxId}-${store.state.facts.length}`, kind: 'item-reserved', object: input.itemId, subject: input.boxId, detail: null } }, { at: now(input) });
  return item;
}

export { reconcileDelivery };
