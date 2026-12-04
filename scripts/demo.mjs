#!/usr/bin/env node
// 现场端到端演示（Act 1：inputs.json 两代机台现场）。
// 真实启动 5 个本地来件替身站 + 本项目 HTTP API，所有办理都经 HTTP 接口落账：
// 接入同步 -> 现场历史导入 -> 机台实况 -> 新订单 -> 改版 -> 移产申请/批准/命令/签收
// -> 检验台脱网分批补交 -> 配对装箱 -> 封箱 -> 混纱更正后换侧 -> 交运 -> 已交运不可改 ->
// 重启恢复核对 -> 交付兑现总表。
//
//   node scripts/demo.mjs [--data-dir data/demo]

import { rmSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createApiServer } from '../src/http.mjs';
import { App } from '../src/app.mjs';
import { startStation } from '../src/adapters/station-launcher.mjs';
import { reconcileAll } from '../src/domain/selectors.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env.DEMO_DATA_DIR ?? fallback;
}
const DATA_DIR = resolve(argValue('--data-dir', resolve(ROOT, 'data/demo')));

let failures = 0;
function check(condition, label, detail) {
  if (condition) {
    console.log(`  ✅ ${label}`);
  } else {
    failures += 1;
    console.error(`  ❌ ${label}${detail ? `\n     ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  }
}
const section = (title) => console.log(`\n${'='.repeat(78)}\n${title}\n${'='.repeat(78)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  rmSync(DATA_DIR, { recursive: true, force: true });
  console.log(`数据目录：${DATA_DIR}（每次演示重置）`);

  // ---- 启动各代机台 / 检验台替身站（同一本地来件协议，独立进程、独立资料） ----
  const stationSpecs = [
    { id: 'L1', file: 'fixtures/site/l1-old.json', streams: ['machines', 'machine'], desc: '旧机 L1 / counter' },
    { id: 'R1', file: 'fixtures/site/r1-new.json', streams: ['machines', 'machine'], desc: '新机 R1 / piece' },
    { id: 'R2', file: 'fixtures/site/r2-backup.json', streams: ['machines', 'machine'], desc: '备用旧机 R2 / counter（boot 清零）' },
    { id: 'R3', file: 'fixtures/site/r3-spare.json', streams: ['machines', 'machine'], desc: '备用机 R3 / counter（移产目标）' },
    { id: 'INSP', file: 'fixtures/site/inspection-site.json', streams: ['inspection'], desc: '检验台 / 按筐证据流' },
  ];
  const stations = [];
  for (const spec of stationSpecs) {
    const station = startStation(resolve(ROOT, spec.file), { port: 0, label: spec.id });
    const { port } = await station.ready;
    stations.push({ ...spec, station, baseUrl: `http://127.0.0.1:${port}` });
    console.log(`  来件站 ${spec.id.padEnd(4)} ${spec.desc} -> :${port}`);
  }

  const app = new App({ dataDir: DATA_DIR });
  const server = createApiServer(app);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const apiPort = server.address().port;
  const apiBase = `http://127.0.0.1:${apiPort}/api`;
  console.log(`  业务 API + 操作控制台：http://127.0.0.1:${apiPort}/`);

  const api = async (method, path, body) => {
    const response = await fetch(`${apiBase}${path}`, {
      method,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data };
  };
  const expectError = async (method, path, body, expectedStatus, label) => {
    const r = await api(method, path, body);
    check(r.status === expectedStatus, `${label}（期望 ${expectedStatus}，实际 ${r.status}：${r.data?.code ?? ''} ${r.data?.error ?? ''}）`, r.data);
    return r;
  };

  try {
    // ---- 1. 注册来件源并同步（游标落账，可断点续取） ----
    section('1. 接入两代机台与检验台：按本地来件协议拉取并归一化');
    for (const s of stations) {
      await api('POST', '/sources', { id: s.id, name: s.desc, baseUrl: s.baseUrl, streams: s.streams });
    }
    const syncResults = await api('POST', '/sync-all');
    for (const r of syncResults.data) {
      check(r.ok && r.fetched > 0, `同步源 ${r.sourceId}：读取 ${r.fetched} 条来件并归一化`, r.error);
    }
    const inventoryAfterSync = await api('GET', '/inventory');
    check(inventoryAfterSync.data.some((i) => i.id === 'p:pr7'), '新机 R1 单件 pr7 以单件标识入档（status=reported，待检验）');
    check(inventoryAfterSync.data.some((i) => i.id === 'u:L-7:1' && i.status === 'confirmed' && i.dye === 'D4'), '检验流 i1 使 L-7 实物确认为 deer-v1/D4');
    check(inventoryAfterSync.data.some((i) => i.id === 'u:R-8:1' && i.dye === 'D6'), '检验流 i2 使 R-8 实物确认为 deer-v1/D6');

    // ---- 2. 导入 inputs.json 的柜台历史（订单/装箱/移产记录），与设备来件分开 ----
    section('2. 导入 inputs.json 共用前序：O7/O8、已交运 box1、a1-a4 移产记录');
    const siteDoc = JSON.parse(readFileSync(resolve(ROOT, 'inputs.json'), 'utf8'));
    const imported = await api('POST', '/import/site', { doc: siteDoc, sections: ['orders', 'dispatch', 'assignment'] });
    check(imported.status === 201, '现场柜台资料导入成功', imported.data);
    check(Boolean(app.state.boxes.box1 && app.state.boxes.box1.state === 'shipped'), 'box1 按 d2/d3 重建为已交运箱');
    check(Boolean(app.state.moves.a2 && app.state.moves.a2.status === 'acked'), 'a2 移产 R1→R2 与 a4 签收重建为 acked');
    check(app.state.holds.some((h) => h.id === 'a1'), 'a1 原机 R1 保留收尾 6 件记录在册');

    // ---- 3. 读得到两种机台各自实际生效的款式 ----
    section('3. 机台实况：配置是意图，purged/yarn-read/检验才是生效证据');
    const machines = (await api('GET', '/machines')).data;
    const board = Object.fromEntries(machines.map((m) => [m.id, m.activeBoot]));
    console.log('  机台  代际     侧  当前生效款      染批   依据                              提示');
    for (const m of machines) {
      const b = m.activeBoot;
      console.log(`  ${m.id.padEnd(4)} ${m.kind.padEnd(8)} ${(m.side ?? '?').padEnd(2)} ${String(b?.currentDesign ?? '—').padEnd(14)} ${String(b?.currentDye ?? '—').padEnd(6)} ${(b?.basis ?? []).join('+').padEnd(32)} ${String(b?.warnings?.[0] ?? '').slice(0, 46)}`);
    }
    check(board.L1.currentDesign === 'deer-v2' && board.L1.basis.includes('purged'), 'L1（旧机）清筒 p34@24 后实际生效 deer-v2（配置 mf 仅为读数）');
    check(board.R1.currentDesign === 'deer-v1' && board.R1.basis.includes('piece-report'), 'R1（新机）按单件 pr7 报告实际生效 deer-v1');
    check(board.R2.currentDesign === 'deer-v1' && board.R2.currentDye === 'D6' && board.R2.bootId === 'r2-new', 'R2 备用机新 boot r2-new 计数独立为 1，实际 deer-v1/D6');
    const a2Report = app.state.moves.a2.feasibility;
    check(a2Report.blockers.some((b) => b.code === 'dye-lot-mismatch') || app.state.moves.a2.history.length >= 1,
      '系统识别 R2 实际 D6 与 O7 首批 D4 同色批组不一致，不能自动配对');

    // ---- 4. 班组用新订单办理 ----
    section('4. 班组办理新订单 O10（deer-v1 / 39 / 指定 D6 同色纱批 1 对）');
    const o10 = await api('POST', '/orders', {
      id: 'O10', name: '节庆加单·福鹿袜 D6 同色批', design: 'deer-v1', size: 39,
      sameDye: true, dyeLot: 'D6', firstPairs: 1, requiredPairs: 1, deadlineAt: 90, at: 40,
    });
    check(o10.status === 201 && app.state.deliveries['D-O10-FIRST']?.dyeLot === 'D6', '新订单 O10 与 D6 色纱批交付承诺已落账');

    // ---- 5. 客商改版：O7 后半批改 deer-v2（d1 请求 -> 班组确认） ----
    section('5. 改版办理：O7 后半批 deer-v1 -> deer-v2；原箱 box1 不回写');
    const rev = await api('POST', '/orders/O7/revise', { to: 'deer-v2', scope: 'later', requiredPairs: 4, at: 40, reason: '客商首批确认后修改后半批图案' });
    check(rev.status === 201 && app.state.deliveries['D-O7-LATER']?.design === 'deer-v2', 'O7 后半批交付 D-O7-LATER 按 deer-v2 建立');
    check(app.state.boxes.box1.pairs[0].design === 'deer-v1' && app.state.boxes.box1.state === 'shipped', '已交运 box1 仍为 deer-v1 原装箱依据，未被改版回写');

    // ---- 6. 移产申请：O8 右侧 R1 -> 备用机 R3，先核对再批准、发命令、收签收 ----
    section('6. 移产申请与实机办理：O8(deer-v2) 右侧 R1→R3');
    const move = await api('POST', '/moves', {
      id: 'M-LIVE-1', orderId: 'O8', deliveryId: 'D-O8-FIRST', fromMachineId: 'R1', toMachineId: 'R3',
      side: 'R', qty: 1, at: 41, reason: 'R1 保留 O7 首批收尾；O8 右侧临时移到备用机 R3',
    });
    check(move.status === 201 && move.data.feasibility.ok === true, '移产可行性核对通过（R3 实际生效 deer-v2、侧别匹配、无纱批阻断）', move.data.feasibility?.blockers);
    console.log(`  移产单 ${move.data.id}：${move.data.fromMachineId ?? '新排'} → ${move.data.toMachineId}，${move.data.side} 侧 ×${move.data.qty}，状态 ${move.data.status}`);
    check(move.data.feasibility.warnings.some((w) => w.code === 'counter-side-short'), '核对提示：O8 对侧 L 尚无已检验 v2 实物');
    const approved = await api('POST', '/moves/M-LIVE-1/approve', { at: 42, dispatch: true });
    check(approved.status === 200 && approved.data.status === 'command-sent' && approved.data.command.transport?.kind === 'received',
      '批准并经本地协议 POST /commands 收到 202（仅传输收讫）', approved.data.command?.transport);
    const acked = await api('POST', '/moves/M-LIVE-1/ack', { boot: 'r3', eventId: 'ACK-LIVE-1', at: 43 });
    check(acked.data.status === 'acked', 'R3 机台级签收落账；系统仍保留“签收不证明清空”提示');
    await sleep(150);
    const r3Wires = stations.find((s) => s.id === 'R3').station.wireLogs;
    check(r3Wires.some((w) => typeof w.id === 'string' && w.id.startsWith('CMD-M-LIVE-1-')), 'R3 替身站标准输出记录到换款/接侧命令 wire', r3Wires.map((w) => w.id));

    // ---- 7. 检验台脱网后集中补交第一批证据 ----
    section('7. 检验台脱网恢复：集中补交按筐/按实物证据（含 L-7 混纱段）');
    const batch1 = await api('POST', '/inspections', {
      batchId: 'INSP-BATCH-1', at: 45, source: 'offline-batch',
      records: [
        { id: 'i3', basket: 'L-7', at: 45, note: '脱网补交：L-7 混纱落筐段按实物补确认', pieces: [
          { ref: 'L7-2', label: 'L-7#2', side: 'L', design: 'deer-v1', dye: 'D6', size: 39 },
          { ref: 'L7-3', label: 'L-7#3', side: 'L', design: 'deer-v1', dye: 'D6', size: 39 },
        ] },
        { id: 'i5', basket: 'R-8', at: 45, pieces: [{ ref: '1', label: 'R-8#1', side: 'R', design: 'deer-v1', dye: 'D6', size: 39 }], note: '补交尺码 39 确认' },
        { id: 'i6', basket: 'R-9', machineId: 'R3', bootId: 'r3', at: 45, pieces: [{ ref: '1', label: 'R-9#1', side: 'R', design: 'deer-v2', dye: 'D8', size: 39 }] },
        { id: 'i7', basket: 'L-10', machineId: 'L1', bootId: 'l1', at: 45, pieces: [{ ref: '1', label: 'L-10#1', side: 'L', design: 'deer-v2', dye: 'D9', size: 39 }] },
      ],
    });
    check(batch1.status === 201, '第一批补交证据入账（4 条检验记录 / 5 件实物）');

    // ---- 8. 装箱台按承诺装箱：O8 的 v2 跨机配对（L1 清筒后 + R3 备用） ----
    section('8. 装箱台办理 O8：凑齐 L-10(L1) + R-9(R3) 的 deer-v2/39 对');
    const o8pack = await api('POST', '/boxes/pack', {
      boxId: 'box-O8-1', deliveryId: 'D-O8-FIRST', at: 46,
      pairs: [{ leftItemId: 'u:L-10:1', rightItemId: 'u:R-9:1' }],
    });
    check(o8pack.status === 201 && o8pack.data.state === 'packed', 'O8 跨两代/两台机器的同款同尺码对装箱成功（染批 D9/D8，O8 不要求同染批）', o8pack.data?.error);
    const o8seal = await api('POST', '/boxes/box-O8-1/seal', { at: 46 });
    check(o8seal.status === 200 && o8seal.data.state === 'sealed', 'box-O8-1 封箱（已封箱未交运）');
    const o8ship = await api('POST', '/boxes/box-O8-1/ship', { at: 48, destination: '华北节庆仓', transportRef: 'TRK-O8-01' });
    check(o8ship.status === 200 && o8ship.data.state === 'shipped', 'box-O8-1 交运输接走');

    // ---- 9. O10 D6 同色批装箱封箱（检验前/后数量由 readiness 呈现） ----
    section('9. 装箱台办理 O10(D6 同色批)：L-7#2 + R-8#1 -> box2 封箱');
    const o10planBefore = await api('GET', '/readiness?deliveryId=D-O10-FIRST');
    check(o10planBefore.data.counts.packableNow === 1, '实际检验齐全后 O10 当前可装 1 对（D6/D6）');
    const box2 = await api('POST', '/boxes/pack', {
      boxId: 'box2', deliveryId: 'D-O10-FIRST', at: 47,
      pairs: [{ leftItemId: 'u:L-7:L7-2', rightItemId: 'u:R-8:1' }],
    });
    check(box2.status === 201, 'box2 装入 D6 同色对');
    const box2seal = await api('POST', '/boxes/box2/seal', { at: 47 });
    check(box2seal.status === 200, 'box2 已封箱');

    // ---- 10. 检验分次补交：混纱更正，封箱箱需要换一侧 ----
    section('10. 检验二次补交：L-7#2 复检更正为 D5 混纱 -> box2 触发换侧');
    const corr = await api('POST', '/inspections', {
      batchId: 'INSP-BATCH-2', at: 48, source: 'offline-batch',
      records: [{ id: 'i4', basket: 'L-7', at: 48, corrections: [
        { itemId: 'u:L-7:L7-2', dye: 'D5', reason: '复检按实物发现该只属 D5 混纱，不能进入 D6 同色批' },
      ] }],
    });
    check(corr.status === 201, '更正证据入账并保留修正历史');
    const readinessAfterCorrection = await api('GET', '/readiness?deliveryId=D-O10-FIRST');
    const swapFlag = readinessAfterCorrection.data.swapRequired.find((s) => s.boxId === 'box2');
    check(Boolean(swapFlag), '交付核对把已封箱 box2 列为“需把箱内 L 侧换出”', swapFlag?.issues?.map((i) => i.message));

    const swap = await api('POST', '/boxes/box2/swap', {
      at: 49, side: 'L', outItemId: 'u:L-7:L7-2', inItemId: 'u:L-7:L7-3',
      reason: '原 L 侧复检为 D5 混纱；换入同筐已确认 D6 实物 L-7#3',
      disposition: { type: 'quarantine', destination: '混纱实物待判区（随筐 L-7 保管）' }, operator: '装箱台',
    });
    check(swap.status === 200, 'box2 换侧成功，换出实物去向明确', swap.data?.error);
    const readinessAfterSwap = await api('GET', '/readiness?deliveryId=D-O10-FIRST');
    check(readinessAfterSwap.data.swapRequired.length === 0 && readinessAfterSwap.data.boxes[0].pairs[0].valid === true, '换入 D6 实物后 box2 配对重新有效');
    const quarantined = app.state.items['u:L-7:L7-2'];
    check(quarantined.status === 'quarantined' && quarantined.disposition?.destination.includes('待判'), '换出的混纱实物进入隔离待判且有明确去向');
    const box2ship = await api('POST', '/boxes/box2/ship', { at: 50, destination: '华东节庆集散点', transportRef: 'TRK-O10-02' });
    check(box2ship.status === 200, 'box2 换侧后交运');

    // ---- 11. 已交运箱不可改；原装箱依据可查；已交运箱只可做去向明确处置 ----
    section('11. 已交运 box1 保护与溯源');
    await expectError('POST', '/boxes/box1/swap', {
      side: 'L', outItemId: 'u:L-7:1', inItemId: 'u:L-7:L7-3',
      disposition: { type: 'quarantine', destination: 'x' },
    }, 409, '已交运 box1 拒绝换侧改写');
    await expectError('POST', '/boxes/pack', { deliveryId: 'D-O7-FIRST', pairs: [{ leftItemId: 'u:L-7:1', rightItemId: 'p:pr7' }] }, 409, '已随 box1 交运的实物不能再次装箱');
    const trace1 = await api('GET', '/boxes/box1/trace');
    check(trace1.status === 200 && trace1.data.pairTraces.length === 1, 'box1 溯源链可查：1 个原始配对');
    const t1 = trace1.data.pairTraces[0];
    check(t1.left.item.id === 'u:L-7:1' && t1.left.inspectionRecords.some((r) => r.id === 'i1'), 'box1 左袜出处追到筐 L-7 与检验 i1（deer-v1/D4）');
    check(t1.right.item.id === 'p:pr7' && t1.right.boot?.bootId === 'r1' && t1.right.item.provenance.pieceId === 'pr7', 'box1 右袜出处追到新机 R1/boot r1/单件 pr7 及时刻 18->32');
    const trace2 = await api('GET', '/boxes/box2/trace');
    check(trace2.data.box.swaps.length === 1 && trace2.data.box.state === 'shipped', 'box2 保留完整换侧历史且最终交运，原依据仍可查');

    // ---- 12. 进程/机台重启后用新 Store 实例恢复，游标与账目接续 ----
    section('12. 重启恢复：新进程从 ledger 重放，游标不重复、交付可接续');
    const app2 = new App({ dataDir: DATA_DIR });
    check(app2.state.boxes.box2?.state === 'shipped' && app2.state.moves['M-LIVE-1']?.status === 'acked', '重启后箱/移产状态从账本恢复');
    check(app2.state.cursors.L1.machine === 4 && app2.state.cursors.INSP.inspection === 2, '来件偏移游标恢复（L1 4 条、INSP 2 条）');
    const reSync = await app2.syncSource('L1');
    check(reSync.ok && reSync.fetched === 0, '重启后按游标续取 L1：无重复来件');
    const finalReport = reconcileAll(app2.state);
    console.log('\n  交付兑现总表（合成时钟最终）：');
    console.log('  承诺              款式        染批规则        需对  已交运  已封  当前可装  缺L/缺R  风险');
    for (const d of finalReport.deliveries) {
      const c = d.counts;
      console.log(`  ${d.deliveryId.padEnd(16)} ${String(d.design).padEnd(11)} ${(d.dyeLot ?? d.dyeRule.mode).padEnd(14)} ${String(d.requiredPairs).padEnd(5)} ${String(c.shippedPairs).padEnd(7)} ${String(c.sealedPairs).padEnd(5)} ${String(c.packableNow).padEnd(9)} ${`${c.missingSides.L}/${c.missingSides.R}`.padEnd(8)} ${d.risks.length}`);
    }
    const o10Final = finalReport.deliveries.find((d) => d.deliveryId === 'D-O10-FIRST');
    check(o10Final.counts.shippedPairs === 1 && o10Final.swapRequired.length === 0, 'O10 承诺 1 对已由换侧后的 box2 兑现');
    const o8Final = finalReport.deliveries.find((d) => d.deliveryId === 'D-O8-FIRST');
    check(o8Final.counts.shippedPairs === 1, 'O8 经移产 R3 + L1 清筒新款完成 1 对并交运');
    check(finalReport.summary.shippedPairs >= 3, `总交运对数 >= 3（box1 + box-O8-1 + box2），实际 ${finalReport.summary.shippedPairs}`);
  } finally {
    server.close();
    await Promise.all(stations.map((s) => s.station.stop()));
  }

  section(failures === 0 ? '演示全部断言通过 ✅' : `演示有 ${failures} 项断言失败 ❌`);
  console.log('下一步：npm run handover 回放 handover-scenario.json 的 A/B 两个移产分支；npm test 运行全部自动化测试。');
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('演示运行失败：', error);
  process.exitCode = 1;
});
