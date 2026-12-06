/**
 * 静态资源路由：首页、登录页、受保护页面、通配符
 * @module routes/static
 */

import { Hono } from 'hono';
import { resolveAuthPayload } from '../middleware/auth.js';

// 目标路径必须写完整文件名（含 .html）。
// html_handling="none" 后，Cloudflare Assets 不再自动补 .html 或猜目录索引，
// 写成 /html/admin 会直接 404。这里全部显式指向 .html 文件。
const PATH_MAP = {
  '/admin': '/html/admin.html',
  '/admin.html': '/html/admin.html',
  '/mailbox': '/html/mailbox.html',
  '/mailbox.html': '/html/mailbox.html',
  '/mailboxes.html': '/html/mailboxes.html',
  // 登录页实际在 public/html/ 下，根路径别名需要显式映射
  '/login': '/html/login.html',
  '/login.html': '/html/login.html',
};

const PROTECTED = new Set([
  '/admin', '/admin.html', '/html/admin.html',
  '/mailboxes.html', '/html/mailboxes.html',
  '/mailbox', '/mailbox.html', '/html/mailbox.html'
]);

const KNOWN_PATHS = new Set([
  '/', '/index.html', '/favicon.svg',
  '/login', '/login.html',
  ...Object.keys(PATH_MAP),
  '/app.js', '/app.css', '/app-router.js',
  '/admin.js', '/admin.css', '/login.js', '/login.css',
  '/mailbox.js', '/mailbox.css', '/mailboxes.js',
  '/mock.js', '/route-guard.js', '/app-mobile.js', '/app-mobile.css',
  '/auth-guard.js', '/storage.js', '/theme-toggle.js',
  '/toast-utils.js', '/mailbox-settings.js',
  '/html/mailbox.html', '/html/mailboxes.html', '/html/admin.html', '/html/app.html',
  '/templates/app.html', '/templates/footer.html',
  '/templates/loading.html', '/templates/loading-inline.html', '/templates/toast.html',
]);

/**
 * 给静态资源响应补上 charset。
 * Workers Static Assets 默认只返回 text/html、text/javascript 这类不带 charset 的
 * Content-Type，浏览器会按 latin1 解码，中文页面就成了乱码。
 * @param {Response} resp - 原始响应
 * @returns {Response} 修正后的响应
 */
async function withCharset(resp) {
  if (!resp || !resp.body) return resp;
  const ct = (resp.headers.get('Content-Type') || '').toLowerCase();
  if (!ct || ct.includes('charset')) return resp;

  // 仅对文本类资源补 charset，二进制资源（图片/字体/压缩包）保持原样
  const textTypes = [
    'text/html', 'text/css', 'text/javascript', 'text/plain',
    'application/javascript', 'application/json', 'image/svg+xml'
  ];
  const needsCharset = textTypes.some(t => ct.startsWith(t));
  if (!needsCharset) return resp;

  const headers = new Headers(resp.headers);
  headers.set('Content-Type', `${resp.headers.get('Content-Type')}; charset=utf-8`);
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers
  });
}

function serveAsset(c, targetPath) {
  if (!c.env.ASSETS?.fetch) return c.notFound();
  const p = targetPath
    ? c.env.ASSETS.fetch(new Request(new URL(targetPath, c.req.url), c.req.raw))
    : c.env.ASSETS.fetch(c.req.raw);
  return p.then(withCharset);
}

/**
 * 带 .html 兜底的静态资源读取。
 * html_handling="none" 后 Assets 不再自动补后缀，若目标无扩展名则先原样请求，
 * 404 时再补 .html 重试，避免裸路径（/html/admin）取不到文件。
 * @param {object} c - Hono 上下文
 * @param {string|null} targetPath - 目标路径
 * @returns {Promise<Response>}
 */
