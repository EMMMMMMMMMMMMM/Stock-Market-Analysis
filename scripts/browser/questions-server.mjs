import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// 独立Vite仅提供源文件；不加载生产后端、定时器或外部代理。
export async function startQuestionsServer(root) {
  const appRoot = path.join(root, 'app');
  const require = createRequire(path.join(appRoot, 'package.json'));
  const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);
  const { default: react } = await import(pathToFileURL(require.resolve('@vitejs/plugin-react')).href);
  const fixturePath = path.join(root, 'scripts/browser/questions-fixture.tsx');
  const server = await createServer({
    configFile: false, root: appRoot,
    resolve: { dedupe: ['react', 'react-dom', 'antd'] },
    plugins: [react(), {
      name: 'questions-isolated-fixture',
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (req.url?.split('?')[0] !== '/__verify_t001') return next();
          try {
            const html = await vite.transformIndexHtml('/__verify_t001',
              `<html><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/@fs/${fixturePath}"></script></body></html>`);
            res.setHeader('Content-Type', 'text/html'); res.end(html);
          } catch (error) { next(error); }
        });
      },
    }],
    server: { host: '127.0.0.1', port: 0, fs: { allow: [root] } },
    logLevel: 'error',
  });
  await server.listen();
  return { server, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}
