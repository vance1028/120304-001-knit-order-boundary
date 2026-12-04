// 只读查询与业务规则：机台实况、同规格配对、交付核对、移产可行性、实物溯源。
// 这些函数不写状态，供 HTTP/CLI/演示/测试共用。

export const SIDES = ['L', 'R'];

export function unitItemId(basketId, ref) {
  return `u:${basketId}:${ref}`;
}

/** 判定一个启动段（boot）当前实际生效的款式与证据链。 */
export function bootEffective(state, boot) {
  const machine = state.machines[boot.machineId];
  const evidenced = [];
  // 来自该段筐的检验确认实物；按落筐计数器判断属于清筒前还是清筒后段
  for (const basket of Object.values(state.baskets)) {
    if (basket.machineId === boot.machineId && basket.bootId === boot.bootId) {
      const counters = (basket.drops ?? []).map((d) => d.counter).filter((c) => typeof c === 'number');
      const segmentCounter = counters.length ? Math.max(...counters) : null;
      const prePurge = boot.purge?.counter != null && segmentCounter != null && segmentCounter <= boot.purge.counter;
      for (const item of Object.values(state.items)) {
        if (item.basketId === basket.id && item.design) {
          evidenced.push({ design: item.design, dye: item.dye, itemId: item.id, via: 'inspection', at: lastEvidenceAt(item), segmentCounter, prePurge });
        }
      }
    }
  }
  // 新机台单件报告
  for (const p of boot.pieces ?? []) {
    const item = state.items[`p:${p.pieceId}`];
    if (item?.design) evidenced.push({ design: item.design, dye: item.dye, itemId: item.id, via: 'piece-report', at: p.dropped ?? p.started ?? null, segmentCounter: null, prePurge: null });
  }
  evidenced.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const lastEvidence = evidenced.at(-1) ?? null;

  const result = {
    machineId: boot.machineId,
    bootId: boot.bootId,
    generation: machine?.kind ?? 'unknown',
    side: machine?.side ?? null,
    counterMax: boot.counterMax,
    commandDesign: boot.config?.design ?? null,
    commandAt: boot.config?.at ?? null,
    purge: boot.purge ?? null,
    yarnDye: boot.yarn?.dye ?? null,
    yarnAt: boot.yarn?.at ?? null,
    tail: boot.tail ?? null,
    lastEvidence,
    evidencedDesigns: [...new Set(evidenced.map((e) => e.design))],
    prePurgeEvidence: evidenced.filter((e) => e.prePurge),
    currentDesign: null,
    currentDye: boot.yarn?.dye ?? lastEvidence?.dye ?? null,
    basis: [],
    confidence: 'unknown',
    warnings: [],
  };

  if (boot.purge && boot.config?.design) {
    // 有实际清筒证据（purged）+ 换款配置读数：清筒后段按新配置生效。
    result.currentDesign = boot.config.design;
    result.basis = ['configured', 'purged'];
    result.confidence = 'high';
    const oldTail = result.prePurgeEvidence.filter((e) => e.design !== boot.config.design);
    if (oldTail.length) {
      result.warnings.push(`清筒边界 counter=${boot.purge.counter} 之前的落筐段仍有旧款证据：${oldTail.map((e) => `${e.design}(${e.itemId},counter=${e.segmentCounter})`).join('、')}；这些针筒旧尾不得按换款后配置计入新批`);
    }
  } else if (lastEvidence) {
    result.currentDesign = lastEvidence.design;
    result.basis = [lastEvidence.via];
    result.confidence = lastEvidence.via === 'inspection' ? 'high' : 'medium';
  } else if (boot.config?.design) {
    result.currentDesign = boot.config.design;
    result.basis = ['configured-only'];
    result.confidence = 'intent-only';
    result.warnings.push('只有配置/命令读数，没有清筒或成品证据：命令签收不证明针筒已清空，不能按该款式确认产出');
  }

  if (boot.tail?.status === 'started-not-dropped') {
    result.warnings.push(`针筒内仍有已开工未落筐的${boot.tail.design ?? '旧款'}尾段（数量不明），换款后不得按新机台配置入新批`);
  }
  if (boot.yarn?.dye && lastEvidence?.dye && boot.yarn.dye !== lastEvidence.dye) {
    result.warnings.push(`纱线通道读数染批 ${boot.yarn.dye} 与已确认实物染批 ${lastEvidence.dye} 不一致，存在混纱风险`);
  }
  return result;
}

