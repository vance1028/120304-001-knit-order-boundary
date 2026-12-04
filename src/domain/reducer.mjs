// 事件归约器：账本事件 -> 现场状态。状态结构即项目的领域模型。
// 约定：所有实体以稳定 id 索引；实物袜子条目 item 的属性只来自机台单件报告或检验确认，
// 机台配置/命令签收永远不直接写成实物款式。

export function initialState() {
  return {
    seq: 0,
    clock: 0, // 合成时钟的最大 at
    sources: {}, // sourceId -> 本地来件源（一台替身站 / 一个检验台）
    cursors: {}, // sourceId -> { stream: 已读取偏移 next }
    machines: {}, // machineId -> { id, kind:'counter'|'piece', side:'L'|'R'|'*', name }
    boots: {}, // `${machineId}::${bootId}` -> 启动段（旧机累计计数在此段内递增，备用机接侧可独立清零）
    baskets: {}, // basketId -> { id, machineId, bootId, side, drops:[], inspectionIds:[] }
    items: {}, // itemId -> 实物袜（单件或按筐确认的实物单位）
    inspections: {}, // inspectionId -> 检验证据（可脱网补交）
    inspectionRequests: {}, // requestId -> 补确认请求
    orders: {}, // orderId -> 订单意图
    revisions: {}, // revisionId -> 改版记录
    deliveries: {}, // deliveryId -> 交付承诺（可含色纱批要求与期限）
    boxes: {}, // boxId -> 装箱（planned/packed/sealed/shipped）
    moves: {}, // moveId -> 移产申请与实机确认
    holds: [], // 原机保留收尾记录
    yarnLots: {}, // rollId/dyeLot -> 纱卷
    allocations: {}, // allocationId -> 纱占用/领料
    negotiations: [], // 交付承诺协商（延期/补做）
    facts: [], // 脚本化现场事实（handover 回放中的叙述事件）
  };
}

const bootKey = (machineId, bootId) => `${machineId}::${bootId}`;

function touchClock(state, event) {
  if (typeof event.at === 'number' && Number.isFinite(event.at)) {
    state.clock = Math.max(state.clock, event.at);
  }
}

function ensureBoot(state, machineId, bootId) {
  const key = bootKey(machineId, bootId);
  if (!state.boots[key]) {
    state.boots[key] = {
      key,
      machineId,
      bootId,
      counterMax: 0,
      config: null, // 最近一次配置/换款命令读数（意图，不是清空证明）
      purge: null, // purged 实际换款证据（针筒清空）
      yarn: null, // yarn-read 纱线通道读数（实际换款证据之一）
      tail: null, // 针筒内已开工未落筐旧款事实
      drops: [],
      pieces: [],
    };
  }
  return state.boots[key];
}

function ensureBasket(state, basketId, extra = {}) {
  if (!state.baskets[basketId]) {
    state.baskets[basketId] = { id: basketId, drops: [], inspectionIds: [], ...extra };
  } else {
    Object.assign(state.baskets[basketId], extra);
  }
  return state.baskets[basketId];
}

