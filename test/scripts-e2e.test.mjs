import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolveRoot();
function resolveRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

function runScript(scriptPath, args, timeoutMs = 90000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(new Error(`脚本超时：${scriptPath}\nstdout 尾部：${stdout.slice(-2000)}\nstderr：${stderr.slice(-2000)}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    once(child, 'exit').then(([code]) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
    child.on('error', rejectPromise);
  });
}

test('npm 演示脚本（现场全流程）以退出码 0 完成并打印关键办理结果', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'knit-demo-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await runScript(join(ROOT, 'scripts/demo.mjs'), ['--data-dir', join(dir, 'demo')]);
  assert.equal(result.code, 0, `demo 退出码 ${result.code}\n${result.stderr.slice(-3000)}\n${result.stdout.slice(-3000)}`);
  assert.match(result.stdout, /演示全部断言通过/);
  assert.match(result.stdout, /box2/);
  assert.match(result.stdout, /M-LIVE-1/);
  assert.match(result.stdout, /已交运 box1 拒绝换侧/);
  assert.match(result.stdout, /重启后按游标续取 L1：无重复来件/);
});

test('handover 回放脚本 A/B 全部分支断言通过', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'knit-ho-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await runScript(join(ROOT, 'scripts/handover.mjs'), ['--branch', 'all', '--base-dir', dir]);
  assert.equal(result.code, 0, `handover 退出码 ${result.code}\n${result.stderr.slice(-3000)}`);
  assert.match(result.stdout, /HANDOVER 回放全部断言通过/);
  assert.match(result.stdout, /分支 A/);
  assert.match(result.stdout, /分支 B/);
});

test('CLI serve 启动健康检查与控制台', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'knit-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [join(ROOT, 'src/cli.mjs'), 'serve', '--dir', dir, '--port', '0'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (c) => { stdout += c.toString(); });
  child.stderr.on('data', () => {});
  t.after(async () => { child.kill('SIGTERM'); await once(child, 'exit').catch(() => {}); });
  const line = await new Promise((resolveLine, rejectLine) => {
    const timer = setTimeout(() => rejectLine(new Error('CLI 启动超时')), 10000);
    const onData = (chunk) => {
      const text = chunk.toString();
      const m = text.match(/\{[^\n]*"kind":"server-ready"[^\n]*\}/);
      if (m) { clearTimeout(timer); child.stdout.off('data', onData); resolveLine(JSON.parse(m[0])); }
    };
    child.stdout.on('data', onData);
  });
  const health = await fetch(`http://127.0.0.1:${line.port}/api/health`);
  assert.equal(health.status, 200);
  const home = await fetch(`http://127.0.0.1:${line.port}/`);
  assert.equal(home.status, 200);
});
