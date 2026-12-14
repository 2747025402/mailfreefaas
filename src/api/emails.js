/**
 * 邮件 API 处理器。
 * @module api/emails
 */

import { getMailboxAccess, getMessageAccess, errorResponse } from './helpers.js';
import { buildMockEmails, buildMockEmailDetail } from './mock.js';
import { extractEmail } from '../utils/common.js';
import { getMailboxIdByAddress } from '../db/index.js';
import { parseEmailBody } from '../email/parser.js';
import { decodeMimeHeader } from '../utils/mimeHeader.js';

/**
 * 把邮件标记为已读。
 * 两点优化：
 *   1. 加 `AND is_read = 0`：已读的邮件不再产生写入。D1 按「写入行数」计费，
 *      重复 UPDATE 同一行也会算一次写，高频轮询下这是纯粹的额度浪费。
 *   2. 整体 try/catch：写入失败（例如 D1 每日写入额度耗尽）时不能影响读邮件本身。
 * @param {object} db - D1 连接
 * @param {number|string} emailId - 邮件 ID
 */
async function markEmailRead(db, emailId) {
  try {
    await db.prepare('UPDATE messages SET is_read = 1 WHERE id = ? AND is_read = 0')
      .bind(emailId).run();
  } catch (err) {
    console.error('标记已读失败（不影响读取）:', err?.message || err);
  }
}

/**
 * 判断是否为 D1 写入额度耗尽类错误。
 * @param {Error|string} err - 错误对象
 * @returns {boolean}
 */
function isD1QuotaError(err) {
  const msg = String(err?.message || err || '');
  return /exceeded D1's free tier|daily row write limit|row write limit/i.test(msg);
}

/**
 * 批量解码邮件行的 subject（兼容修复前入库的 MIME 编码主题）。
 * @param {Array<object>} rows - 数据库行
 * @returns {Array<object>} 解码后的行
 */
function decodeSubjectRows(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map(r => (r && r.subject ? { ...r, subject: decodeMimeHeader(r.subject) } : r));
}

// 邮箱登录模式只允许查看最近 24 小时内的邮件。
function mailboxOnlyTimeFilter(enabled) {
  if (!enabled) return { sql: '', params: [] };
  return {
    sql: ' AND received_at >= ?',
    params: [new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()]
  };
}

// 邮件正文优先从 R2 原始 EML 解析，失败时由调用方回退到数据库字段。
async function loadEmailBodyFromR2(r2, objectKey) {
  if (!r2 || !objectKey) return { content: '', html_content: '' };
  try {
    const obj = await r2.get(objectKey);
    if (!obj) return { content: '', html_content: '' };
    let raw = '';
    if (typeof obj.text === 'function') raw = await obj.text();
    else if (typeof obj.arrayBuffer === 'function') raw = await new Response(await obj.arrayBuffer()).text();
    else raw = await new Response(obj.body).text();
    const parsed = await parseEmailBody(raw || '');
    return { content: parsed.text || '', html_content: parsed.html || '' };
  } catch (_) {
    return { content: '', html_content: '' };
  }
}