function lastEvidenceAt(item) {
  const last = item.evidence?.at(-1);
  return last?.at ?? item.history?.at?.(-1) ?? null;
}

export function machineStatus(state, machineId) {
  const machine = state.machines[machineId];
  if (!machine) return null;
  const boots = Object.values(state.boots).filter((b) => b.machineId === machineId);
  return {
    ...machine,
    boots: boots.map((b) => bootEffective(state, b)),
    activeBoot: boots.map((b) => bootEffective(state, b)).at(-1) ?? null,
  };
}

export function allMachineStatus(state) {
  return Object.keys(state.machines).map((id) => machineStatus(state, id));
}

/** 交付承诺的染批规则。 */
export function dyeRuleOf(delivery, order) {
  if (delivery.dyeLot) return { mode: 'lot-fixed', dyeLot: delivery.dyeLot };
  if (order?.sameDye) return { mode: 'same-pair', dyeLot: null };
  return { mode: 'any', dyeLot: null };
}

export function sizeCompatible(item, delivery) {
  if (delivery.size == null || item.size == null) return true;
  return Number(item.size) === Number(delivery.size);
}

export function dyeCompatible(left, right, rule) {
  if (rule.mode === 'any') return true;
  if (rule.mode === 'lot-fixed') {
    return left.dye != null && right.dye != null && left.dye === rule.dyeLot && right.dye === rule.dyeLot;
  }
  // same-pair：同一对必须同一色纱批；染批未知不能自动配对
  return left.dye != null && right.dye != null && left.dye === right.dye;
}

export function pairIssues(state, pair, delivery, order) {
  const issues = [];
  const left = state.items[pair.leftItemId];
  const right = state.items[pair.rightItemId];
  if (!left || !right) {
    issues.push({ code: 'item-missing', message: '配对中的实物条目不存在' });
    return issues;
  }
  if (pair.design && delivery.design && pair.design !== delivery.design) {
    issues.push({ code: 'design-mismatch', message: `配对款式 ${pair.design} 与承诺款式 ${delivery.design} 不一致` });
  }
  if (left.design !== right.design) issues.push({ code: 'design-mismatch', message: `左右版型不一致：${left.design} / ${right.design}` });
  if (!sizeCompatible(left, delivery) || !sizeCompatible(right, delivery)) {
    issues.push({ code: 'size-mismatch', message: `尺码不一致：实物 ${left.size}/${right.size}，承诺 ${delivery.size}` });
  }
  const rule = dyeRuleOf(delivery, order);
  if (!dyeCompatible(left, right, rule)) {
    issues.push({
      code: 'dye-mismatch',
      message: rule.mode === 'lot-fixed'
        ? `客商指定同色纱批 ${rule.dyeLot}，实物染批为 ${left.dye} / ${right.dye}`
        : `同色档要求一对同染批，实物染批为 ${left.dye} / ${right.dye}`,
    });
  }
  if (left.status !== 'confirmed' || right.status !== 'confirmed') {
    issues.push({ code: 'not-inspected', message: '存在未经检验确认的实物' });
  }
  if (left.disposition || right.disposition) {
    issues.push({ code: 'disposed', message: '配对实物已被处置/隔离' });
  }
  return issues;
}

/**
 * 在已检验、未入箱、未被其他计划箱预留的实物中，按 款式/尺码/染批 做左右最大配对。
 * 返回可装配对、同规格但缺对的落选实物，以及版型/尺码/染批不一致的候选
 * （后者只能留待补做或走其他承诺，绝不自动配对）。
 */
