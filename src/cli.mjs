#!/usr/bin/env node
// 本地项目命令行：
//   node src/cli.mjs serve [--dir data/site] [--port 8787]
//   node src/cli.mjs sync --id L1 --url http://127.0.0.1:18101 [--streams machines,machine] [--dir data/site]
//   node src/cli.mjs handover [--branch A|B] [--dir data/handover-A]
//   node src/cli.mjs import --file inputs.json [--dir data/site] [--sections ...]

import { resolve } from 'node:path';
import { App } from './app.mjs';
import { createApiServer } from './http.mjs';
import { importSiteDocument } from './adapters/ingest.mjs';
import { registerSource } from './domain/operations.mjs';
import { runHandoverBranch, loadScenarioDoc } from './scenario/handover.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if ( token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) { args[key] = true; }
      else { args[key] = next; i += 1; }
    } else args._.push(token);
  }
  return args;
}

const repoRoot = resolve(import.meta.dirname, '..');

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] ?? 'serve';

  if (command === 'serve') {
    const dir = resolve(args.dir ?? process.env.DATA_DIR ?? resolve(repoRoot, 'data/site'));
    const port = Number(args.port ?? process.env.PORT ?? 8787);
    const app = new App({ dataDir: dir });
    const server = createApiServer(app);
    server.listen(port, '127.0.0.1', () => {
      console.log(JSON.stringify({ kind: 'server-ready', port: server.address().port, dir, console: `http://127.0.0.1:${server.address().port}/`, api: `http://127.0.0.1:${server.address().port}/api/health` }));
    });
    const shutdown = () => { server.close(() => process.exit(0)); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (command === 'sync') {
    const dir = resolve(args.dir ?? process.env.DATA_DIR ?? resolve(repoRoot, 'data/site'));
    const id = args.id;
    const url = args.url;
    if (!id || !url) throw new Error('sync 需要 --id 与 --url，例如 --id L1 --url http://127.0.0.1:18101');
    const streams = String(args.streams ?? 'machine').split(',').map((s) => s.trim()).filter(Boolean);
    const app = new App({ dataDir: dir });
    registerSource(app.store, { id, baseUrl: url, streams });
    const result = await app.syncSource(id);
    console.log(JSON.stringify({ dir, id, ...result }, null, 2));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (command === 'handover') {
    const branch = String(args.branch ?? 'A').toUpperCase();
    const dir = resolve(args.dir ?? resolve(repoRoot, `data/handover-${branch}`));
    const doc = await loadScenarioDoc();
    const result = runHandoverBranch({ doc, branch, dir });
    console.log(JSON.stringify({ branch: result.branch, shippedBoxes: result.result.shippedBoxes, boxStates: result.result.boxStates, negotiations: result.result.negotiations, requests: result.result.inspectionRequests }, null, 2));
    return;
  }

  if (command === 'import') {
    const { readFile } = await import('node:fs/promises');
    const dir = resolve(args.dir ?? resolve(repoRoot, 'data/site'));
    const file = resolve(args.file ?? resolve(repoRoot, 'inputs.json'));
    const doc = JSON.parse(await readFile(file, 'utf8'));
    const app = new App({ dataDir: dir });
    const sections = args.sections ? String(args.sections).split(',') : undefined;
    const report = importSiteDocument(app.store, doc, sections);
    console.log(JSON.stringify({ dir, report }, null, 2));
    return;
  }

  console.error(`未知命令：${command}。可用：serve | handover | import`);
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
