/* 成对袜赶单交付台 —— 纯原生 JS，调用 /api/* 同一套领域用例。 */
const view = document.querySelector('#view');
const healthEl = document.querySelector('#health');
const toastEl = document.querySelector('#toast');

let tab = 'overview';
let state = null;
let readiness = null;
let machines = [];

async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.code = data?.code;
    err.details = data?.details;
    throw err;
  }
  return data;
}

let toastTimer = null;
function toast(message, isError = false) {
  toastEl.textContent = message;
  toastEl.className = `toast${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 5200);
}
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function badge(status) {
  if (!status) return '<span class="badge">—</span>';
  return `<span class="badge ${esc(status)}">${esc(status)}</span>`;
}
function kindLabel(k) {
  return k === 'piece' ? '新机·单件' : k === 'counter' ? '旧机·计数' : esc(k ?? '—');
}
function options(list, valueKey, labelFn, selected) {
  return list.map((x) => `<option value="${esc(x[valueKey])}"${String(x[valueKey]) === String(selected) ? ' selected' : ''}>${esc(labelFn(x))}</option>`).join('');
}

async function refresh() {
  try {
    const [s, r, m, h] = await Promise.all([
      api('GET', '/state'), api('GET', '/readiness'), api('GET', '/machines'), api('GET', '/health'),
    ]);
    state = s; readiness = r; machines = m;
    healthEl.textContent = `账本 seq=${h.seq} · 合成时钟 ${h.clock} · ${Object.keys(s.boxes).length} 箱`;
    healthEl.className = 'status ok';
    render();
  } catch (error) {
    healthEl.textContent = '服务不可用：' + error.message;
    healthEl.className = 'status bad';
  }
}

document.querySelector('#tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]');
  if (!btn) return;
  tab = btn.dataset.tab;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b === btn));
  render();
});

function render() {
  if (!state) { view.innerHTML = '<div class="card">加载中…</div>'; return; }
  ({ overview: renderOverview, machines: renderMachines, inventory: renderInventory, orders: renderOrders, packing: renderPacking, trace: renderTrace, connect: renderConnect })[tab]();
}

// ---------------- 总览 ----------------
function renderOverview() {
  const s = readiness.summary;
  view.innerHTML = `
  <div class="grid cols-2">
    <div class="card">
      <h2>📊 交付兑现总览 <button class="btn ghost" onclick="ui.refresh()">刷新</button></h2>
      <div class="pill-list">
        <span class="badge shipped">已交运 ${s.shippedPairs} 对</span>
        <span class="badge sealed">已封箱 ${s.sealedPairs} 对</span>
        <span class="badge packed">当前可装 ${s.packablePairs} 对</span>
        <span class="badge quarantined">需换侧箱 ${s.swapRequiredBoxes}</span>
        <span class="badge reported">缺 L ${s.missingL} / 缺 R ${s.missingR}</span>
      </div>
      <p class="muted" style="margin-top:10px">核对基于已检验实物与当前证据；已交运箱不计入可改范围。</p>
    </div>
    <div class="card">
      <h2>⚠️ 待处理风险</h2>
      ${readiness.deliveries.flatMap((d) => d.risks.map((r) => `<div class="flow-line ${r.level === 'blocker' ? 'err' : 'warn'}">${esc(r.message)}</div>`)) .join('') || '<p class="muted">暂无风险。</p>'}
    </div>
  </div>
  <div class="card">
    <h2>📦 按交付承诺核对</h2>
    <table><thead><tr><th>交付</th><th>订单</th><th>款式</th><th>尺码</th><th>染批规则</th><th>需对</th><th>已交运</th><th>已封</th><th>已装箱</th><th>现在可装</th><th>缺L/缺R</th><th>状态</th></tr></thead>
    <tbody>${readiness.deliveries.map((d) => `<tr>
      <td class="mono">${esc(d.deliveryId)}</td><td>${esc(d.orderName)}</td><td>${esc(d.design)}</td><td>${esc(d.size)}</td>
      <td>${esc(d.dyeLot ?? d.dyeRule.mode)}</td><td>${d.requiredPairs}</td>
      <td class="ok-text">${d.counts.shippedPairs}</td><td>${d.counts.sealedPairs}</td><td>${d.counts.packedPairs}</td>
      <td><b>${d.counts.packableNow}</b></td><td>${d.counts.missingSides.L}/${d.counts.missingSides.R}</td><td>${badge(d.status)}</td>
    </tr>`).join('')}</tbody></table>
  </div>`;
}

// ---------------- 机台 ----------------
function renderMachines() {
  view.innerHTML = `<div class="card"><h2>🏭 两代机台实际生效款式 <span class="muted">配置/签收是意图；purged、yarn-read 与检验证据才判定生效</span></h2>
  <div class="grid cols-2">${machines.map((m) => `
    <div class="card" style="margin:0">
      <h3>${esc(m.id)} · ${kindLabel(m.kind)} · ${esc(m.side ?? '侧别未知')}侧 ${badge(m.id && state.sources[m.id] ? (state.sources[m.id].online ? 'online' : 'offline') : '')}</h3>
      ${m.boots.map((b) => `<div class="flow-line">
        <b>启动段 ${esc(b.bootId)}</b>（累计计数最大 ${b.counterMax}）<br/>
        当前生效款：<b class="${b.confidence === 'high' ? 'ok-text' : b.confidence === 'intent-only' ? 'warn' : ''}">${esc(b.currentDesign ?? '无证据')}</b>
        ${b.currentDye ? `· 染批 ${esc(b.currentDye)}` : ''} · 依据 ${b.basis.map(esc).join('+')} · 置信 ${esc(b.confidence)}<br/>
        ${b.purge ? `清筒证据：counter=${b.purge.counter}（${esc(b.purge.eventId ?? '')}）<br/>` : ''}
        ${b.yarn ? `纱线通道读数：${esc(b.yarn.dye)}（${esc(b.yarn.eventId ?? '')}）<br/>` : ''}
        ${b.tail ? `🧵 针筒旧尾：${esc(b.tail.design ?? '旧款')}（${b.tail.status}，数量不明）<br/>` : ''}
        ${b.warnings.map((w) => `<span class="err">⚠ ${esc(w)}</span><br/>`).join('')}
      </div>`).join('')}
    </div>`).join('')}
  </div></div>`;
}

// ---------------- 实物与检验 ----------------
function renderInventory() {
  const items = Object.values(state.items).sort((a, b) => a.id.localeCompare(b.id));
  view.innerHTML = `
  <div class="card">
    <h2>🔍 按筐/按实物补确认（检验台脱网可分批补交）</h2>
    <div class="form-row">
      <label class="field">筐号 basket<input id="ins-basket" placeholder="如 L-7" value="L-7" /></label>
      <label class="field">款式 design<input id="ins-design" placeholder="如 deer-v1" value="deer-v1" /></label>
      <label class="field">染批 dye<input id="ins-dye" placeholder="如 D6" value="D6" /></label>
      <label class="field">数量 quantity<input id="ins-qty" type="number" value="1" min="1" /></label>
      <label class="field">尺码 size<input id="ins-size" type="number" value="39" /></label>
      <button class="btn" onclick="ui.submitSimpleInspection()">提交筐抽查证据</button>
    </div>
    <h3>或提交完整批次 JSON（含 pieces / corrections，用于混纱按实物更正）</h3>
    <textarea id="ins-json" rows="5" style="width:100%" placeholder='{"records":[{"id":"iX","basket":"L-7","pieces":[{"ref":"2","side":"L","design":"deer-v1","dye":"D6","size":39}]}]}'></textarea>
    <div style="margin-top:8px"><button class="btn gold" onclick="ui.submitJsonInspection()">提交证据批次</button></div>
  </div>
  <div class="card">
    <h2>🧦 实物台账（${items.length}）</h2>
    <table><thead><tr><th>实物 id</th><th>标签/引用</th><th>侧</th><th>款式</th><th>染批</th><th>尺码</th><th>状态</th><th>筐</th><th>机台/启动段</th><th>所在箱/处置</th></tr></thead>
    <tbody>${items.map((i) => `<tr>
      <td class="mono">${esc(i.id)}</td><td>${esc(i.label ?? i.ref)}</td><td>${esc(i.side ?? '—')}</td>
      <td>${esc(i.design ?? '—')}</td><td>${esc(i.dye ?? '—')}</td><td>${esc(i.size ?? '—')}</td>
      <td>${badge(i.status)}</td><td class="mono">${esc(i.basketId ?? '—')}</td>
      <td class="mono">${esc(i.machineId ?? '—')}${i.bootId ? '/' + esc(i.bootId) : ''}</td>
      <td>${i.boxId ? `<span class="badge ${state.boxes[i.boxId]?.state}">${esc(i.boxId)}·${esc(state.boxes[i.boxId]?.state)}</span>` : (i.disposition ? esc(i.disposition.type + '→' + i.disposition.destination) : '—')}</td>
    </tr>`).join('')}</tbody></table>
  </div>`;
}

async function submitSimpleInspection() {
  const basket = $('#ins-basket').value.trim();
  const payload = { records: [{
    id: 'UI-INSP-' + Date.now(), basket,
    confirmed: { design: $('#ins-design').value.trim(), dye: $('#ins-dye').value.trim(), quantity: Number($('#ins-qty').value || 1), size: Number($('#ins-size').value || 39) },
  }] };
  try { await api('POST', '/inspections', payload); toast('检验证据已入账，实物状态更新为 confirmed'); await refresh(); }
  catch (e) { toast(e.message, true); }
}
async function submitJsonInspection() {
  try {
    const doc = JSON.parse($('#ins-json').value);
    await api('POST', '/inspections', doc);
    toast('证据批次已提交'); await refresh();
  } catch (e) { toast('提交失败：' + e.message, true); }
}

// ---------------- 订单 / 改版 / 移产 ----------------
function renderOrders() {
  const orders = Object.values(state.orders);
  const moves = Object.values(state.moves).sort((a, b) => (a.applicationAt ?? 0) - (b.applicationAt ?? 0));
  return `
  <div class="grid cols-2">
    <div class="card">
      <h2>🆕 新订单办理</h2>
      <div class="form-row">
        <label class="field">订单号<input id="o-id" placeholder="O11" /></label>
        <label class="field">名称<input id="o-name" placeholder="节庆加单" /></label>
        <label class="field">款式<input id="o-design" placeholder="deer-v1" /></label>
        <label class="field">尺码<input id="o-size" type="number" value="39" /></label>
      </div>
      <div class="form-row">
        <label class="field">首批对数<input id="o-pairs" type="number" value="1" /></label>
        <label class="field">指定色纱批（可空）<input id="o-dye" placeholder="D7" /></label>
        <label class="field">同色档一对同染批<select id="o-same"><option value="true">是 sameDye</option><option value="false">否</option></select></label>
        <button class="btn" onclick="ui.createOrder()">创建订单+承诺</button>
      </div>
    </div>
    <div class="card">
      <h2>🎨 改版（首批确认后改后半批图案）</h2>
      <div class="form-row">
        <label class="field">订单<select id="rv-order">${options(orders, 'id', (o) => `${o.id} ${o.design}`)}</select></label>
        <label class="field">新款<input id="rv-to" placeholder="deer-v2" /></label>
        <label class="field">后半批对数<input id="rv-qty" type="number" value="4" /></label>
        <button class="btn gold" onclick="ui.revise()">办理改版</button>
      </div>
      <p class="muted">改版只生成后半批交付与换款命令依据；已封/已交箱保持原款式，不回写。</p>
      <h3>改版记录</h3>
      <table><tbody>${Object.values(state.revisions).map((r) => `<tr><td class="mono">${esc(r.id)}</td><td>${esc(r.orderId)}</td><td>${esc(r.from)} → <b>${esc(r.to)}</b></td><td>${esc(r.scope)}</td><td>${badge(r.status)}</td></tr>`).join('') || '<tr><td class="muted">无</td></tr>'}</tbody></table>
    </div>
  </div>
  <div class="card">
    <h2>🔀 移产申请与实机确认</h2>
    <div class="form-row">
      <label class="field">订单<select id="mv-order">${options(orders, 'id', (o) => `${o.id} ${o.design}`)}</select></label>
      <label class="field">交付<select id="mv-delivery">${options(Object.values(state.deliveries), 'id', (d) => `${d.id} ${d.design}`)}</select></label>
      <label class="field">原机（可空=另开组）<input id="mv-from" placeholder="R1" /></label>
      <label class="field">目标备用机<input id="mv-to" placeholder="R3" /></label>
      <label class="field">侧<select id="mv-side"><option>L</option><option selected>R</option></select></label>
      <label class="field">数量<input id="mv-qty" type="number" value="1" /></label>
      <button class="btn" onclick="ui.applyMove()">提交移产申请并核对</button>
    </div>
    <table><thead><tr><th>移产单</th><th>订单/交付</th><th>路径</th><th>侧/量</th><th>状态</th><th>可行性</th><th>办理</th></tr></thead>
    <tbody>${moves.map((m) => `<tr>
      <td class="mono">${esc(m.id)}</td><td class="mono">${esc(m.orderId)}<br/>${esc(m.deliveryId ?? '')}</td>
      <td class="mono">${esc(m.fromMachineId ?? '新排')} → ${esc(m.toMachineId)}</td><td>${esc(m.side)} × ${m.qty}</td>
      <td>${badge(m.status)}</td>
      <td>${m.feasibility?.ok ? '<span class="ok-text">通过</span>' : `<span class="err">阻断 ${m.feasibility?.blockers?.length ?? 0}</span>`}
        ${(m.feasibility?.warnings ?? []).slice(0, 2).map((w) => `<br/><span class="warn">⚠ ${esc(w.message)}</span>`).join('')}
        ${(m.feasibility?.blockers ?? []).map((b) => `<br/><span class="err">⛔ ${esc(b.message)}</span>`).join('')}
      </td>
      <td class="pill-list">
        ${['applied'].includes(m.status) ? `<button class="btn" onclick="ui.approveMove('${esc(m.id)}')">批准+发命令</button>` : ''}
        ${['approved', 'command-sent'].includes(m.status) ? `<button class="btn secondary" onclick="ui.ackMove('${esc(m.id)}')">机台签收</button>` : ''}
        ${['acked', 'in-production'].includes(m.status) ? `<button class="btn ghost" onclick="ui.completeMove('${esc(m.id)}')">完工</button>` : ''}
      </td>
    </tr>`).join('')}</tbody></table>
  </div>`;
}

async function createOrder() {
  const body = {
    id: $('#o-id').value.trim(), name: $('#o-name').value.trim() || undefined,
    design: $('#o-design').value.trim(), size: Number($('#o-size').value),
    sameDye: $('#o-same').value === 'true', dyeLot: $('#o-dye').value.trim() || null,
    firstPairs: Number($('#o-pairs').value || 1), requiredPairs: Number($('#o-pairs').value || 1),
  };
  try { await api('POST', '/orders', body); toast(`订单 ${body.id} 已创建`); await refresh(); }
  catch (e) { toast(e.message, true); }
}
async function revise() {
  try {
    await api('POST', `/orders/${encodeURIComponent($('#rv-order').value)}/revise`, { to: $('#rv-to').value.trim(), requiredPairs: Number($('#rv-qty').value || 4) });
    toast('改版已办理，后半批交付已建立'); await refresh();
  } catch (e) { toast(e.message, true); }
}
async function applyMove() {
  const body = {
    id: 'MV-UI-' + Date.now(), orderId: $('#mv-order').value, deliveryId: $('#mv-delivery').value || null,
    fromMachineId: $('#mv-from').value.trim() || null, toMachineId: $('#mv-to').value.trim(),
    side: $('#mv-side').value, qty: Number($('#mv-qty').value || 1),
  };
  try {
    const m = await api('POST', '/moves', body);
    toast(m.feasibility.ok ? `移产 ${m.id} 已申请，可行性通过` : `移产 ${m.id} 已登记，但存在阻断：${m.feasibility.blockers.map((b) => b.message).join('；')}`, !m.feasibility.ok);
    await refresh();
  } catch (e) { toast(e.message, true); }
}
async function approveMove(id) {
  try { const m = await api('POST', `/moves/${encodeURIComponent(id)}/approve`, { dispatch: true }); toast(`已批准并下发命令：${m.command?.transport?.kind ?? m.status}`); await refresh(); }
  catch (e) { toast(e.message, true); }
}
async function ackMove(id) {
  try { await api('POST', `/moves/${encodeURIComponent(id)}/ack`, { boot: 'ui-boot' }); toast('机台签收已登记（不证明针筒清空）'); await refresh(); }
  catch (e) { toast(e.message, true); }
}
async function completeMove(id) {
  try { await api('POST', `/moves/${encodeURIComponent(id)}/complete`, {}); toast('移产单完工'); await refresh(); }
  catch (e) { toast(e.message, true); }
}

// ---------------- 装箱台 ----------------
function renderPacking() {
  const boxes = Object.values(state.boxes).sort((a, b) => (a.createdSeq ?? 0) - (b.createdSeq ?? 0));
  const deliveries = Object.values(state.deliveries);
  const freeItems = Object.values(state.items).filter((i) => i.status === 'confirmed' && !i.boxId && !i.reservation && !i.disposition);
  const itemLabel = (i) => `${i.id}（${i.side}·${i.design}·${i.dye ?? '?'}·${i.size ?? '?'}）`;
  return `
  <div class="card">
    <h2>📥 按本次交付承诺装箱（只允许已检验同款同尺码对）</h2>
    <div class="form-row">
      <label class="field">交付承诺<select id="pk-delivery">${options(deliveries, 'id', (d) => `${d.id} ${d.design} 需${d.requiredPairs}`)}</select></label>
      <label class="field">箱号（可空自动）<input id="pk-box" placeholder="box-new" /></label>
      <label class="field">左袜<select id="pk-left">${options(freeItems.filter((i) => i.side === 'L'), 'id', itemLabel)}</select></label>
      <label class="field">右袜<select id="pk-right">${options(freeItems.filter((i) => i.side === 'R'), 'id', itemLabel)}</select></label>
      <button class="btn" onclick="ui.pack()">装箱</button>
    </div>
  </div>
  <div class="card">
    <h2>🧰 换侧（仅已装箱/已封箱未交运；换出实物必须有明确去向）</h2>
    <div class="form-row">
      <label class="field">箱<select id="sw-box">${options(boxes.filter((b) => b.state !== 'shipped'), 'id', (b) => `${b.id} [${b.state}]`)}</select></label>
      <label class="field">侧<select id="sw-side"><option value="L">L</option><option value="R">R</option></select></label>
      <label class="field">换出实物 id<input id="sw-out" placeholder="u:..." /></label>
      <label class="field">换入实物<select id="sw-in">${options(freeItems, 'id', itemLabel)}</select></label>
      <label class="field">处置去向<input id="sw-dest" placeholder="混纱待判区" /></label>
      <button class="btn gold" onclick="ui.swap()">换侧</button>
    </div>
  </div>
  <div class="card">
    <h2>📦 箱列表（封箱 → 交运；已交运不可改）</h2>
    <table><thead><tr><th>箱</th><th>交付</th><th>状态</th><th>配对（实物/款式/染批）</th><th>换侧</th><th>去向/运输</th><th>操作</th></tr></thead>
    <tbody>${boxes.map((b) => `<tr>
      <td class="mono"><b>${esc(b.id)}</b></td><td class="mono">${esc(b.deliveryId)}</td><td>${badge(b.state)}</td>
      <td>${b.pairs.map((p) => `<div class="flow-line" style="margin:2px 0">${esc(p.leftItemId)} + ${esc(p.rightItemId)}<br/>${esc(p.design)} / ${esc(p.dye)} / ${esc(p.size)}</div>`).join('') || '<span class="muted">空箱</span>'}</td>
      <td>${(b.swaps ?? []).length}</td>
      <td>${b.destination ? `${esc(b.destination)}<br/><span class="mono muted">${esc(b.transportRef ?? '')}</span>` : '—'}</td>
      <td class="pill-list">
        ${b.state === 'packed' ? `<button class="btn" onclick="ui.seal('${esc(b.id)}')">封箱</button>` : ''}
        ${b.state === 'sealed' ? `<button class="btn" onclick="ui.ship('${esc(b.id)}')">交运</button>` : ''}
        ${b.state === 'shipped' ? `<button class="btn ghost" onclick="ui.traceBox('${esc(b.id)}')">查溯源</button>` : ''}
        ${b.state !== 'shipped' ? `<button class="btn ghost" onclick="ui.traceBox('${esc(b.id)}')">核对</button>` : ''}
      </td>
    </tr>`).join('')}</tbody></table>
  </div>`;
}

async function pack() {
  const body = {
    boxId: $('#pk-box').value.trim() || undefined,
    deliveryId: $('#pk-delivery').value,
    pairs: [{ leftItemId: $('#pk-left').value, rightItemId: $('#pk-right').value }],
  };
  try { const b = await api('POST', '/boxes/pack', body); toast(`箱 ${b.id} 已装箱（${b.state}）`); await refresh(); }
  catch (e) { toast(e.message, true); }
}
async function seal(id) {
  try { await api('POST', `/boxes/${encodeURIComponent(id)}/seal`, {}); toast(`箱 ${id} 已封箱`); await refresh(); }
  catch (e) { toast(e.message, true); }
}
async function ship(id) {
  const destination = prompt('交运去向（必填，例如：华东节庆集散点）', '运输接走');
  if (!destination) return;
  const transportRef = prompt('运输单号（可空）', 'TRK-' + id) || undefined;
  try { await api('POST', `/boxes/${encodeURIComponent(id)}/ship`, { destination, transportRef }); toast(`箱 ${id} 已交运`); await refresh(); }
  catch (e) { toast(e.message, true); }
}
async function swap() {
  try {
    await api('POST', `/boxes/${encodeURIComponent($('#sw-box').value)}/swap`, {
      side: $('#sw-side').value, outItemId: $('#sw-out').value.trim(), inItemId: $('#sw-in').value,
      reason: '装箱台换侧', disposition: { type: 'quarantine', destination: $('#sw-dest').value.trim() },
    });
    toast('换侧完成，换出实物去向已登记'); await refresh();
  } catch (e) { toast(e.message, true); }
}
function traceBox(id) { tab = 'trace'; document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'trace')); renderTrace(id); }

// ---------------- 溯源 ----------------
async function renderTrace(presetBox) {
  const boxId = presetBox || $('#trace-box')?.value || 'box1';
  view.innerHTML = `
  <div class="card">
    <h2>🔗 每批匹配的实物出处</h2>
    <div class="form-row">
      <label class="field">箱号<input id="trace-box" value="${esc(boxId)}" /></label>
      <button class="btn" onclick="ui.loadTrace()">查询溯源链</button>
    </div>
    <div id="trace-result"><p class="muted">输入箱号后查询（演示资料含 box1 / box2 / box-O8-1 / box-O / box-N）。</p></div>
  </div>`;
  if (presetBox) loadTrace();
}
async function loadTrace() {
  const boxId = $('#trace-box').value.trim();
  const out = $('#trace-result');
  try {
    const t = await api('GET', `/boxes/${encodeURIComponent(boxId)}/trace`);
    out.innerHTML = `
      <div class="kv">箱 <b>${esc(t.box.id)}</b> 状态 ${badge(t.box.state)} · 交付 ${esc(t.deliveryId)} · 订单 ${esc(t.order?.id ?? '')} ${esc(t.order?.name ?? '')}<br/>
      去向：${esc(t.box.destination ?? '—')} ${t.box.transportRef ? '· ' + esc(t.box.transportRef) : ''}</div>
      <hr class="hr-soft"/>
      ${t.pairTraces.map((p) => `<div class="card" style="background:#fdf9f3">
        <h3>配对 ${esc(p.pairId)}：${esc(p.design)} / ${esc(p.dye)} / ${esc(p.size)}</h3>
        ${traceItemHtml('左', p.left)}${traceItemHtml('右', p.right)}
      </div>`).join('')}
      <h3>关联检验证据</h3>
      <table><tbody>${t.inspections.map((i) => `<tr><td class="mono">${esc(i.id)}</td><td>${esc(i.basketId ?? '')}</td><td>来源 ${esc(i.source)}</td><td>${esc(i.note ?? '')}</td></tr>`).join('') || '<tr><td class="muted">无</td></tr>'}</tbody></table>
      <h3>关联移产与纱占用</h3>
      <div class="kv">${t.moves.map((m) => `${esc(m.id)}：${esc(m.fromMachineId ?? '新排')}→${esc(m.toMachineId)} ${esc(m.side)}侧 [${esc(m.status)}]`).join('<br/>') || '无移产记录'}<br/>
      ${t.yarnAllocations.map((a) => `纱卷 ${esc(a.rollId)}（${esc(a.dye)}）→ ${esc(a.targetType)}:${esc(a.targetId)} [${esc(a.status)}]`).join('<br/>') || '无纱占用记录'}</div>
      ${t.box.swaps?.length ? `<h3>换侧历史</h3>${t.box.swaps.map((s) => `<div class="flow-line">${esc(s.at ?? '')} ${esc(s.side)} 侧：${esc(s.outItemId)} → ${esc(s.inItemId)}；原因 ${esc(s.reason)}；换出去向 ${esc(s.disposition?.destination)}</div>`).join('')}` : ''}
      ${t.box.dispositions?.length ? `<h3>已交运箱实物处置</h3>${t.box.dispositions.map((d) => `<div class="flow-line">${esc(d.type)}：${esc(d.itemId ?? '整箱')} → ${esc(d.destination)}（${esc(d.reason ?? '')}）</div>`).join('')}` : ''}`;
  } catch (e) { out.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
function traceItemHtml(side, t) {
  if (!t) return '';
  const it = t.item;
  return `<div class="flow-line"><b>${side}侧实物 <span class="mono">${esc(it.id)}</span></b>（${esc(it.label ?? it.ref)}，状态 ${esc(it.status)}）<br/>
    款式 ${esc(it.design)} · 染批 ${esc(it.dye)} · 尺码 ${esc(it.size)}<br/>
    出处：筐 <span class="mono">${esc(t.basket?.id ?? it.basketId ?? '—')}</span> · 机台 <span class="mono">${esc(t.machine?.id ?? it.machineId ?? '—')}</span> · 启动段 <span class="mono">${esc(t.boot?.bootId ?? it.bootId ?? '—')}</span>
    ${it.origin === 'machine-piece' ? `· 单件标识 ${esc(it.provenance.pieceId)} · 开始 ${esc(it.provenance.started)} / 落件 ${esc(it.provenance.dropped)}` : ''}
    ${t.boot?.purge ? `· 清筒 counter=${t.boot.purge.counter}` : ''}
    <br/>检验：${(t.inspectionRecords ?? []).map((r) => `${esc(r.id ?? r.inspectionId)}(${esc(r.design ?? '')}/${esc(r.dye ?? '')})`).join('、') || '无'}</div>`;
}

// ---------------- 设备接入 ----------------
function renderConnect() {
  const sources = Object.values(state.sources);
  view.innerHTML = `
  <div class="card">
    <h2>🔌 本地来件源（两代机台 / 检验台，同一 GET /events + POST /commands 协议）</h2>
    <div class="form-row">
      <label class="field">源 id（通常等于机台号）<input id="src-id" placeholder="L1" /></label>
      <label class="field">替身站地址<input id="src-url" placeholder="http://127.0.0.1:18101" /></label>
      <label class="field">流名（逗号分隔）<input id="src-streams" value="machines,machine" /></label>
      <button class="btn" onclick="ui.registerSource()">注册</button>
      <button class="btn gold" onclick="ui.syncAll()">全部同步</button>
      <button class="btn secondary" onclick="ui.importInputs()">导入 inputs.json 历史</button>
    </div>
    <p class="muted">联调方式：<span class="mono">npm run stations</span> 启动 5 个拆分资料替身站（默认 18101-18105）；或用 <span class="mono">node tools/device-station.mjs fixtures/site/l1-old.json 0</span> 单独联调旧机协议。</p>
    <table><thead><tr><th>源</th><th>地址</th><th>流与游标</th><th>状态</th><th>操作</th></tr></thead>
    <tbody>${sources.map((s) => `<tr>
      <td class="mono"><b>${esc(s.id)}</b><br/><span class="muted">${esc(s.name ?? '')}</span></td>
      <td class="mono">${esc(s.baseUrl)}</td>
      <td>${s.streams.map((st) => `${esc(st)}@${state.cursors[s.id]?.[st] ?? 0}`).join('<br/>')}</td>
      <td>${badge(s.online === true ? 'online' : s.online === false ? 'offline' : 'planned')}${s.lastError ? `<br/><span class="err">${esc(s.lastError)}</span>` : ''}</td>
      <td><button class="btn" onclick="ui.syncSource('${esc(s.id)}')">同步</button></td>
    </tr>`).join('') || '<tr><td colspan="5" class="muted">尚未注册来件源。</td></tr>'}</tbody></table>
  </div>`;
}
async function registerSource() {
  try {
    await api('POST', '/sources', { id: $('#src-id').value.trim(), baseUrl: $('#src-url').value.trim(), streams: $('#src-streams').value.split(',').map((s) => s.trim()).filter(Boolean) });
    toast('来件源已注册'); await refresh();
  } catch (e) { toast(e.message, true); }
}
async function syncSource(id) {
  try { const r = await api('POST', `/sources/${encodeURIComponent(id)}/sync`); toast(r.ok ? `源 ${id} 同步完成，读取 ${r.fetched} 条` : `源 ${id} 断连：${r.error}`, !r.ok); await refresh(); }
  catch (e) { toast(e.message, true); }
}
async function syncAll() {
  try { const rs = await api('POST', '/sync-all'); toast(rs.map((r) => `${r.sourceId}:${r.ok ? r.fetched + '条' : '离线'}`).join('；')); await refresh(); }
  catch (e) { toast(e.message, true); }
}
async function importInputs() {
  try { const r = await api('POST', '/import/site', { sourceFile: 'inputs.json' }); toast(`已导入现场资料：订单 ${r.state.orders}、箱 ${r.state.boxes}、移产 ${r.state.moves}、实物 ${r.state.items}`); await refresh(); }
  catch (e) { toast(e.message, true); }
}

window.ui = {
  refresh, submitSimpleInspection, submitJsonInspection, createOrder, revise, applyMove,
  approveMove, ackMove, completeMove, pack, seal, ship, swap, traceBox, loadTrace,
  registerSource, syncSource, syncAll, importInputs,
};

refresh();
setInterval(() => { if (tab === 'overview' || tab === 'machines') refresh(); }, 15000);