async function serveAssetWithHtmlFallback(c, targetPath) {
  if (!c.env.ASSETS?.fetch) return c.notFound();

  const resp = await serveAsset(c, targetPath);
  if (resp.status !== 404 || !targetPath) return resp;

  const hasExt = /\.[a-z0-9]+$/i.test(targetPath);
  const isRoot = targetPath === '/';
  if (hasExt || isRoot) return resp;

  const retried = await serveAsset(c, `${targetPath}.html`);
  return retried.status === 404 ? resp : retried;
}

async function redirectIfLoggedIn(c, redirectTo) {
  const JWT_TOKEN = c.env.JWT_TOKEN || c.env.JWT_SECRET || '';
  const payload = await resolveAuthPayload(c.req.raw, JWT_TOKEN);
  if (payload) return c.redirect(redirectTo, 302);
  return serveAsset(c);
}

const router = new Hono();

router.get('/', async (c) => {
  const domains = (c.env.MAIL_DOMAIN || 'temp.example.com').split(/[,\s]+/).map(d => d.trim()).filter(Boolean);
  const JWT_TOKEN = c.env.JWT_TOKEN || c.env.JWT_SECRET || '';
  const payload = await resolveAuthPayload(c.req.raw, JWT_TOKEN);
  if (payload?.role === 'mailbox') return c.redirect('/html/mailbox.html', 302);
  if (!c.env.ASSETS?.fetch) return c.redirect('/login.html', 302);

  // 必须显式指向 /index.html：
  // html_handling="none" 后 Assets 不再把 / 自动解析成目录索引，
  // 直接传原始 URL 会命中不到文件、返回空 body。
  const assetsUrl = new URL('/index.html', c.req.url);
  const resp = await c.env.ASSETS.fetch(new Request(assetsUrl, c.req.raw));
  try {
    const text = await resp.text();
    return new Response(
      text.replace('<meta name="mail-domains" content="">', `<meta name="mail-domains" content="${domains.join(',')}">`),
      { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' } }
    );
  } catch (_) { return withCharset(resp); }
});

/**
 * 登录页：已登录则跳回首页，否则返回 public/html/login.html。
 * 注意 login.html 实际位于 public/html/ 下，根路径需要显式指向，否则 404。
 */
async function serveLogin(c) {
  const JWT_TOKEN = c.env.JWT_TOKEN || c.env.JWT_SECRET || '';
  const payload = await resolveAuthPayload(c.req.raw, JWT_TOKEN);
  if (payload) return c.redirect('/', 302);
  return serveAsset(c, '/html/login.html');
}
router.get('/login', serveLogin);
router.get('/login.html', serveLogin);

router.get('*', async (c) => {
  const pathname = new URL(c.req.url).pathname;
  const JWT_TOKEN = c.env.JWT_TOKEN || c.env.JWT_SECRET || '';

  if (!KNOWN_PATHS.has(pathname)
      && !pathname.startsWith('/assets/')
      && !pathname.startsWith('/pic/')
      && !pathname.startsWith('/templates/')
      && !pathname.startsWith('/public/')
      && !pathname.startsWith('/js/')
      && !pathname.startsWith('/css/')
      && !pathname.startsWith('/html/')
      && !pathname.startsWith('/icons/')) {
    const payload = await resolveAuthPayload(c.req.raw, JWT_TOKEN);
    if (!payload) return c.redirect('/templates/loading.html', 302);
  }

  if (PROTECTED.has(pathname)) {
    const payload = await resolveAuthPayload(c.req.raw, JWT_TOKEN);
    if (!payload) {
      const redirect = pathname.includes('mailbox') ? '/html/mailbox.html' : '/admin.html';
      return c.redirect(`/templates/loading.html?redirect=${encodeURIComponent(redirect)}`, 302);
    }
    if (pathname.includes('mailbox') && payload.role !== 'mailbox') return c.redirect('/', 302);
    if (!pathname.includes('mailbox')) {
      const allowed = (payload.role === 'admin' || payload.role === 'guest' || payload.role === 'mailbox');
      if (!allowed) return c.redirect('/', 302);
    }
  }

  return serveAssetWithHtmlFallback(c, PATH_MAP[pathname] || null);
});

export default router;