export function matchAvailable(state, delivery) {
  const order = state.orders[delivery.orderId];
  const rule = dyeRuleOf(delivery, order);
  const deliveryBoxIds = new Set(
    Object.values(state.boxes).filter((b) => b.deliveryId === delivery.id).map((b) => b.id),
  );
  const pool = Object.values(state.items).filter((it) => {
    if (it.status !== 'confirmed') return false;
    if (it.boxId) return false;
    if (it.reservation?.boxId && !deliveryBoxIds.has(it.reservation.boxId)) return false;
    if (it.disposition) return false;
    return it.side === 'L' || it.side === 'R';
  });

  const incompatible = [];
  const candidates = [];
  for (const it of pool) {
    const reasons = [];
    if (it.design !== delivery.design) reasons.push(`版型不一致（实物 ${it.design ?? '未知'} / 承诺 ${delivery.design}）`);
    if (!sizeCompatible(it, delivery)) reasons.push(`尺码不一致（实物 ${it.size ?? '未知'} / 承诺 ${delivery.size ?? '未知'}）`);
    if (rule.mode === 'lot-fixed' && it.dye !== rule.dyeLot) reasons.push(`染批不在客商指定色纱批 ${rule.dyeLot}（实物 ${it.dye ?? '未知'}）`);
    if (rule.mode === 'same-pair' && it.dye == null) reasons.push('染批证据缺失，无法确认同色档');
    if (reasons.length) incompatible.push({ itemId: it.id, side: it.side, design: it.design, dye: it.dye, reason: reasons.join('；') });
    else candidates.push(it);
  }

  const byDye = new Map();
  for (const it of candidates) {
    const key = rule.mode === 'any' ? '__any__' : (it.dye ?? '__unknown__');
    if (!byDye.has(key)) byDye.set(key, { dye: key === '__any__' ? null : key === '__unknown__' ? null : key, L: [], R: [] });
    byDye.get(key)[it.side].push(it);
  }

  const pairs = [];
  const leftover = [];
  for (const group of byDye.values()) {
    const usable = rule.mode === 'any' ? true : group.dye != null;
    const lList = [...group.L].sort((a, b) => a.id.localeCompare(b.id));
    const rList = [...group.R].sort((a, b) => a.id.localeCompare(b.id));
    const n = usable ? Math.min(lList.length, rList.length) : 0;
    for (let i = 0; i < n; i += 1) {
      const left = lList[i];
      const right = rList[i];
      pairs.push({
        leftItemId: left.id,
        rightItemId: right.id,
        design: left.design,
        dye: left.dye,
        size: left.size ?? right.size ?? delivery.size ?? null,
        evidence: [left.evidence?.at(-1)?.inspectionId, right.evidence?.at(-1)?.inspectionId].filter(Boolean),
      });
    }
    for (const it of lList.slice(n)) {
      leftover.push({ itemId: it.id, side: 'L', design: it.design, dye: it.dye, reason: usable ? '缺少同规格右侧' : '染批证据不足或不在指定色纱批' });
    }
    for (const it of rList.slice(n)) {
      leftover.push({ itemId: it.id, side: 'R', design: it.design, dye: it.dye, reason: usable ? '缺少同规格左侧' : '染批证据不足或不在指定色纱批' });
    }
  }
  return { pairs, leftover, incompatible, rule };
}

