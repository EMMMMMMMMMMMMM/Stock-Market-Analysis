/** 模型调用只接受本机客户端，拒绝网页跨域调用和远程代理伪装。 */
function isLocalChat(req) {
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
  let host, originHost;
  try { host = new URL(`http://${req.headers.host}`).hostname; } catch {}
  if (req.headers.origin) {
    try { originHost = new URL(req.headers.origin).hostname; } catch { originHost = ''; }
  }
  const hosts = ['localhost', '127.0.0.1', '[::1]'];
  const forwarded = req.headers['x-stockradar-client-address'];
  return local.includes(req.socket.remoteAddress) && hosts.includes(host) &&
    (!forwarded || local.includes(forwarded)) && (!req.headers.origin || hosts.includes(originHost));
}
function allowLocalChat(req, res, next) {
  if (!isLocalChat(req)) {
    return res.status(403).json({ error: '模型调用仅允许本机页面或本机客户端' });
  }
  next();
}
module.exports = { allowLocalChat, isLocalChat };
