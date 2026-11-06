const crypto = require('node:crypto');

const ISOLATED_MAX_MESSAGES = 4;
const ISOLATED_MAX_INPUT_CHARS = 2000;
// 高强度推理与正文共用输出额度，验收须为完整回答保留空间。
const ISOLATED_MAX_OUTPUT_TOKENS = 2048;
const ISOLATED_MAX_OUTPUT_CHARS = 2000;
const ISOLATED_MAX_BODY_BYTES = 16 * 1024;
const SCENARIO_REQUEST_HEADER = 'x-scenario6-request-id';
const REQUEST_ID = 'x-llm-permit-request-id';
const DIGEST = 'x-llm-permit-payload-digest';
const SIGNATURE = 'x-llm-permit-signature';
const verifiedPermit = Symbol('已验场景6许可');

function isIsolatedBackendMode() {
  return process.env.ISOLATED_BACKEND === 'true' ||
    process.env.LLM_GATE_TOKEN !== undefined || process.env.LLM_GATE_PERMITS !== undefined;
}

function normalizePath(url = '/') {
  // 保留以双斜杠开头的路径，避免将其误读为带主机名的地址。
  const raw = url.startsWith('/') ? `http://127.0.0.1${url}` : url;
  const pathname = new URL(raw, 'http://127.0.0.1').pathname;
  return pathname.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
}

function isModelSettingsPath(url) {
  const matches = path => /^\/api\/model-settings(?:\/|$)/i.test(path);
  // Express 按原始路径匹配，代理也拦截标准化后落入设置路径族的变体。
  if (matches((url || '').split('?')[0])) return true;
  try { return matches(normalizePath(url)); } catch { return false; }
}

function isValidRequestId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(id);
}

function validMessages(messages, maxCount, maxChars) {
  return Array.isArray(messages) && messages.length > 0 && messages.length <= maxCount &&
    messages.every(m => ['system', 'user', 'assistant'].includes(m?.role) &&
      typeof m.content === 'string' && m.content.length <= maxChars && m.content.trim().length > 0);
}

function validIsolatedPayload(body) {
  if (body?.stream !== true || Object.keys(body).some(key => !['stream', 'messages', 'timeoutMs'].includes(key)) || !validMessages(body.messages, ISOLATED_MAX_MESSAGES, ISOLATED_MAX_INPUT_CHARS)) return false;
  if (body.timeoutMs !== undefined && (!Number.isFinite(body.timeoutMs) || body.timeoutMs < 1000 || body.timeoutMs > 180000)) return false;
  return body.messages.reduce((total, m) => total + m.content.length, 0) <= ISOLATED_MAX_INPUT_CHARS &&
    !body.messages.some(message => Object.keys(message).some(key => !['role', 'content'].includes(key)) ||
      message.content.trim().toLowerCase() === 'ping' || /技术分析师|产业链研究助手|新闻情感分类器/.test(message.content));
}

function computeLlmPayloadDigest(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function signLlmPermit(secret, requestId, digest) {
  return crypto.createHmac('sha256', secret).update(`scenario6:${requestId}:${digest}`).digest('hex');
}

function buildLlmPermitHeaders(secret, requestId, raw) {
  const digest = computeLlmPayloadDigest(typeof raw === 'string' || Buffer.isBuffer(raw) ? raw : JSON.stringify(raw));
  return { [REQUEST_ID]: requestId, [DIGEST]: digest, [SIGNATURE]: signLlmPermit(secret, requestId, digest) };
}

function verifyLlmPermit(secret, headers, raw) {
  const requestId = headers[REQUEST_ID];
  const signature = headers[SIGNATURE];
  if (!secret || !raw || !isValidRequestId(requestId) ||
      typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) return null;
  const payloadDigest = computeLlmPayloadDigest(raw);
  if (headers[DIGEST] !== payloadDigest) return null;
  const expected = signLlmPermit(secret, requestId, payloadDigest);
  if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) return null;
  return { requestId, payloadDigest };
}

module.exports = {
  ISOLATED_MAX_MESSAGES, ISOLATED_MAX_INPUT_CHARS, ISOLATED_MAX_OUTPUT_TOKENS,
  ISOLATED_MAX_OUTPUT_CHARS, ISOLATED_MAX_BODY_BYTES, SCENARIO_REQUEST_HEADER,
  verifiedPermit, isIsolatedBackendMode, normalizePath, isModelSettingsPath,
  isValidRequestId, validMessages, validIsolatedPayload, computeLlmPayloadDigest,
  buildLlmPermitHeaders, verifyLlmPermit,
};
