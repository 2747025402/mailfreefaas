/**
 * Freemail 主入口
 * @module server
 */

import { Hono } from 'hono';
import { authMiddleware } from './middleware/app.js';
import authRoutes from './routes/auth.js';
import apiRoutes from './routes/api.js';
import staticRoutes from './routes/static.js';
import { handleEmailEvent } from './email/handler.js';
import { runScheduledCleanup } from './maintenance/cleanup.js';

const app = new Hono();

// 全局安全响应头
app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'same-origin');
  c.header('X-Frame-Options', 'DENY');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (c.req.url.startsWith('https:')) {
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  await next();
});

// 公开认证路由（/api/logout, /api/login）
app.route('/', authRoutes);

// 认证中间件
app.use('/api/*', authMiddleware());

// 受保护 API 路由（/api/session, /api/*）
app.route('/', apiRoutes);

// 静态资源路由（必须在最后）
app.route('/', staticRoutes);

/**
 * 统一给响应的 Content-Type 补上 charset=utf-8。
 * Workers 的 Response.json() 只写 application/json，中文在部分客户端会按 latin1 解码成乱码。
 */
async function withCharset(response) {
  if (!(response instanceof Response)) return response;
  const ct = response.headers.get('Content-Type') || '';
  if (!ct.toLowerCase().startsWith('application/json')) return response;
  if (ct.toLowerCase().includes('charset')) return response;
  const headers = new Headers(response.headers);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env, ctx) {
    return withCharset(await app.fetch(request, env, ctx));
  },
  async email(message, env, ctx) {
    return handleEmailEvent(message, env, ctx);
  },
  /**
   * 定时任务（wrangler.toml [triggers].crons 触发）
   * 按 MAIL_RETENTION_DAYS 清理过期邮件；AUTO_CLEAR_ALL=1 时每轮全清。
   */
  async scheduled(controller, env, ctx) {
    const task = runScheduledCleanup(env, {
      reason: `cron:${controller?.cron || 'manual'}`
    }).catch(err => {
      console.error('定时清理任务异常:', err);
    });
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
    else await task;
  }
};