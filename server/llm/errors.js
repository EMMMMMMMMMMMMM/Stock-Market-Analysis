const { isModelSettingsPath, normalizePath } = require('./isolation');

/** 隐去敏感接口解析失败的请求片段及原生错误正文。 */
function hideSensitiveErrors(error, req, res, next) {
  if (isModelSettingsPath(req.path) || normalizePath(req.path) === '/api/llm') {
    if (res.headersSent) return res.end();
    return res.status(error.status === 413 ? 413 : 400).json({ error: '请求格式错误或内容过大' });
  }
  next(error);
}
module.exports = { hideSensitiveErrors };
