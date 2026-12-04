#!/usr/bin/env node
// 回放 handover-scenario.json 的 A/B 两组后续（各自独立数据目录，与 inputs.json 历史分开）。
// 打印：共用前序后的决策区分、备用机补侧“检验前/检验后”可装/补做/换箱数量、最终兑现与占用。
// 带内置断言；任何关键不变量不满足时退出码非 0。
//
//   node scripts/handover.mjs [--branch A|B|all] [--base-dir data]

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScenarioDoc, runHandoverBranch } from '../src/scenario/handover.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}
const branchArg = String(argValue('--branch', 'all')).toUpperCase();
const baseDir = resolve(argValue('--base-dir', resolve(ROOT, 'data')));

let failures = 0;
function assert(cond, label, detail) {
  if (cond) console.log(`  ✅ ${label}`);
  else { failures += 1; console.error(`  ❌ ${label}${detail ? ` :: ${JSON.stringify(detail)}` : ''}`); }
}

function fmtCount(c) {
  return `需${c.requiredPairs} 交${c.shippedPairs} 封${c.sealedPairs} 可装${c.packableNow} 缺L${c.missingSides.L}/缺R${c.missingSides.R}`;
}

function printPhase(title, report) {
  console.log(`  —— ${title}（合成时钟 at=${report.at}）`);
  for (const [name, r] of [['旧单 box-O/D-OLD', report.old], ['新单 box-N/D-NEW', report.new]]) {
    if (!r) continue;
    console.log(`     ${name}: 状态=${r.status} 款式=${r.design} 染批规则=${r.dyeLot ?? r.dyeRule.mode} | ${fmtCount(r.counts)} | 需换侧箱=${r.swapRequired}`);
    if (r.nextPacking.length) {
      for (const p of r.nextPacking) console.log(`        可配对：${p.left} + ${p.right}（染批 ${p.dye}）`);
    }
    if (r.makeupTasks?.length) console.log(`        补做任务：${r.makeupTasks.map((t) => `${t.side}侧×${t.qty}（携带 ${t.carryItemId}）`).join('；')}`);
    if (r.waitingTail) console.log(`        等待旧尾：${r.waitingTail.machineId}/${r.waitingTail.boot}`);
  }
}

function render(result) {
  console.log(`\n${'#'.repeat(80)}\n分支 ${result.branch}：${result.branchLabel}\n${'#'.repeat(80)}`);
  console.log('\n办理步骤（脚本事件 -> 项目实际动作）：');
  for (const s of result.steps) {
    console.log(`  at=${String(s.at).padEnd(3)} ${s.kind.padEnd(28)} -> ${s.mapped}${s.subject ? `（${s.subject}）` : ''}`);
  }
  console.log('\n关键核对快照（实际检验前后分别呈现）：');
  const byPhase = new Map();
  for (const pr of result.phaseReports) {
    if (!byPhase.has(pr.phase)) byPhase.set(pr.phase, pr);
  }
  for (const [phase, pr] of byPhase) printPhase(phase, pr);

  console.log('\n最终结果：');
  console.log(`  箱状态：${JSON.stringify(result.result.boxStates)}`);
  console.log(`  已交出：${result.result.shippedBoxes.join(', ') || '无'}`);
  console.log(`  纱卷 D7：${JSON.stringify(result.result.yarnRoll)}`);
  console.log(`  纱占用：${result.result.allocations.map((a) => `${a.id}->${a.target}[${a.status}]`).join('；') || '无'}`);
  console.log(`  移产单：${result.result.moves.map((m) => `${m.id}/${m.orderId}/${m.side}侧 ${m.from ?? '新排'}->${m.to} ${m.status} feasible=${m.feasible}${m.blockers.length ? ` blockers=${m.blockers.join(',')}` : ''}`).join('\n          ')}`);
  console.log(`  协商记录：${result.result.negotiations.map((n) => `${n.deliveryId}:${n.action}@${n.at}`).join('；') || '无'}`);
  console.log(`  补确认请求：${result.result.inspectionRequests.join(', ') || '无'}`);
}

