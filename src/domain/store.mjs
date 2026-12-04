import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { initialState, reduceEvent } from './reducer.mjs';

/**
 * 本地事件账本。
 * - ledger.jsonl 为只追加的业务事件流，所有办理动作都落账；
 * - 启动时逐行重放得到内存状态，机台重启 / 进程重启后可接续；
 * - 原始来件偏移游标也在状态中，同步层据此断点续取。
 * 单进程本地项目，提交即追加一行 JSON，随后同步归约。
 */
export class Store {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.logPath = join(dir, 'ledger.jsonl');
    this.events = [];
    this.state = initialState();
    this.#reload();
  }

  #reload() {
    if (!existsSync(this.logPath)) return;
    const text = readFileSync(this.logPath, 'utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const event = JSON.parse(trimmed);
      this.events.push(event);
      this.state = reduceEvent(this.state, event);
    }
  }

  /** 提交一个领域事件并立即归约；at 为合成时钟（可空）。 */
  commit(type, data = {}, options = {}) {
    const at = options.at ?? (typeof data.at === 'number' ? data.at : null);
    const seq = this.state.seq + 1;
    const event = {
      seq,
      type,
      at,
      ts: new Date().toISOString(),
      data,
    };
    if (options.dedupKey) event.dedupKey = options.dedupKey;
    appendFileSync(this.logPath, `${JSON.stringify(event)}\n`, { encoding: 'utf8' });
    this.events.push(event);
    this.state = reduceEvent(this.state, event);
    return event;
  }

  /** 账本中是否已有某类事件（供导入幂等判断）。 */
  hasEventType(type) {
    return this.events.some((e) => e.type === type);
  }
}