export function reduceEvent(state, event) {
  const d = event.data ?? {};
  touchClock(state, event);
  switch (event.type) {
    case 'source.registered': {
      state.sources[d.source.id] = { online: null, lastError: null, lastSyncAt: null, ...d.source };
      if (!state.cursors[d.source.id]) state.cursors[d.source.id] = {};
      break;
    }
    case 'source.status': {
      const source = state.sources[d.sourceId];
      if (source) Object.assign(source, d.patch ?? {});
      break;
    }
    case 'source.synced': {
      if (!state.cursors[d.sourceId]) state.cursors[d.sourceId] = {};
      state.cursors[d.sourceId][d.stream] = d.next;
      const source = state.sources[d.sourceId];
      if (source) {
        source.lastSyncAt = event.ts;
        source.online = true;
        source.lastError = null;
      }
      break;
    }

    case 'machine.registered': {
      state.machines[d.machine.id] = { ...state.machines[d.machine.id], ...d.machine };
      break;
    }
    case 'machine.config': {
      const machine = state.machines[d.machineId] ?? { id: d.machineId, kind: d.kind ?? 'counter', side: d.side ?? null };
      state.machines[d.machineId] = machine;
      const boot = ensureBoot(state, d.machineId, d.boot);
      boot.config = { design: d.design, counter: d.counter ?? null, at: d.at ?? event.at, eventId: d.eventId ?? null };
      if (typeof d.counter === 'number') boot.counterMax = Math.max(boot.counterMax, d.counter);
      break;
    }
    case 'machine.drop': {
      if (d.machineId && !state.machines[d.machineId]) {
        state.machines[d.machineId] = { id: d.machineId, kind: d.kind ?? 'counter', side: d.side ?? null };
      }
      const boot = d.boot ? ensureBoot(state, d.machineId, d.boot) : null;
      if (boot && typeof d.counter === 'number') boot.counterMax = Math.max(boot.counterMax, d.counter);
      if (boot) boot.drops.push({ counter: d.counter ?? null, basketId: d.basketId, eventId: d.eventId ?? null, at: d.at ?? event.at });
      if (d.basketId) {
        const basket = ensureBasket(state, d.basketId, { machineId: d.machineId, bootId: d.boot ?? null, side: d.side ?? state.machines[d.machineId]?.side ?? null });
        basket.drops.push({ counter: d.counter ?? null, machineId: d.machineId, bootId: d.boot ?? null, eventId: d.eventId ?? null, at: d.at ?? event.at });
      }
      break;
    }
    case 'machine.purged': {
      const boot = ensureBoot(state, d.machineId, d.boot);
      boot.purge = { counter: d.counter ?? null, eventId: d.eventId ?? null, at: d.at ?? event.at };
      if (typeof d.counter === 'number') boot.counterMax = Math.max(boot.counterMax, d.counter);
      break;
    }
    case 'machine.yarn-read': {
      const boot = ensureBoot(state, d.machineId, d.boot);
      boot.yarn = { dye: d.dye, eventId: d.eventId ?? null, at: d.at ?? event.at };
      break;
    }
    case 'machine.piece': {
      if (!state.machines[d.machineId]) {
        state.machines[d.machineId] = { id: d.machineId, kind: 'piece', side: d.side ?? null };
      }
      const boot = ensureBoot(state, d.machineId, d.boot);
      boot.pieces.push({ pieceId: d.pieceId, started: d.started ?? null, dropped: d.dropped ?? null, at: d.at ?? event.at });
      if (d.basketId) ensureBasket(state, d.basketId, { machineId: d.machineId, bootId: d.boot ?? null, side: d.side ?? state.machines[d.machineId]?.side ?? null });
      const itemId = `p:${d.pieceId}`;
      const existing = state.items[itemId];
      state.items[itemId] = {
        id: itemId,
        origin: 'machine-piece',
        ref: d.pieceId,
        basketId: d.basketId ?? null,
        machineId: d.machineId,
        bootId: d.boot ?? null,
        side: d.side ?? state.machines[d.machineId]?.side ?? null,
        design: d.design ?? null,
        dye: d.dye ?? null,
        size: d.size ?? null,
        status: 'reported', // 新机台单件报告：来源清楚但仍需检验台确认后方可装箱
        provenance: { protocol: 'piece', pieceId: d.pieceId, started: d.started ?? null, dropped: d.dropped ?? null, eventId: d.eventId ?? null },
        evidence: existing?.evidence ?? [],
        corrections: existing?.corrections ?? [],
        boxId: existing?.boxId ?? null,
        reservation: existing?.reservation ?? null,
        disposition: existing?.disposition ?? null,
        history: existing?.history ?? [],
      };
      break;
    }
    case 'machine.cylinder-tail': {
      const boot = ensureBoot(state, d.machineId, d.boot);
      boot.tail = { design: d.design ?? null, count: d.count ?? null, note: d.note ?? null, at: d.at ?? event.at, status: 'started-not-dropped' };
      break;
    }

    case 'inspection.submitted': {
      for (const inspection of d.inspections) {
        state.inspections[inspection.id] = inspection;
        let basket = null;
        if (inspection.basketId) {
          basket = ensureBasket(state, inspection.basketId);
          // 检验记录可能不带机台归属；只补非空字段，不能覆盖落筐来件已建立的归属
          for (const [key, value] of [['machineId', inspection.machineId], ['bootId', inspection.bootId], ['side', inspection.side]]) {
            if (value != null && (basket[key] == null || basket[key] === null)) basket[key] = value;
          }
        }
        if (basket) basket.inspectionIds.push(inspection.id);
        for (const unit of inspection.units ?? []) {
          const itemId = unit.itemId;
          const prev = state.items[itemId];
          const evidenceEntry = {
            inspectionId: inspection.id,
            at: inspection.at ?? event.at,
            design: unit.design ?? null,
            dye: unit.dye ?? null,
            size: unit.size ?? null,
            source: inspection.source ?? 'inspection',
          };
          state.items[itemId] = {
            id: itemId,
            origin: prev?.origin ?? 'basket-confirm',
            ref: unit.ref ?? itemId,
            label: unit.label ?? unit.ref ?? itemId,
            basketId: unit.basketId ?? inspection.basketId ?? null,
            machineId: unit.machineId ?? inspection.machineId ?? prev?.machineId ?? basket?.machineId ?? null,
            bootId: unit.bootId ?? inspection.bootId ?? prev?.bootId ?? basket?.bootId ?? null,
            side: unit.side ?? inspection.side ?? prev?.side ?? basket?.side ?? null,
            design: unit.design ?? prev?.design ?? null,
            dye: unit.dye ?? prev?.dye ?? null,
            size: unit.size ?? prev?.size ?? null,
            status: 'confirmed',
            provenance: prev?.provenance ?? { protocol: 'basket', ref: unit.ref ?? null },
            evidence: [...(prev?.evidence ?? []), evidenceEntry],
            corrections: prev?.corrections ?? [],
            boxId: prev?.boxId ?? null,
            reservation: prev?.reservation ?? null,
            disposition: prev?.disposition ?? null,
            history: [...(prev?.history ?? []), { at: inspection.at ?? event.at, type: 'inspection', inspectionId: inspection.id }],
          };
        }
        for (const correction of inspection.corrections ?? []) {
          const item = state.items[correction.itemId];
          if (!item) continue;
          item.corrections.push({ at: inspection.at ?? event.at, reason: correction.reason ?? null, patch: correction.patch ?? {} });
          Object.assign(item, correction.patch ?? {});
          item.history.push({ at: inspection.at ?? event.at, type: 'correction', inspectionId: inspection.id, reason: correction.reason ?? null });
        }
      }
      break;
    }
    case 'inspection.requested': {
      state.inspectionRequests[d.request.id] = d.request;
      break;
    }

    case 'order.created': {
      state.orders[d.order.id] = { status: 'active', revisions: [], ...d.order };
      break;
    }
    case 'order.revised': {
      const revision = d.revision;
      state.revisions[revision.id] = revision;
      const order = state.orders[revision.orderId];
      if (order && !order.revisions.includes(revision.id)) order.revisions.push(revision.id);
      if (d.delivery) state.deliveries[d.delivery.id] = { status: 'open', boxes: [], ...d.delivery };
      break;
    }
    case 'revision.confirmed': {
      const revision = state.revisions[d.revisionId];
      if (revision) revision.status = 'confirmed';
      if (d.delivery) state.deliveries[d.delivery.id] = { status: 'open', boxes: [], ...d.delivery };
      break;
    }
    case 'delivery.created': {
      state.deliveries[d.delivery.id] = { status: 'open', boxes: [], ...d.delivery };
      break;
    }

    case 'box.planned': {
      state.boxes[d.box.id] = d.box;
      break;
    }
    case 'box.packed': {
      const existing = state.boxes[d.boxId];
      const box = existing ?? {
        id: d.boxId,
        deliveryId: d.deliveryId,
        state: 'packed',
        pairs: [],
        swaps: [],
        dispositions: [],
        basis: [],
        history: [],
        createdAt: d.at ?? event.at,
      };
      box.deliveryId = d.deliveryId;
      box.state = 'packed';
      box.packedAt = d.at ?? event.at;
      for (const pair of d.pairs) {
        const pairId = pair.id ?? `${box.id}-P${box.pairs.length + 1}`;
        box.pairs.push({ id: pairId, ...pair });
        for (const itemId of [pair.leftItemId, pair.rightItemId]) {
          const item = state.items[itemId];
          if (item) {
            item.boxId = box.id;
            item.reservation = null;
            item.history.push({ at: d.at ?? event.at, type: 'packed', boxId: box.id, pairId });
          }
        }
      }
      box.basis.push(...(d.basis ?? []));
      box.history.push({ at: d.at ?? event.at, type: 'packed', pairs: d.pairs.length });
      state.boxes[box.id] = box;
      const delivery = state.deliveries[d.deliveryId];
      if (delivery && !delivery.boxes.includes(box.id)) delivery.boxes.push(box.id);
      break;
    }
    case 'box.sealed': {
      const box = state.boxes[d.boxId];
      if (box) {
        box.state = 'sealed';
        box.sealedAt = d.at ?? event.at;
        box.sealBasis = d.basis ?? box.basis;
        box.history.push({ at: d.at ?? event.at, type: 'sealed' });
      }
      break;
    }
    case 'box.shipped': {
      const box = state.boxes[d.boxId];
      if (box) {
        box.state = 'shipped';
        box.shippedAt = d.at ?? event.at;
        box.destination = d.destination ?? null;
        box.transportRef = d.transportRef ?? null;
        box.history.push({ at: d.at ?? event.at, type: 'shipped', destination: d.destination ?? null, transportRef: d.transportRef ?? null });
        for (const pair of box.pairs) {
          for (const itemId of [pair.leftItemId, pair.rightItemId]) {
            const item = state.items[itemId];
            if (item) item.shippedAt = d.at ?? event.at;
          }
        }
      }
      break;
    }
    case 'box.swapped': {
      const box = state.boxes[d.boxId];
      if (box) {
        const swap = d.swap;
        const pair = box.pairs.find((p) => p.id === swap.pairId);
        if (pair) {
          const sideKey = swap.side === 'L' ? 'leftItemId' : 'rightItemId';
          const oldItemId = pair[sideKey];
          pair[sideKey] = swap.inItemId;
          const incoming = state.items[swap.inItemId];
          if (incoming) {
            pair.design = incoming.design;
            pair.dye = incoming.dye;
            pair.size = incoming.size;
          }
          const oldItem = state.items[oldItemId];
          if (oldItem) {
            oldItem.boxId = null;
            oldItem.status = swap.disposition?.status ?? 'quarantined';
            oldItem.disposition = swap.disposition ?? null;
            oldItem.history.push({ at: d.at ?? event.at, type: 'swap-out', boxId: box.id, disposition: swap.disposition ?? null });
          }
          if (incoming) {
            incoming.boxId = box.id;
            incoming.reservation = null;
            incoming.history.push({ at: d.at ?? event.at, type: 'swap-in', boxId: box.id, pairId: pair.id });
          }
        }
        box.swaps.push(swap);
        box.basis.push({ at: d.at ?? event.at, type: 'swap', ...swap });
        box.history.push({ at: d.at ?? event.at, type: 'swap', side: swap.side, outItemId: swap.outItemId, inItemId: swap.inItemId });
      }
      break;
    }
    case 'box.disposed': {
      const box = state.boxes[d.boxId];
      if (box) {
        box.dispositions.push(d.disposition);
        const item = d.itemId ? state.items[d.itemId] : null;
        if (item) {
          item.disposition = d.disposition;
          item.history.push({ at: d.at ?? event.at, type: 'disposed', disposition: d.disposition });
        }
        box.history.push({ at: d.at ?? event.at, type: 'disposed', itemId: d.itemId ?? null, destination: d.disposition?.destination ?? null });
      }
      break;
    }

    case 'move.applied': {
      state.moves[d.move.id] = d.move;
      break;
    }
    case 'move.updated': {
      const move = state.moves[d.moveId];
      if (move) Object.assign(move, d.patch ?? {});
      break;
    }
    case 'hold.recorded': {
      state.holds.push(d.hold);
      break;
    }

    case 'yarn.registered': {
      state.yarnLots[d.lot.id] = d.lot;
      break;
    }
    case 'yarn.allocated': {
      state.allocations[d.allocation.id] = d.allocation;
      const lot = state.yarnLots[d.allocation.rollId];
      if (lot) {
        lot.status = 'reserved';
        lot.activeAllocationId = d.allocation.id;
      }
      break;
    }
    case 'yarn.issued': {
      const allocation = state.allocations[d.allocationId];
      if (allocation) {
        allocation.status = 'issued';
        allocation.issuedAt = d.at ?? event.at;
        allocation.machineId = d.machineId ?? null;
        allocation.bootId = d.boot ?? null;
      }
      const lot = state.yarnLots[d.rollId];
      if (lot) {
        lot.status = 'issued';
        lot.issuedTo = { machineId: d.machineId ?? null, bootId: d.boot ?? null, at: d.at ?? event.at, allocationId: d.allocationId };
      }
      break;
    }
    case 'yarn.released': {
      const allocation = state.allocations[d.allocationId];
      if (allocation) allocation.status = 'released';
      const lot = state.yarnLots[allocation?.rollId ?? d.rollId];
      if (lot && lot.activeAllocationId === d.allocationId) {
        lot.status = 'sealed';
        lot.activeAllocationId = null;
      }
      break;
    }

    case 'commitment.negotiated': {
      state.negotiations.push(d.negotiation);
      const delivery = state.deliveries[d.deliveryId];
      if (delivery) {
        delivery.status = d.patch?.status ?? delivery.status;
        if (d.patch?.deadlineAt !== undefined) delivery.deadlineAt = d.patch.deadlineAt;
        if (d.patch?.note) delivery.note = d.patch.note;
        if (Array.isArray(d.patch?.makeupTasks)) delivery.makeupTasks = d.patch.makeupTasks;
        if (d.patch?.waitingTail) delivery.waitingTail = d.patch.waitingTail;
      }
      break;
    }
    case 'fact.recorded': {
      state.facts.push({ at: event.at, ...d.fact });
      break;
    }
    default:
      // 未知事件类型不应发生；账本前向兼容时忽略。
      break;
  }
  state.seq = event.seq;
  return state;
}
