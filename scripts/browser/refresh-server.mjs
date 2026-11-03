/**
 * T002 刷新受控浏览器测试服务器
 * 仅挂载独立受控 Fixture，不连接生产数据库或后端服务。
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export async function startRefreshServer(root) {
  const appRoot = path.join(root, 'app');
  const require = createRequire(path.join(appRoot, 'package.json'));
  const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);
  const { default: react } = await import(pathToFileURL(require.resolve('@vitejs/plugin-react')).href);
  const fixturePath = path.join(root, 'scripts/browser/refresh-fixture.tsx');

  const server = await createServer({
    configFile: false,
    root: appRoot,
    resolve: { dedupe: ['react', 'react-dom', 'antd'] },
    plugins: [
      react(),
      {
        name: 't002-refresh-isolated-fixture',
        configureServer(vite) {
          vite.middlewares.use(async (req, res, next) => {
            if (req.url?.split('?')[0] !== '/__verify_t002') return next();
            try {
              const html = await vite.transformIndexHtml(
                '/__verify_t002',
                `<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/@fs/${fixturePath}"></script></body></html>`
              );
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
            } catch (error) {
              next(error);
            }
          });
        },
      },
    ],
    server: { host: '127.0.0.1', port: 0, fs: { allow: [root] } },
    logLevel: 'error',
  });

  await server.listen();
  const port = server.httpServer.address().port;
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
  };
}