/** 核对单个交付承诺：已装箱/封箱/交运、当前可装、缺侧、需换箱、风险。 */
export function reconcileDelivery(state, deliveryId) {
  const delivery = state.deliveries[deliveryId];
  if (!delivery) return null;
  const order = state.orders[delivery.orderId];
  const boxes = Object.values(state.boxes)
    .filter((b) => b.deliveryId === deliveryId)
    .sort((a, b) => (a.createdSeq ?? 0) - (b.createdSeq ?? 0));

  let shippedPairs = 0;
  let sealedPairs = 0;
  let packedPairs = 0;
  const swapRequired = [];
  const boxReports = boxes.map((box) => {
    const pairReports = box.pairs.map((p) => {
      const issues = pairIssues(state, p, delivery, order);
      if (box.state !== 'shipped' && issues.some((i) => ['dye-mismatch', 'design-mismatch', 'size-mismatch', 'not-inspected', 'disposed'].includes(i.code))) {
        swapRequired.push({ boxId: box.id, pairId: p.id, side: issues.some((i) => i.code === 'dye-mismatch' || i.code === 'design-mismatch') ? 'L/R' : null, issues });
      }
      return { pairId: p.id, leftItemId: p.leftItemId, rightItemId: p.rightItemId, design: p.design, dye: p.dye, valid: issues.length === 0, issues };
    });
    const count = box.pairs.length;
    if (box.state === 'shipped') shippedPairs += count;
    else if (box.state === 'sealed') sealedPairs += count;
    else if (box.state === 'packed') packedPairs += count;
    return {
      boxId: box.id,
      state: box.state,
      destination: box.destination ?? null,
      shippedAt: box.shippedAt ?? null,
      pairCount: count,
      pairs: pairReports,
      swaps: box.swaps ?? [],
    };
  });

  const matching = matchAvailable(state, delivery);
  const availablePairs = matching.pairs.length;
  const committedPairs = shippedPairs + sealedPairs + packedPairs;
  const requiredPairs = delivery.requiredPairs ?? committedPairs + availablePairs;
  const remainingAfterCommitted = Math.max(0, requiredPairs - committedPairs);

  // 缺侧统计：自由池 + 已预留到本交付计划箱的实物
  const sideBalance = { L: 0, R: 0 };
  for (const it of Object.values(state.items)) {
    const inThisDelivery = it.reservation && boxes.some((b) => b.id === it.reservation.boxId);
    const free = !it.boxId && !it.reservation;
    if ((free || inThisDelivery) && it.status === 'confirmed' && it.design === delivery.design && sizeCompatible(it, delivery)) {
      if (it.side === 'L' || it.side === 'R') sideBalance[it.side] += 1;
    }
  }
  const missingSides = {
    L: Math.max(0, remainingAfterCommitted - sideBalance.L),
    R: Math.max(0, remainingAfterCommitted - sideBalance.R),
  };

  return {
    deliveryId,
    orderId: delivery.orderId,
    orderName: order?.name ?? order?.id ?? delivery.orderId,
    design: delivery.design,
    size: delivery.size ?? order?.size ?? null,
    dyeRule: dyeRuleOf(delivery, order),
    dyeLot: delivery.dyeLot ?? null,
    requiredPairs,
    status: delivery.status,
    deadlineAt: delivery.deadlineAt ?? null,
    note: delivery.note ?? null,
    waitingTail: delivery.waitingTail ?? null,
    makeupTasks: delivery.makeupTasks ?? [],
    boxes: boxReports,
    counts: {
      requiredPairs,
      shippedPairs,
      sealedPairs,
      packedPairs,
      plannedBoxes: boxes.filter((b) => b.state === 'planned').length,
      committedPairs,
      availablePairs,
      packableNow: availablePairs,
      remainingPairs: remainingAfterCommitted,
      freeLeft: sideBalance.L,
      freeRight: sideBalance.R,
      missingSides,
    },
    nextPacking: matching.pairs,
    leftover: matching.leftover,
    incompatible: matching.incompatible,
    swapRequired,
    risks: buildDeliveryRisks(state, delivery, boxReports, swapRequired),
  };
}

function buildDeliveryRisks(state, delivery, boxReports, swapRequired) {
  const risks = [];
  for (const sr of swapRequired) {
    risks.push({ level: 'blocker', code: 'sealed-box-swap', message: `箱 ${sr.boxId} 存在失效配对，需把问题一侧换出后才能交运`, ...sr });
  }
  for (const box of boxReports) {
    if (box.state === 'shipped') continue;
    if (box.state === 'sealed' && delivery.deadlineAt != null && state.clock > delivery.deadlineAt) {
      risks.push({ level: 'warn', code: 'deadline-passed', message: `箱 ${box.boxId} 已封箱但已过承诺时刻 ${delivery.deadlineAt}` });
    }
  }
  const tailMachines = Object.values(state.boots).filter((b) => b.tail && b.tail.design === delivery.design);
  if (tailMachines.length) {
    risks.push({
      level: 'info',
      code: 'old-tail-pending',
      message: `原机 ${tailMachines.map((b) => `${b.machineId}/${b.bootId}`).join('、')} 针筒内可能有 ${delivery.design} 旧尾段，须检验确认后才可配给保留交付`,
    });
  }
  return risks;
}

export function reconcileAll(state) {
  const deliveries = Object.keys(state.deliveries).map((id) => reconcileDelivery(state, id));
  const summary = deliveries.reduce((acc, r) => {
    acc.packablePairs += r.counts.packableNow;
    acc.swapRequiredBoxes += r.swapRequired.length;
    acc.missingL += r.counts.missingSides.L;
    acc.missingR += r.counts.missingSides.R;
    acc.shippedPairs += r.counts.shippedPairs;
    acc.sealedPairs += r.counts.sealedPairs;
    return acc;
  }, { packablePairs: 0, swapRequiredBoxes: 0, missingL: 0, missingR: 0, shippedPairs: 0, sealedPairs: 0 });
  return { clock: state.clock, summary, deliveries };
}

