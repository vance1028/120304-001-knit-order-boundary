import { Store } from './domain/store.mjs';
import { StationClient } from './adapters/station-client.mjs';
import { ingestInbound } from './adapters/ingest.mjs';

/**
 * 应用门面：持有本地账本与来件客户端，提供断点续取的同步。
 * HTTP 层、CLI、演示脚本与测试都可以直接使用它；所有状态变更仍走 domain/operations。
 */
export class App {
  constructor({ dataDir, client } = {}) {
    if (!dataDir) throw new Error('App 需要 dataDir');
    this.store = new Store(dataDir);
    this.client = client ?? new StationClient();
  }

  get state() {
    return this.store.state;
  }

  /**
   * 同步一个来件源的全部已配置流。游标持久化在账本状态中：
   * 断连时记录 offline 并返回错误结果而不抛出；重启后从 next 继续，偏移不重复。
   */
  async syncSource(sourceId, { maxPages = 1000 } = {}) {
    const source = this.state.sources[sourceId];
    if (!source) throw new Error(`来件源 ${sourceId} 未注册`);
    const result = { sourceId, ok: true, fetched: 0, ingested: 0, streams: {}, error: null };

    for (const stream of source.streams) {
      let after = this.state.cursors[sourceId]?.[stream] ?? 0;
      const streamResult = { from: after, next: after, pages: 0 };
      for (let page = 0; page < maxPages; page += 1) {
        let batch;
        try {
          batch = await this.client.getEvents(source.baseUrl, stream, after, 1000);
        } catch (error) {
          result.ok = false;
          result.error = error.message;
          this.store.commit('source.status', { sourceId, patch: { online: false, lastError: error.message } });
          return result;
        }
        for (const item of batch.items) {
          const before = this.store.events.length;
          ingestInbound(this.store, sourceId, stream, item.event, { offset: item.offset });
          result.fetched += 1;
          if (this.store.events.length > before) result.ingested += 1;
        }
        after = batch.next;
        streamResult.next = after;
        streamResult.pages += 1;
        this.store.commit('source.synced', { sourceId, stream, next: after });
        if (batch.complete) break;
      }
      result.streams[stream] = streamResult;
    }
    this.store.commit('source.status', { sourceId, patch: { online: true, lastError: null } });
    return result;
  }

  async syncAll() {
    const ids = Object.keys(this.state.sources);
    const results = [];
    for (const id of ids) results.push(await this.syncSource(id));
    return results;
  }

  async sendCommand(sourceId, wire) {
    const source = this.state.sources[sourceId];
    if (!source) throw new Error(`来件源 ${sourceId} 未注册`);
    return this.client.postCommand(source.baseUrl, wire);
  }
}