async function assertBranchA(r) {
  console.log('\n断言 分支 A（D7 保旧单 -> 旧单移产备用机 -> box-O 按时交出；新单接受补做）：');
  assert(r.result.shippedBoxes.includes('box-O'), 'box-O 已装箱并交运', r.result.boxStates);
  assert(!r.result.shippedBoxes.includes('box-N') && r.result.boxStates['box-N'] === 'planned', 'box-N 未交运，仍为计划箱', r.result.boxStates);
  const boxO = r.store.state.boxes['box-O'];
  assert(boxO.pairs[0].leftItemId === 'u:B-OLD-LEFT:old-left-D7' && boxO.pairs[0].rightItemId === 'u:B-SPARE-A:right-D7', 'box-O 配对 = 合同已就绪左侧 + 备用机检验后的 right-D7');
  assert(boxO.pairs[0].dye === 'D7' && boxO.pairs[0].design === 'deer-classic', 'box-O 一对同为 deer-classic/D7');
  assert(r.result.allocations.length === 1 && r.result.allocations[0].status === 'issued' && r.result.yarnRoll.status === 'issued', 'D7 同一卷只发生一次领料占用（互斥生效）');
  assert(r.result.negotiations.some((n) => n.deliveryId === 'D-NEW' && n.action === 'accept-makeup'), 'D-NEW/box-N 登记接受补做槽位');
  const makeup = r.store.state.deliveries['D-NEW'].makeupTasks;
  assert(Array.isArray(makeup) && makeup[0].side === 'L' && r.store.state.items['u:B-NEW-RIGHT:new-right-D7'].boxId == null, 'box-N 已检右侧保留、缺失左侧列入补做');
  const before = r.phaseReports.find((p) => p.phase === 'before-inspection');
  const after = r.phaseReports.find((p) => p.phase === 'after-inspection');
  assert(before.old.counts.packableNow === 0 && before.old.counts.committedPairs === 0, '检验前 box-O 可装 0 对（右侧在制未检）', before.old.counts);
  assert(after.old.counts.packableNow === 1, '检验后 box-O 可装 1 对', after.old.counts);
  assert(r.store.state.inspections['INSP-A-RIGHT']?.units[0].itemId === 'u:B-SPARE-A:right-D7', '检验证据可追到备用机筐 B-SPARE-A 与实物 right-D7');
  const { traceBox } = await import('../src/domain/selectors.mjs');
  const trace = traceBox(r.store.state, 'box-O');
  assert(trace.inspections.some((i) => i.id === 'INSP-A-RIGHT') && trace.yarnAllocations.length === 1, 'box-O 溯源链含检验证据与 D7 纱占用');
}

async function assertBranchB(r) {
  console.log('\n断言 分支 B（旧单延期等原机尾；D7 给新单备用机另开组 -> box-N 提前交出；旧尾待检）：');
  assert(r.result.shippedBoxes.includes('box-N'), 'box-N 已装箱并交运（at26，早于期限 27）', r.result.boxStates);
  assert(!r.result.shippedBoxes.includes('box-O') && r.result.boxStates['box-O'] === 'planned', 'box-O 未交运，保持计划/延期状态', r.result.boxStates);
  const boxN = r.store.state.boxes['box-N'];
  assert(boxN.pairs[0].leftItemId === 'u:B-SPARE-B:left-D7' && boxN.pairs[0].rightItemId === 'u:B-NEW-RIGHT:new-right-D7', 'box-N 配对 = 备用机检验后的 left-D7 + 合同已就绪右侧');
  assert(boxN.pairs[0].design === 'deer-festive-v2' && boxN.pairs[0].dye === 'D7', 'box-N 一对同为改版后 deer-festive-v2/D7');
  assert(r.store.state.deliveries['D-OLD'].status === 'delayed' && r.store.state.deliveries['D-OLD'].waitingTail?.boot === 'boot-old', 'D-OLD 经 delayed-approved 延期并绑定原机旧尾等待');
  assert(r.result.inspectionRequests.includes('IR-OLD-TAIL'), 'at27 生成旧尾补确认请求 IR-OLD-TAIL');
  assert(r.result.allocations.length === 1 && r.result.allocations[0].target === 'move:MOVE-B', 'D7 卷唯一占用给新单 MOVE-B，未同时占用给旧单');
  assert(r.store.state.moves['M-OLD'] === undefined && r.store.state.boots['M-OLD::boot-old']?.tail?.status === 'started-not-dropped', '原机 boot-old 针筒旧尾事实在册但未生成任何可装箱实物');
  const before = r.phaseReports.find((p) => p.phase === 'before-inspection');
  const after = r.phaseReports.find((p) => p.phase === 'after-inspection');
  assert(before.new.counts.packableNow === 0, '检验前 box-N 可装 0 对（左侧在制未检）', before.new.counts);
  assert(after.new.counts.packableNow === 1, '检验后 box-N 可装 1 对', after.new.counts);
  const decision = r.phaseReports.find((p) => p.phase === 'after-decision');
  assert(decision.old.status === 'delayed' && decision.new.status === 'open', '决策当刻区分：旧单=等旧尾；新单=备用机可另开配对组');
  // 续接：旧尾事后补交检验 -> box-O 立即具备 1 对可装
  const { submitInspection } = await import('../src/domain/operations.mjs');
  submitInspection(r.store, { at: 28, source: 'inspection', records: [{
    id: 'INSP-B-TAIL', basket: 'B-OLD-TAIL', machineId: 'M-OLD', bootId: 'boot-old', at: 28,
    pieces: [{ ref: 'tail-right-D7', side: 'R', design: 'deer-classic', dye: 'D7', size: 39 }],
  }] });
  const { reconcileDelivery } = await import('../src/domain/selectors.mjs');
  const later = reconcileDelivery(r.store.state, 'D-OLD');
  assert(later.counts.packableNow === 1, '旧尾分次补交检验后，box-O 可与已就绪左侧配对续交付', later.counts);
}

const doc = await loadScenarioDoc();
const branches = branchArg === 'ALL' ? ['A', 'B'] : [branchArg];
for (const b of branches) {
  const dir = resolve(baseDir, `handover-${b}`);
  const result = runHandoverBranch({ doc, branch: b, dir });
  render(result);
  if (b === 'A') await assertBranchA(result);
  else await assertBranchB(result);
}

console.log(`\n${failures === 0 ? 'HANDOVER 回放全部断言通过 ✅' : `HANDOVER 有 ${failures} 项断言失败 ❌`}`);
process.exitCode = failures === 0 ? 0 : 1;
