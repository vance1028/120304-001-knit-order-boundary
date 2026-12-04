// 本地来件协议客户端：与 tools/device-station.mjs（及任何实现同一协议的两代机台网关）对话。
// GET /events?stream=&after=&limit= -> { stream, items:[{offset,event}], next, complete }
// POST /commands { id, data } -> 202 { kind:'received', id }（仅传输收讫）

export class StationClient {
  constructor({ fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async getEvents(baseUrl, stream, after, limit = 1000) {
    const url = `${baseUrl.replace(/\/$/, '')}/events?stream=${encodeURIComponent(stream)}&after=${after}&limit=${limit}`;
    const response = await this.fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!response.ok) throw new Error(`来件读取失败 ${response.status}：${stream}@${after}`);
    return response.json();
  }

  async postCommand(baseUrl, wire) {
    const response = await this.fetch(`${baseUrl.replace(/\/$/, '')}/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(wire),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let body = null;
    try { body = await response.json(); } catch { /* 非 JSON 响应 */ }
    if (response.status !== 202) throw new Error(`命令未被接收 ${response.status}: ${JSON.stringify(body)}`);
    return body;
  }
}
