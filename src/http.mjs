import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, normalize, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from './domain/errors.mjs';
import * as ops from './domain/operations.mjs';
import { allMachineStatus, machineStatus, reconcileAll, reconcileDelivery, traceBox, traceItem } from './domain/selectors.mjs';
import { importSiteDocument } from './adapters/ingest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, '../public');
const REPO_ROOT = join(HERE, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new DomainError('BODY_TOO_LARGE', '请求体超过 2MB');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not-object');
    return value;
  } catch {
    throw new DomainError('BAD_REQUEST', '请求体必须是 JSON 对象');
  }
}

function statusFor(error) {
  if (error instanceof DomainError) {
    const map = {
      BAD_REQUEST: 400, BODY_TOO_LARGE: 413, NOT_FOUND: 404, ITEM_NOT_FOUND: 404,
      CONFLICT: 409, BOX_LOCKED: 409, BOX_SHIPPED: 409, BOX_SHIPPED_IMMUTABLE: 409,
      ITEM_ALREADY_BOXED: 409, ITEM_RESERVED_ELSEWHERE: 409, YARN_OCCUPIED: 409,
      MOVE_NOT_FEASIBLE: 422, PAIR_RULE: 422, BOX_PAIR_INVALID: 422, SWAP_PAIR_RULE: 422,
      ITEM_NOT_INSPECTED: 422, ITEM_DISPOSED: 422, NOT_SEALED: 409, SIDE_REQUIRED: 422,
      EMPTY_PAIRS: 400, EMPTY_BOX: 422, BOX_STATE: 409, ITEM_NOT_IN_BOX: 404,
    };
    return map[error.code] ?? 400;
  }
  return 500;
}

async function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = normalize(join(PUBLIC_DIR, rel));
  const insidePublic = filePath === PUBLIC_DIR || filePath.startsWith(PUBLIC_DIR + sep);
  if (!insidePublic || !existsSync(filePath)) {
    json(res, 404, { error: '页面或资源不存在' });
    return true;
  }
  const content = await readFile(filePath);
  res.writeHead(200, { 'content-type': MIME[extname(filePath)] ?? 'application/octet-stream' });
  res.end(content);
  return true;
}

/**
 * 创建本地业务服务器。app 为 src/app.mjs 的 App（持有 Store 与同步客户端）。
 */
export function createApiServer(app) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    try {
      if (req.method === 'GET' && (!pathname.startsWith('/api/') )) {
        await serveStatic(req, res, pathname);
        return;
      }
      if (!pathname.startsWith('/api/')) {
        json(res, 404, { error: '地址不存在' });
        return;
      }
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      await route(app, req, res, { method: req.method, pathname, query: url.searchParams, body });
    } catch (error) {
      if (error instanceof DomainError) {
        json(res, statusFor(error), { error: error.message, code: error.code, details: error.details });
      } else {
        console.error('[server]', error);
        json(res, 500, { error: error.message ?? '服务器内部错误' });
      }
    }
  });
  return server;
}