/** 移产/保留收尾前的核对：目标机台实况、纱占用、另一侧实物、对下一次装箱与已封箱的影响。 */
export function evaluateMove(state, input) {
  const { orderId, deliveryId, fromMachineId, toMachineId, side, qty = 1 } = input;
  const order = state.orders[orderId];
  const delivery = state.deliveries[deliveryId]
    ?? Object.values(state.deliveries).find((d) => d.orderId === orderId && d.status !== 'closed')
    ?? null;
  const blockers = [];
  const warnings = [];
  const checks = {};

  const target = state.machines[toMachineId];
  checks.targetMachine = target ? machineStatus(state, toMachineId) : null;
  if (!target) blockers.push({ code: 'unknown-target', message: `备用机台 ${toMachineId} 未登记` });
  if (target && target.side !== '*' && target.side && side && target.side !== side) {
    blockers.push({ code: 'side-mismatch', message: `机台 ${toMachineId} 是 ${target.side} 侧机，不能接 ${side} 侧` });
  }

  const targetBoot = checks.targetMachine?.activeBoot ?? null;
  if (targetBoot) {
    checks.targetEffectiveDesign = targetBoot.currentDesign;
    if (delivery?.design && targetBoot.currentDesign && targetBoot.currentDesign !== delivery.design) {
      blockers.push({
        code: 'design-mismatch',
        message: `机台 ${toMachineId} 当前实际生效款式为 ${targetBoot.currentDesign}，与承诺款 ${delivery.design} 不一致；须先办理换款并取得清筒(purged)或纱线通道(yarn-read)实证`,
        basis: targetBoot.basis,
      });
    } else if (delivery?.design && !targetBoot.currentDesign) {
      warnings.push({ code: 'target-no-evidence', message: `机台 ${toMachineId} 尚无款式证据，换款命令签收不证明清空` });
    }
    if (delivery?.dyeLot && targetBoot.currentDye && targetBoot.currentDye !== delivery.dyeLot) {
      blockers.push({ code: 'dye-lot-mismatch', message: `机台 ${toMachineId} 纱线/实物染批为 ${targetBoot.currentDye}，客商指定同色纱批 ${delivery.dyeLot}` });
    }
    for (const w of targetBoot.warnings) warnings.push({ code: 'machine-warning', message: `[${toMachineId}] ${w}` });
  }

  const from = fromMachineId ? machineStatus(state, fromMachineId) : null;
  checks.sourceMachine = from;
  if (from) {
    const tailBoots = from.boots.filter((b) => b.tail?.status === 'started-not-dropped' || b.warnings.some((w) => w.includes('旧款')));
    if (tailBoots.length) {
      warnings.push({
        code: 'source-tail-risk',
        message: `原机 ${fromMachineId} 可能仍有已开工旧款尾段（${tailBoots.map((b) => b.bootId).join(',')}）：旧尾经检验确认后只能配给此前保留的交付，不得随换款进入新批`,
      });
    }
  }

  // 纱卷占用核对
  const dyeLot = delivery?.dyeLot;
  if (dyeLot) {
    const rolls = Object.values(state.yarnLots).filter((y) => y.dye === dyeLot);
    checks.yarnRolls = rolls.map((y) => ({ id: y.id, dye: y.dye, status: y.status, activeAllocationId: y.activeAllocationId ?? null }));
    const occupied = rolls.filter((y) => y.status === 'reserved' || y.status === 'issued');
    const free = rolls.filter((y) => y.status === 'sealed');
    if (free.length === 0 && occupied.length > 0) {
      const alloc = state.allocations[occupied[0].activeAllocationId];
      blockers.push({
        code: 'yarn-occupied',
        message: `色纱批 ${dyeLot} 的已确认纱卷已被占用（${alloc?.targetId ?? occupied[0].id}，状态 ${occupied[0].status}）；占用不能同时生效，须先协商变更或释放`,
      });
    } else if (free.length === 0) {
      blockers.push({ code: 'yarn-missing', message: `没有已登记的 ${dyeLot} 色纱卷` });
    }
  }

  // 另一侧可用实物核对
  if (delivery) {
    const report = reconcileDelivery(state, delivery.id);
    checks.reconciliation = {
      requiredPairs: report.counts.requiredPairs,
      committedPairs: report.counts.committedPairs,
      availablePairs: report.counts.availablePairs,
      freeLeft: report.counts.freeLeft,
      freeRight: report.counts.freeRight,
      missingSides: report.counts.missingSides,
      nextPacking: report.nextPacking,
    };
    const counterpart = side === 'L' ? 'R' : 'L';
    const counterpartReady = side === 'L' ? report.counts.freeRight : report.counts.freeLeft;
    if (counterpartReady < qty) {
      warnings.push({
        code: 'counter-side-short',
        message: `本次移产 ${side} 侧 ${qty} 件，但对侧 ${counterpart} 侧当前只有 ${counterpartReady} 件已检验可用；需要同步补做/等待`,
      });
    }
    checks.impact = {
      swapRequiredBoxes: report.swapRequired.map((s) => s.boxId),
      atRiskSealedBoxes: report.boxes.filter((b) => b.state === 'sealed' && b.pairs.some((p) => !p.valid)).map((b) => b.boxId),
      nextPackingCandidates: report.nextPacking.map((p) => ({ left: p.leftItemId, right: p.rightItemId, dye: p.dye })),
      shippedBoxesUntouched: report.boxes.filter((b) => b.state === 'shipped').map((b) => b.boxId),
    };
    if (checks.impact.atRiskSealedBoxes.length) {
      warnings.push({ code: 'sealed-box-risk', message: `已封箱但配对失效的箱：${checks.impact.atRiskSealedBoxes.join('、')}，需换侧后才能交运` });
    }
  }

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    checks,
    evaluatedAt: state.clock,
  };
}