export async function handleEmailsApi(request, db, url, path, options) {
  const isMock = !!options.mockOnly;
  const isMailboxOnly = !!options.mailboxOnly;
  const r2 = options.r2;

  if (path === '/api/emails' && request.method === 'GET') {
    const mailbox = url.searchParams.get('mailbox');
    if (!mailbox) return errorResponse('缺少 mailbox 参数', 400);
    try {
      if (isMock) return Response.json(buildMockEmails(6));

      const normalized = extractEmail(mailbox).trim().toLowerCase();
      const mailboxId = await getMailboxIdByAddress(db, normalized);
      if (!mailboxId) {
        // 保持数组结构不变（其他页面仍按数组解析），用响应头告知前端「邮箱已不存在」，
        // 便于前端清掉当前选中的地址——典型场景：管理员删除了访客正在查看的邮箱
        return Response.json([], { headers: { 'X-Mailbox-Missing': '1' } });
      }
      const access = await getMailboxAccess(db, request, options, { mailboxId });
      if (!access.allowed) return errorResponse('Forbidden', 403);

      const filter = mailboxOnlyTimeFilter(isMailboxOnly);
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '20', 10), 50);
      try {
        const { results } = await db.prepare(`
          SELECT id, sender, to_addrs, subject, received_at, is_read, preview, verification_code
          FROM messages
          WHERE mailbox_id = ?${filter.sql}
          ORDER BY received_at DESC
          LIMIT ?
        `).bind(mailboxId, ...filter.params, limit).all();
        return Response.json(decodeSubjectRows(results || []));
      } catch (_) {
        const { results } = await db.prepare(`
          SELECT id, sender, to_addrs, subject, received_at, is_read,
                 CASE WHEN content IS NOT NULL AND content <> ''
                      THEN SUBSTR(content, 1, 120)
                      ELSE SUBSTR(COALESCE(html_content, ''), 1, 120)
                 END AS preview
          FROM messages
          WHERE mailbox_id = ?${filter.sql}
          ORDER BY received_at DESC
          LIMIT ?
        `).bind(mailboxId, ...filter.params, limit).all();
        return Response.json(decodeSubjectRows(results || []));
      }
    } catch (e) {
      console.error('查询邮件失败:', e);
      return errorResponse('查询邮件失败', 500);
    }
  }

  if (path === '/api/emails/batch' && request.method === 'GET') {
    try {
      const idsParam = String(url.searchParams.get('ids') || '').trim();
      if (!idsParam) return Response.json([]);
      const ids = idsParam.split(',').map(s => parseInt(s, 10)).filter(n => Number.isInteger(n) && n > 0);
      if (!ids.length) return Response.json([]);
      if (ids.length > 50) return errorResponse('单次最多查询50封邮件', 400);
      if (isMock) return Response.json(ids.map(id => buildMockEmailDetail(id)));

      for (const id of ids) {
        const access = await getMessageAccess(db, request, options, id);
        if (access.exists && !access.allowed) return errorResponse('Forbidden', 403);
      }

      const filter = mailboxOnlyTimeFilter(isMailboxOnly);
      const placeholders = ids.map(() => '?').join(',');
      try {
        const { results } = await db.prepare(`
          SELECT id, sender, to_addrs, subject, verification_code, preview, r2_bucket, r2_object_key, received_at, is_read
          FROM messages WHERE id IN (${placeholders})${filter.sql}
        `).bind(...ids, ...filter.params).all();
        return Response.json(decodeSubjectRows(results || []));
      } catch (_) {
        const { results } = await db.prepare(`
          SELECT id, sender, to_addrs, subject, content, html_content, received_at, is_read
          FROM messages WHERE id IN (${placeholders})${filter.sql}
        `).bind(...ids, ...filter.params).all();
        return Response.json(decodeSubjectRows(results || []));
      }
    } catch (_) {
      return errorResponse('批量查询失败', 500);
    }
  }

  if (request.method === 'DELETE' && path === '/api/emails') {
    if (isMock) return errorResponse('演示模式不可清空', 403);
    const mailbox = url.searchParams.get('mailbox');
    if (!mailbox) return errorResponse('缺少 mailbox 参数', 400);
    try {
      const normalized = extractEmail(mailbox).trim().toLowerCase();
      const mailboxId = await getMailboxIdByAddress(db, normalized);
      if (!mailboxId) return Response.json({ success: true, deletedCount: 0 });
      const access = await getMailboxAccess(db, request, options, { mailboxId });
      if (!access.allowed) return errorResponse('Forbidden', 403);

      const { results: toDelete } = await db.prepare(
        'SELECT r2_object_key FROM messages WHERE mailbox_id = ? AND r2_object_key IS NOT NULL'
      ).bind(mailboxId).all();
      const result = await db.prepare('DELETE FROM messages WHERE mailbox_id = ?').bind(mailboxId).run();
      const deletedCount = result?.meta?.changes || 0;

      if (r2 && toDelete?.length) {
        for (const { r2_object_key } of toDelete) {
          try { await r2.delete(r2_object_key); } catch (err) {
            console.error('清空邮件时删除 R2 对象失败:', err);
          }
        }
      }

      return Response.json({ success: true, deletedCount });
    } catch (e) {
      console.error('清空邮件失败:', e);
      if (isD1QuotaError(e)) {
        return errorResponse(
          'D1 每日写入额度已用完（免费版 10 万行/天），清空操作将在 UTC 午夜（北京时间次日 08:00）恢复。',
          503
        );
      }
      return errorResponse('清空邮件失败', 500);
    }
  }

  if (request.method === 'GET' && path.startsWith('/api/email/') && path.endsWith('/download')) {
    if (isMock) return errorResponse('演示模式不可下载', 403);
    const id = path.split('/')[3];
    const access = await getMessageAccess(db, request, options, id);
    if (!access.exists) return errorResponse('未找到邮件', 404);
    if (!access.allowed) return errorResponse('Forbidden', 403);

    const { results } = await db.prepare('SELECT r2_bucket, r2_object_key FROM messages WHERE id = ?').bind(id).all();
    const row = (results || [])[0];
    if (!row || !row.r2_object_key) return errorResponse('未找到对象', 404);
    try {
      if (!r2) return errorResponse('R2 未绑定', 500);
      const obj = await r2.get(row.r2_object_key);
      if (!obj) return errorResponse('对象不存在', 404);
      const headers = new Headers({ 'Content-Type': 'message/rfc822' });
      headers.set('Content-Disposition', `attachment; filename="${String(row.r2_object_key).split('/').pop()}"`);
      return new Response(obj.body, { headers });
    } catch (_) {
      return errorResponse('下载失败', 500);
    }
  }

  if (request.method === 'GET' && path.startsWith('/api/email/')) {
    const emailId = path.split('/')[3];
    if (isMock) return Response.json(buildMockEmailDetail(emailId));

    const access = await getMessageAccess(db, request, options, emailId);
    if (!access.exists) return errorResponse('未找到邮件', 404);
    if (!access.allowed) return errorResponse('Forbidden', 403);

    try {
      const filter = mailboxOnlyTimeFilter(isMailboxOnly);
      const { results } = await db.prepare(`
        SELECT id, sender, to_addrs, subject, verification_code, preview, r2_bucket, r2_object_key, received_at, is_read
        FROM messages WHERE id = ?${filter.sql}
      `).bind(emailId, ...filter.params).all();
      if (!results || results.length === 0) return errorResponse('未找到邮件', 404);

      await markEmailRead(db, emailId);
      const row = results[0];
      let { content, html_content } = await loadEmailBodyFromR2(r2, row.r2_object_key);

      if (!content && !html_content) {
        try {
          const fallback = await db.prepare('SELECT content, html_content FROM messages WHERE id = ?').bind(emailId).all();
          const fr = (fallback?.results || [])[0] || {};
          content = fr.content || '';
          html_content = fr.html_content || '';
        } catch (_) { }
      }

      return Response.json({
        ...row,
        subject: decodeMimeHeader(row.subject || ''),
        content,
        html_content,
        download: row.r2_object_key ? `/api/email/${emailId}/download` : ''
      });
    } catch (_) {
      const { results } = await db.prepare(`
        SELECT id, sender, to_addrs, subject, content, html_content, received_at, is_read
        FROM messages WHERE id = ?
      `).bind(emailId).all();
      if (!results || !results.length) return errorResponse('未找到邮件', 404);
      await markEmailRead(db, emailId);
      return Response.json(decodeSubjectRows(results)[0]);
    }
  }

  if (request.method === 'DELETE' && path.startsWith('/api/email/')) {
    if (isMock) return errorResponse('演示模式不可删除', 403);
    const emailId = path.split('/')[3];
    if (!emailId || !Number.isInteger(parseInt(emailId, 10))) return errorResponse('无效的邮件ID', 400);

    const access = await getMessageAccess(db, request, options, emailId);
    if (!access.exists) return errorResponse('未找到邮件', 404);
    if (!access.allowed) return errorResponse('Forbidden', 403);

    try {
      const row = await db.prepare('SELECT r2_object_key FROM messages WHERE id = ?').bind(emailId).first();
      const result = await db.prepare('DELETE FROM messages WHERE id = ?').bind(emailId).run();
      const deleted = (result?.meta?.changes || 0) > 0;

      if (deleted && r2 && row?.r2_object_key) {
        try { await r2.delete(row.r2_object_key); } catch (err) {
          console.error('删除 R2 对象失败:', err);
        }
      }

      return Response.json({
        success: true,
        deleted,
        message: deleted ? '邮件已删除' : '邮件不存在或已被删除'
      });
    } catch (e) {
      console.error('删除邮件失败:', e);
      // D1 免费版每日写入额度耗尽时，任何写操作都会失败；给出可读提示而不是裸 500
      if (isD1QuotaError(e)) {
        return errorResponse(
          'D1 每日写入额度已用完（免费版 10 万行/天），删除等写操作将在 UTC 午夜（北京时间次日 08:00）恢复。如需立即恢复请升级 D1 套餐。',
          503
        );
      }
      return errorResponse('删除邮件时发生错误: ' + e.message, 500);
    }
  }

  return null;
}