async function route(app, req, res, ctx) {
  const { method, pathname: p, query, body } = ctx;
  const store = app.store;
  const ok = (data, status = 200) => json(res, status, data);

  // ---- 基础 ----
  if (method === 'GET' && p === '/api/health') return ok({ ok: true, clock: store.state.clock, seq: store.state.seq });
  if (method === 'GET' && p === '/api/state') return ok(store.state);
  if (method === 'GET' && p === '/api/machines') return ok(allMachineStatus(store.state));
  const machineMatch = p.match(/^\/api\/machines\/([^/]+)$/);
  if (method === 'GET' && machineMatch) return ok(machineStatus(store.state, decodeURIComponent(machineMatch[1])));
  if (method === 'GET' && p === '/api/baskets') return ok(Object.values(store.state.baskets));
  if (method === 'GET' && p === '/api/inventory') {
    let items = Object.values(store.state.items);
    if (query.get('status')) items = items.filter((i) => i.status === query.get('status'));
    if (query.get('basket')) items = items.filter((i) => i.basketId === query.get('basket'));
    if (query.get('free') === '1') items = items.filter((i) => !i.boxId && !i.reservation);
    return ok(items);
  }
  if (method === 'GET' && p === '/api/inspections') return ok(Object.values(store.state.inspections));
  if (method === 'GET' && p === '/api/inspection-requests') return ok(Object.values(store.state.inspectionRequests));

  // ---- 来件源与同步 ----
  if (method === 'GET' && p === '/api/sources') return ok(Object.values(store.state.sources).map((s) => ({ ...s, cursor: store.state.cursors[s.id] ?? {} })));
  if (method === 'POST' && p === '/api/sources') return ok(ops.registerSource(store, body), 201);
  const syncMatch = p.match(/^\/api\/sources\/([^/]+)\/sync$/);
  if (method === 'POST' && syncMatch) return ok(await app.syncSource(decodeURIComponent(syncMatch[1])));
  if (method === 'POST' && p === '/api/sync-all') return ok(await app.syncAll());

  // ---- 订单 / 改版 ----
  if (method === 'GET' && p === '/api/orders') return ok(Object.values(store.state.orders));
  if (method === 'POST' && p === '/api/orders') return ok(ops.createOrder(store, body), 201);
  const reviseMatch = p.match(/^\/api\/orders\/([^/]+)\/revise$/);
  if (method === 'POST' && reviseMatch) {
    return ok(ops.reviseOrder(store, { ...body, orderId: decodeURIComponent(reviseMatch[1]) }), 201);
  }
  const confirmRevMatch = p.match(/^\/api\/revisions\/([^/]+)\/confirm$/);
  if (method === 'POST' && confirmRevMatch) return ok(ops.confirmRevision(store, { ...body, revisionId: decodeURIComponent(confirmRevMatch[1]) }));
  if (method === 'GET' && p === '/api/revisions') return ok(Object.values(store.state.revisions));

  // ---- 交付与核对 ----
  if (method === 'GET' && p === '/api/deliveries') return ok(Object.values(store.state.deliveries));
  if (method === 'POST' && p === '/api/deliveries') return ok(ops.createDelivery(store, body), 201);
  if (method === 'GET' && p === '/api/readiness') {
    const deliveryId = query.get('deliveryId');
    return ok(deliveryId ? reconcileDelivery(store.state, deliveryId) : reconcileAll(store.state));
  }
  if (method === 'POST' && p === '/api/negotiations') return ok(ops.negotiateCommitment(store, body), 201);

  // ---- 检验 ----
  if (method === 'POST' && p === '/api/inspections') return ok(ops.submitInspection(store, body), 201);
  if (method === 'POST' && p === '/api/inspection-requests') return ok(ops.requestInspection(store, body), 201);

  // ---- 纱 ----
  if (method === 'GET' && p === '/api/yarn') {
    return ok({ lots: Object.values(store.state.yarnLots), allocations: Object.values(store.state.allocations) });
  }
  if (method === 'POST' && p === '/api/yarn/lots') return ok(ops.registerYarnLot(store, body), 201);
  if (method === 'POST' && p === '/api/yarn/allocate') return ok(ops.allocateYarn(store, body), 201);
  if (method === 'POST' && p === '/api/yarn/issue') return ok(ops.issueYarn(store, body), 201);
  if (method === 'POST' && p === '/api/yarn/release') return ok(ops.releaseYarnAllocation(store, body));

  // ---- 移产 ----
  if (method === 'GET' && p === '/api/moves') return ok(Object.values(store.state.moves));
  if (method === 'POST' && p === '/api/moves') return ok(ops.applyMove(store, body), 201);
  const moveAction = p.match(/^\/api\/moves\/([^/]+)\/(approve|ack|complete|cancel)$/);
  if (method === 'POST' && moveAction) {
    const moveId = decodeURIComponent(moveAction[1]);
    const action = moveAction[2];
    if (action === 'approve') {
      const move = ops.approveMove(store, { ...body, moveId });
      if (body.dispatch !== false && move.command) {
        const sourceId = body.sourceId ?? move.toMachineId;
        const source = store.state.sources[sourceId];
        if (source) {
          try {
            const receipt = await app.sendCommand(sourceId, { id: move.command.id, data: move.command.data });
            ops.noteCommandReceipt(store, { moveId, transport: receipt, at: body.at ?? null });
          } catch (error) {
            ops.noteCommandReceipt(store, { moveId, ok: false, transport: { error: error.message }, at: body.at ?? null });
          }
        }
      }
      return ok(store.state.moves[moveId]);
    }
    if (action === 'ack') return ok(ops.ackMove(store, { ...body, moveId }));
    if (action === 'complete') return ok(ops.completeMove(store, { ...body, moveId }));
    return ok(ops.cancelMove(store, { ...body, moveId }));
  }

  // ---- 装箱台 ----
  if (method === 'GET' && p === '/api/boxes') return ok(Object.values(store.state.boxes));
  if (method === 'POST' && p === '/api/boxes/pack') return ok(ops.packBox(store, body), 201);
  const boxAction = p.match(/^\/api\/boxes\/([^/]+)\/(seal|ship|swap|dispose)$/);
  if (method === 'POST' && boxAction) {
    const boxId = decodeURIComponent(boxAction[1]);
    const action = boxAction[2];
    if (action === 'seal') return ok(ops.sealBox(store, { ...body, boxId }));
    if (action === 'ship') return ok(ops.shipBox(store, { ...body, boxId }));
    if (action === 'swap') return ok(ops.swapBoxSide(store, { ...body, boxId }));
    return ok(ops.disposeBoxItem(store, { ...body, boxId }), 201);
  }
  const boxTrace = p.match(/^\/api\/boxes\/([^/]+)\/trace$/);
  if (method === 'GET' && boxTrace) {
    const trace = traceBox(store.state, decodeURIComponent(boxTrace[1]));
    if (!trace) json(res, 404, { error: '箱不存在' });
    else ok(trace);
    return;
  }
  if (method === 'GET' && p === '/api/trace/item') {
    const item = traceItem(store.state, query.get('id'));
    if (!item) return json(res, 404, { error: '实物不存在' });
    return ok(item);
  }

  // ---- 现场资料导入 ----
  if (method === 'POST' && p === '/api/import/site') {
    let doc = body.doc;
    if (!doc && body.sourceFile) {
      const path = join(REPO_ROOT, body.sourceFile);
      doc = JSON.parse(await readFile(path, 'utf8'));
    }
    if (!doc) throw new DomainError('BAD_REQUEST', '需要 { doc } 或 { sourceFile }');
    const report = importSiteDocument(store, doc, body.sections ?? ['machines', 'orders', 'machine', 'inspection', 'dispatch', 'assignment']);
    return ok({ report, state: { orders: Object.keys(store.state.orders).length, boxes: Object.keys(store.state.boxes).length, moves: Object.keys(store.state.moves).length, items: Object.keys(store.state.items).length } }, 201);
  }

  json(res, 404, { error: `未实现的接口：${method} ${p}` });
}
