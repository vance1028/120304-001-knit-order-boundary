// 领域规则错误：code 供 HTTP 层映射状态码，message 为可直接展示给班组的中文说明。
export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code, message, details) {
  throw new DomainError(code, message, details);
}

export function requireFields(input, fields, label = '请求') {
  if (!input || typeof input !== 'object') {
    throw new DomainError('BAD_REQUEST', `${label}必须是 JSON 对象`);
  }
  for (const field of fields) {
    const value = input[field];
    if (value === undefined || value === null || value === '') {
      throw new DomainError('BAD_REQUEST', `${label}缺少字段：${field}`);
    }
  }
}
