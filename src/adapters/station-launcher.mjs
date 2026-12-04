import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEVICE_STATION_PATH = resolve(HERE, '../../tools/device-station.mjs');

/**
 * 启动一个本地来件替身站（与 npm test 中同一协议）。
 * 返回 { child, port, logs, stop }；stdout 首行为 {"port":n}，
 * 之后 POST /commands 的 wire 以 {"wire":...} 行输出，便于联调核对命令真正发出。
 */
export function startStation(fixturePath, { port = 0, label = fixturePath, env = process.env } = {}) {
  const child = spawn(process.execPath, [DEVICE_STATION_PATH, fixturePath, String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  const logs = [];
  const wireLogs = [];
  const output = createInterface({ input: child.stdout });
  output.on('line', (line) => {
    logs.push(line);
    try {
      const parsed = JSON.parse(line);
      if (parsed.wire) wireLogs.push(parsed.wire);
    } catch { /* 启动行之外忽略 */ }
  });
  child.stderr.on('data', (chunk) => logs.push(`[stderr] ${chunk.toString().trim()}`));

  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`替身站 ${label} 启动超时`)), 10000);
    output.once('line', (line) => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed.port === 'number') resolveReady({ port: parsed.port });
        else rejectReady(new Error(`替身站 ${label} 首行不是端口 JSON：${line}`));
      } catch (error) {
        rejectReady(error);
      }
    });
    once(child, 'exit').then(([code]) => {
      clearTimeout(timer);
      rejectReady(new Error(`替身站 ${label} 提前退出 code=${code}；日志：${logs.slice(-5).join(' | ')}`));
    });
  });

  return {
    child,
    label,
    logs,
    wireLogs,
    ready,
    async stop() {
      if (child.killed || child.exitCode !== null) return;
      child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
    },
  };
}

/** 申请一个当前空闲的 TCP 端口（用于断连重启后仍用同一地址）。 */
export async function freePort() {
  const net = await import('node:net');
  return await new Promise((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
    server.on('error', rejectPort);
  });
}
