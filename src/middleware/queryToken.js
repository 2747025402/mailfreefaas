/**
 * URL 查询参数令牌鉴权。
 * @module middleware/queryToken
 *
 * 需求：浏览器 / curl / 脚本里直接一个 GET 就能取信，不写 Authorization 头。
 * 于是允许把令牌放进查询串：?key=xxx / ?token=xxx / ?api_key=xxx ...
 *
 * 两档令牌：
 *   1. JWT_TOKEN（超管令牌）——命中后等价于 __root__ 超级管理员，可读写。
 *   2. LATEST_API_KEY / API_READONLY_TOKEN（只读令牌）——只能 GET，不能删除/清空。
 *
 * 只对白名单路径生效，避免把整站后台暴露在 URL 令牌下。
 */

// 查询串里允许出现的令牌名
const TOKEN_PARAMS = ['key', 'token', 'api_key', 'apikey', 'access_key'];

// 只读方法
const SAFE_METHODS = new Set(['GET', 'HEAD']);

/**
 * 从 URL 中提取查询令牌（按 TOKEN_PARAMS 顺序取第一个非空值）
 * @param {URL} url - 请求 URL
 * @returns {string} 令牌，未提供时为空串
 */
export function extractQueryToken(url) {
  for (const name of TOKEN_PARAMS) {
    const v = url.searchParams.get(name);
    if (v && String(v).trim()) return String(v).trim();
  }
  return '';
}

/**
 * 常量时间比较，避免逐字节提前返回泄露前缀
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (!x || !y || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x.charCodeAt(i) ^ y.charCodeAt(i));
  return diff === 0;
}

/**
 * 判断该路径是否允许用查询令牌访问。
 * @param {string} method - 请求方法（大写）
 * @param {string} path - 请求路径
 * @returns {boolean}
 */
export function isQueryTokenPath(method, path) {
  const isSafe = SAFE_METHODS.has(method);

  // 取信：最新的那一封
  if (path === '/api/latest') return isSafe;

  // 邮件：列表（GET）、清空（DELETE）、详情/下载/删除
  if (path === '/api/emails') return isSafe || method === 'DELETE';
  if (path.startsWith('/api/email/')) return true;

  // 邮箱：列表与单邮箱信息（只读）
  if (path === '/api/mailboxes' || path === '/api/mailbox/info') return isSafe;
  if (path === '/api/domains') return isSafe;

  // 清理运维：
  //   /api/cleanup  GET  = 只读状态，GET 也允许；
  //   /api/cleanup  POST = 触发清理（写）；
  //   /api/clear         = 删除（写）。
  if (path === '/api/cleanup' || path === '/api/admin/cleanup') return isSafe || method === 'POST';
  if (path === '/api/clear') return true;

  return false;
}

/**
 * 解析查询令牌身份。
 * @param {Request} request - HTTP 请求
 * @param {object} env - Worker 环境变量
 * @returns {{payload: object|null, error: string|null}}
 *   payload 非空表示鉴权通过；error 为 'invalid' / 'readonly' / 'path' 表示失败原因。
 */
export function resolveQueryTokenAuth(request, env) {
  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return { payload: null, error: null };
  }

  const token = extractQueryToken(url);
  if (!token) return { payload: null, error: null };

  const method = String(request.method || 'GET').toUpperCase();
  const path = url.pathname;
  if (!isQueryTokenPath(method, path)) {
    return { payload: null, error: 'path' };
  }

  // 判定该请求是否「有副作用」：非安全方法，或 GET 清空/清理
  const isWrite = !SAFE_METHODS.has(method)
    || path === '/api/clear'
    || (path === '/api/cleanup' || path === '/api/admin/cleanup') && method !== 'GET' && method !== 'HEAD';

  const rootToken = String(env?.JWT_TOKEN || env?.JWT_SECRET || '').trim();
  const readonlyToken = String(env?.LATEST_API_KEY || env?.API_READONLY_TOKEN || '').trim();

  // 只读令牌：一律不许有副作用。
  // /api/clear 即使以 GET 调用也是删除操作，此处按「写」处理，直接拒绝。
  if (readonlyToken && timingSafeEqual(token, readonlyToken)) {
    if (isWrite) return { payload: null, error: 'readonly' };
    return { payload: { role: 'admin', username: '__root__', userId: 0, readonly: true }, error: null };
  }

  // 超管令牌
  if (rootToken && timingSafeEqual(token, rootToken)) {
    // 超管令牌用 GET 触发清空时必须带 confirm=1，防止被爬虫 / 预取误触发
    if (path === '/api/clear' && SAFE_METHODS.has(method)) {
      const confirm = String(url.searchParams.get('confirm') || '');
      if (confirm !== '1') return { payload: null, error: 'confirm' };
    }
    return { payload: { role: 'admin', username: '__root__', userId: 0 }, error: null };
  }

  return { payload: null, error: 'invalid' };
}

export default { extractQueryToken, isQueryTokenPath, resolveQueryTokenAuth };
