#!/usr/bin/env node
// 分别启动项目自带的本地来件替身站：旧机 L1（counter）、新机 R1（piece）、
// 备用旧机 R2/R3（counter）、检验台。每个站实现同一 GET /events、POST /commands 协议，
// 因此两代机台可以按各自资料独立联调。
//
//   node tools/run-stations.mjs                 # 默认端口 18101..18105
//   node tools/run-stations.mjs --base 19000    # 端口段 base..base+4
//
// 启动后输出一行 JSON 端口表，并持续运行；Ctrl-C 全部停止。

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStation } from '../src/adapters/station-launcher.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) args[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const base = Number(args.base ?? 18101);

const STATIONS = [
  { id: 'L1', name: '旧机台 L1（counter 计数协议）', file: 'fixtures/site/l1-old.json', port: base },
  { id: 'R1', name: '新机台 R1（piece 单件协议）', file: 'fixtures/site/r1-new.json', port: base + 1 },
  { id: 'R2', name: '备用机 R2（counter，新 boot 清零）', file: 'fixtures/site/r2-backup.json', port: base + 2 },
  { id: 'R3', name: '备用机 R3（移产演示）', file: 'fixtures/site/r3-spare.json', port: base + 3 },
  { id: 'INSP', name: '检验台（按筐证据流）', file: 'fixtures/site/inspection-site.json', port: base + 4 },
];

const handles = [];
const portMap = {};
for (const spec of STATIONS) {
  const station = startStation(resolve(ROOT, spec.file), { port: spec.port, label: spec.id });
  try {
    const { port } = await station.ready;
    portMap[spec.id] = { port, baseUrl: `http://127.0.0.1:${port}`, file: spec.file, name: spec.name };
    handles.push(station);
    console.error(`[${spec.id}] ${spec.name} -> http://127.0.0.1:${port}  (${spec.file})`);
  } catch (error) {
    console.error(`[${spec.id}] 启动失败：${error.message}`);
    await Promise.all(handles.map((h) => h.stop()));
    process.exit(1);
  }
}
console.log(JSON.stringify({ kind: 'stations-ready', ports: portMap }, null, 2));

const stopAll = async () => {
  await Promise.all(handles.map((h) => h.stop()));
  process.exit(0);
};
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);
