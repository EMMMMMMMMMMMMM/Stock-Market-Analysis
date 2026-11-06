import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // 双栈监听：Node 解析 localhost 可能只绑 ::1，浏览器并发连接偶发回落 IPv4（127.0.0.1）
    // 会被拒致 /api 请求报 ERR_CONNECTION_REFUSED；绑 :: 通配同时覆盖 IPv4-mapped
    host: '::',
    port: process.env.VITE_PORT ? parseInt(process.env.VITE_PORT, 10) : 5173,
    proxy: {
      // 账户/交易等本地数据服务（server/index.js，端口 3210）
      '/api': {
        target: process.env.VITE_API_TARGET || 'http://localhost:3210',
        changeOrigin: true,
        configure: proxy => {
          proxy.on('proxyReq', (proxyReq, req) => {
            if (req.url?.startsWith('/api/model-settings') || req.url?.startsWith('/api/llm')) {
              // 覆盖客户端伪造的转发头，让后端核验真实浏览器连接地址。
              proxyReq.setHeader('X-StockRadar-Client-Address', req.socket.remoteAddress || 'unknown');
            }
          });
        },
      },
      // 东财个股新闻直连代理：np-listapi 的 WAF 拦外域 Referer（浏览器发起时带
      // localhost 来源会被 567 秒拒），转发时覆盖为东财自家页面来源；
      // 不依赖 3210 服务，仅 dev 模式生效
      '/emnews': {
        target: 'https://np-listapi.eastmoney.com',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/emnews/, ''),
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            proxyReq.setHeader('Referer', 'https://quote.eastmoney.com/');
          });
        },
      },
      // 金十 7×24 快讯直连代理：其 CDN 响应带重复 Access-Control-Allow-Origin 头，
      // 浏览器直连必被 CORS 拒绝，经 dev server（Node 侧）转发绕开（同源响应不校验 CORS 头）；
      // 不依赖 3210 服务，仅 dev 模式生效
      '/jin10': {
        target: 'https://www.jin10.com',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/jin10/, ''),
        headers: { Referer: 'https://www.jin10.com/', 'User-Agent': 'Mozilla/5.0' },
      },
    },
  },
})
