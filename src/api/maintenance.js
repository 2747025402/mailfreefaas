/**
 * 邮件清理运维接口。
 * @module api/maintenance
 *
 * 路由：
 *   GET    /api/cleanup           清理状态（保留天数、存量、过期数量、上次运行）
 *   POST   /api/cleanup           立即按保留天数清理（支持 ?days=N 覆盖）
 *   POST   /api/clear             清空邮件（?mailbox=xxx 单邮箱 / ?all=1 全站）
 *   DELETE /api/clear             同上（REST 写法）
 *
 * 令牌可放 URL：?key= / ?token= / ?api_key=（见 middleware/queryToken.js），
 * 因此一条普通 GET/POST 链接就能运维，不需要任何请求头。
 */

import { getMailboxIdByAddress } from '../db/index.js';
import { getMailboxAccess, isStrictAdmin, errorResponse, normalizeEmailAddress } from './helpers.js';
import {
  cleanupMessages,
  getCleanupStatus,
  runScheduledCleanup,
  getRetentionDays,
  julianDaysAgo
} from '../maintenance/cleanup.js';

/**
 * 处理清理相关 API
 * @param {Request} request - HTTP 请求
 * @param {object} db - D1 连接
 * @param {URL} url - 请求 URL
 * @param {string} path - 请求路径
 * @param {object} options - 选项
 * @returns {Promise<Response|null>}
 */
export async function handleMaintenanceApi(request, db, url, path, options = {}) {
  const isMock = !!options.mockOnly;
  const method = String(request.method || 'GET').toUpperCase();
  const r2 = options.r2;

  // ---- 清理状态 ----
  if (path === '/api/cleanup' && (method === 'GET' || method === 'HEAD')) {
    if (isMock) return errorResponse('演示模式不可用', 403);
    if (!isStrictAdmin(request, options)) return errorResponse('Forbidden', 403);
    const status = await getCleanupStatus(db, options.env || {});
    return Response.json(status, { headers: { 'Cache-Control': 'no-store' } });
  }

  // ---- 立即清理（保留天数 / 全清模式）----
  if ((path === '/api/cleanup' || path === '/api/admin/cleanup') && method !== 'GET' && method !== 'HEAD') {
    if (isMock) return errorResponse('演示模式不可清理', 403);
    if (!isStrictAdmin(request, options)) return errorResponse('Forbidden', 403);

    const daysParam = url.searchParams.get('days');
    const days = daysParam === null ? getRetentionDays(options.env || {}) : parseInt(daysParam, 10);
    const allMode = ['1', 'true', 'yes'].includes(String(url.searchParams.get('all') || '').toLowerCase());

    try {
      const run = await runScheduledCleanup(options.env || {}, {
        reason: 'manual',
        days: Number.isFinite(days) ? days : getRetentionDays(options.env || {}),
        clearAll: allMode
      });
      return Response.json(run);
    } catch (err) {
      console.error('手动清理失败:', err);
      return errorResponse('清理失败: ' + (err?.message || err), 500);
    }
  }

  // ---- 清空邮件（单邮箱 / 全站）----
  if (path === '/api/clear' && (method === 'POST' || method === 'GET' || method === 'DELETE')) {
    if (isMock) return errorResponse('演示模式不可清空', 403);

    const allMode = ['1', 'true', 'yes'].includes(String(url.searchParams.get('all') || url.searchParams.get('scope') || '').toLowerCase());
    const rawMailbox = url.searchParams.get('mailbox') || url.searchParams.get('address') || '';
    const daysParam = url.searchParams.get('days');
    const beforeJulian = daysParam === null ? null : julianDaysAgo(Math.max(0, parseInt(daysParam, 10) || 0));

    // 全站清空：仅严格管理员
    if (allMode || !rawMailbox) {
      if (!allMode && !rawMailbox) {
        return errorResponse('缺少参数：?mailbox=邮箱地址 或 ?all=1 清空全部', 400);
      }
      if (!isStrictAdmin(request, options)) return errorResponse('Forbidden', 403);
      if (String(url.searchParams.get('confirm') || '') !== '1' && method === 'GET') {
        return errorResponse('全站清空需要显式确认：追加 &confirm=1', 400);
      }

      try {
        const { deleted, r2Deleted, truncated } = await cleanupMessages(db, r2, {
          beforeJulian,
          withR2: true,
          maxRows: Math.min(20000, Math.max(1000, parseInt(url.searchParams.get('limit') || '5000', 10) || 5000))
        });
        return Response.json({
          success: true,
          scope: 'all',
          deleted,
          r2Deleted,
          truncated,
          message: `已清空 ${deleted} 封邮件`
        });
      } catch (err) {
        console.error('全站清空失败:', err);
        return errorResponse('清空失败: ' + (err?.message || err), 500);
      }
    }

    // 单邮箱清空
    const mailbox = normalizeEmailAddress(rawMailbox);
    const mailboxId = await getMailboxIdByAddress(db, mailbox);
    if (!mailboxId) return Response.json({ success: true, scope: mailbox, deleted: 0, message: '邮箱不存在或没有邮件' });

    const access = await getMailboxAccess(db, request, options, { mailboxId });
    if (!access.allowed) return errorResponse('Forbidden', 403);

    try {
      const { deleted, r2Deleted, truncated } = await cleanupMessages(db, r2, {
        mailboxId,
        beforeJulian,
        withR2: true
      });
      return Response.json({
        success: true,
        scope: mailbox,
        deleted,
        r2Deleted,
        truncated,
        message: `已清空 ${mailbox} 的 ${deleted} 封邮件`
      });
    } catch (err) {
      console.error('清空邮箱失败:', err);
      return errorResponse('清空失败: ' + (err?.message || err), 500);
    }
  }

  return null;
}

export default { handleMaintenanceApi };