/** 每批匹配的实物出处：箱 -> 对 -> 实物 -> 检验/机台证据。 */
export function traceBox(state, boxId) {
  const box = state.boxes[boxId];
  if (!box) return null;
  const delivery = state.deliveries[box.deliveryId] ?? null;
  const pairTraces = box.pairs.map((p) => ({
    pairId: p.id,
    design: p.design,
    dye: p.dye,
    size: p.size ?? null,
    left: traceItem(state, p.leftItemId),
    right: traceItem(state, p.rightItemId),
  }));
  const relatedInspectionIds = new Set(
    pairTraces.flatMap((pt) => [
      ...(pt.left?.item?.evidence ?? []).map((e) => e.inspectionId),
      ...(pt.right?.item?.evidence ?? []).map((e) => e.inspectionId),
    ]),
  );
  const relatedInspections = [...relatedInspectionIds].map((id) => state.inspections[id]).filter(Boolean);
  const relatedMoves = Object.values(state.moves).filter((m) =>
    box.pairs.some((p) => [p.leftItemId, p.rightItemId].some((iid) => state.items[iid]?.machineId === m.toMachineId || state.items[iid]?.machineId === m.fromMachineId)),
  );
  const pairDyes = new Set(pairTraces.flatMap((pt) => [pt.left?.item?.dye, pt.right?.item?.dye].filter(Boolean)));
  const relatedYarn = Object.values(state.allocations).filter((a) => pairDyes.has(state.yarnLots[a.rollId]?.dye));
  return {
    box,
    delivery,
    order: delivery ? state.orders[delivery.orderId] ?? null : null,
    pairTraces,
    inspections: relatedInspections,
    moves: relatedMoves,
    yarnAllocations: relatedYarn,
  };
}

export function traceItem(state, itemId) {
  const item = state.items[itemId];
  if (!item) return null;
  const basket = item.basketId ? state.baskets[item.basketId] : null;
  const machine = item.machineId ? state.machines[item.machineId] : null;
  const boot = item.machineId && item.bootId ? state.boots[`${item.machineId}::${item.bootId}`] : null;
  return {
    item,
    basket,
    machine,
    boot: boot ? { bootId: boot.bootId, counterMax: boot.counterMax, purge: boot.purge, yarn: boot.yarn } : null,
    inspectionRecords: (item.evidence ?? []).map((e) => state.inspections[e.inspectionId] ?? e),
    box: item.boxId ? state.boxes[item.boxId]?.id ?? item.boxId : null,
  };
}
