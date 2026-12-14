/**
 * 「取最新一封信」接口。
 * @module api/latest
 *
 * GET /api/latest?mailbox=xxx&key=令牌
 *
 * 特点：
 *   - 令牌可放 URL（?key= / ?token= / ?api_key=），不需要任何请求头，浏览器直接打开就能看
 *   - 默认不回写 is_read（轮询不会把信标成已读），需要时传 mark_read=1
 *   - 支持长轮询 wait=秒（最多 25），等新邮件到达再返回
 *   - 支持 field=code|subject|text|html 直接返回纯文本，方便一键取验证码
 */

import { getMailboxIdByAddress } from '../db/index.js';
import { getMailboxAccess, errorResponse, normalizeEmailAddress } from './helpers.js';
import { parseEmailBody, extractVerificationCode } from '../email/parser.js';
import { decodeMimeHeader } from '../utils/mimeHeader.js';

const MAX_WAIT_SECONDS = 25;
const POLL_INTERVAL_MS = 1200;
const FIELD_VALUES = new Set(['code', 'subject', 'text', 'html', 'preview', 'json']);

/**
 * 从 R2 读取原始 EML 并解析正文
 * @param {object} r2 - R2 绑定
 * @param {string} objectKey - 对象 key
 * @returns {Promise<{text:string, html:string}>}
 */
async function loadBodyFromR2(r2, objectKey) {
  if (!r2 || !objectKey) return { text: '', html: '' };
  try {
    const obj = await r2.get(objectKey);
    if (!obj) return { text: '', html: '' };
    let raw = '';
    if (typeof obj.text === 'function') raw = await obj.text();
    else if (typeof obj.arrayBuffer === 'function') raw = await new Response(await obj.arrayBuffer()).text();
    else raw = await new Response(obj.body).text();
    const parsed = await parseEmailBody(raw || '');
    return { text: parsed.text || '', html: parsed.html || '' };
  } catch (_) {
    return { text: '', html: '' };
  }
}

function isTruthy(v) {
  return ['1', 'true', 'yes', 'on'].includes(String(v || '').trim().toLowerCase());
}

/**
 * 统一错误输出：TXT 模式连报错也是纯文本，不混 JSON 进去。
 * @param {string} message - 错误信息
 * @param {number} status - HTTP 状态码
 * @param {boolean} isTxt - 是否 TXT 模式
 * @returns {Response}
 */
function latestError(message, status, isTxt) {
  if (isTxt) {
    return new Response(message, {
      status,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }
  return Response.json({ success: false, found: false, error: message }, { status });
}

/**
 * 取信响应统一响应头：拿验证码 / 邮箱 / 邮件 ID 不用解析 body
 * @param {object} email - 邮件对象
 * @returns {object} headers
 */
function latestHeaders(email) {
  const h = {
    'Cache-Control': 'no-store',
    'X-Mailbox': String(email?.mailbox || ''),
    'X-Verification-Code': String(email?.code || ''),
    'X-Message-Id': String(email?.id || '')
  };
  // 响应头只允许 ASCII，中文主题等一律剔除
  for (const k of Object.keys(h)) {
    if (!/^[\x20-\x7E]*$/.test(h[k])) delete h[k];
  }
  return h;
}

/**
 * 处理 /api/latest
 * @param {Request} request - HTTP 请求
 * @param {object} db - D1 连接
 * @param {URL} url - 请求 URL
 * @param {string} path - 请求路径
 * @param {object} options - 选项（含 r2 / authPayload / mockOnly）
 * @returns {Promise<Response|null>}
 */
export async function handleLatestApi(request, db, url, path, options = {}) {
  if (path !== '/api/latest') return null;

  const method = String(request.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return errorResponse('仅支持 GET', 405);

  const rawMailbox = url.searchParams.get('mailbox')
    || url.searchParams.get('address')
    || url.searchParams.get('email')
    || url.searchParams.get('to')
    || '';
  const mailbox = normalizeEmailAddress(rawMailbox);

  // 先按请求参数判断输出模式，错误响应才能保持同格式
  const field = String(url.searchParams.get('field') || url.searchParams.get('output') || '').toLowerCase();
  const format = String(url.searchParams.get('format') || url.searchParams.get('type') || 'json').toLowerCase();
  const wantTxt = ['txt', 'text', 'plain', 'raw'].includes(format);
  const isTxt = wantTxt || (field && field !== 'json');

  if (!mailbox) {
    return latestError('缺少 mailbox 参数，示例：/api/latest?mailbox=a@b.com&key=你的令牌', 400, isTxt);
  }

  const markRead = isTruthy(url.searchParams.get('mark_read'));
  const wantBody = isTruthy(url.searchParams.get('body'))
    || ['text', 'html'].includes(field)
    || wantTxt;
  const sinceId = parseInt(url.searchParams.get('since_id') || '0', 10) || 0;
  const emptyStatus = parseInt(url.searchParams.get('empty') || '200', 10) === 404 ? 404 : 200;
  const waitSec = Math.max(0, Math.min(MAX_WAIT_SECONDS, parseInt(url.searchParams.get('wait') || '0', 10) || 0));

  if (field && !FIELD_VALUES.has(field)) {
    return latestError(`field 仅支持：${[...FIELD_VALUES].join(' / ')}`, 400, isTxt);
  }

  // 演示模式：没有真实邮件
  if (options.mockOnly) {
    const payload = { success: true, found: false, mailbox, total: 0, email: null, note: '演示模式无真实邮件' };
    if (isTxt) return new Response('', { status: emptyStatus, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    return Response.json(payload, { status: emptyStatus });
  }

  const mailboxId = await getMailboxIdByAddress(db, mailbox);
  if (!mailboxId) {
    const payload = { success: true, found: false, mailbox, total: 0, email: null, note: '邮箱不存在' };
    if (isTxt) return new Response('', { status: emptyStatus, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    return Response.json(payload, { status: emptyStatus });
  }

  const access = await getMailboxAccess(db, request, options, { mailboxId });
  if (!access.allowed) return latestError('Forbidden', 403, isTxt);

  // 查询最新一封（兼容旧库缺少 verification_code / preview 字段的情况）
  const queryLatest = async () => {
    try {
      const { results } = await db.prepare(`
        SELECT id, sender, to_addrs, subject, verification_code, preview, r2_object_key, received_at, is_read
        FROM messages
        WHERE mailbox_id = ?
        ORDER BY received_at DESC, id DESC
        LIMIT 1
      `).bind(mailboxId).all();
      return (results || [])[0] || null;
    } catch (_) {
      const { results } = await db.prepare(`
        SELECT id, sender, to_addrs, subject, r2_object_key, received_at, is_read
        FROM messages
        WHERE mailbox_id = ?
        ORDER BY received_at DESC, id DESC
        LIMIT 1
      `).bind(mailboxId).all();
      return (results || [])[0] || null;
    }
  };

  const deadline = Date.now() + waitSec * 1000;
  let row = null;
  for (;;) {
    row = await queryLatest();
    // since_id：只有出现更新的邮件才算命中，否则继续等（长轮询语义）
    if (row && sinceId && Number(row.id) <= sinceId) row = null;
    if (row) break;
    if (Date.now() + POLL_INTERVAL_MS > deadline) break;
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }

  // 统计总数（邮箱容量提示用，失败不影响主流程）
  let total = 0;
  try {
    const t = await db.prepare('SELECT COUNT(*) AS c FROM messages WHERE mailbox_id = ?').bind(mailboxId).first();
    total = Number(t?.c || 0);
  } catch (_) { }

  if (!row) {
    const payload = { success: true, found: false, mailbox, total, email: null, server_time: new Date().toISOString() };
    if (isTxt) return new Response('', { status: emptyStatus, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    return Response.json(payload, { status: emptyStatus });
  }

  if (markRead) {
    // AND is_read = 0：已读邮件不再产生写入，避免轮询把 D1 写入额度打满
    try { await db.prepare('UPDATE messages SET is_read = 1 WHERE id = ? AND is_read = 0').bind(row.id).run(); } catch (_) { }
  }

  const email = {
    id: row.id,
    mailbox,
    from: row.sender || '',
    to: row.to_addrs || mailbox,
    // 历史数据（本次修复前入库）主题是 MIME 编码的，读取时统一解码
    subject: decodeMimeHeader(row.subject || ''),
    code: row.verification_code || '',
    preview: row.preview || '',
    received_at: row.received_at || '',
    is_read: markRead ? 1 : Number(row.is_read || 0),
    download: row.r2_object_key ? `/api/email/${row.id}/download` : '',
    text: '',
    html: ''
  };

  if (wantBody) {
    const body = await loadBodyFromR2(options.r2, row.r2_object_key);
    email.text = body.text;
    email.html = body.html;
    if (!email.preview) {
      email.preview = String(body.text || body.html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 120);
    }
  }

  // 历史邮件入库时没有提取到 verification_code（旧版关键词表缺「安全代码」等），
  // 读取时用主题 + 预览 + 正文兜底再提取一次。
  if (!email.code) {
    try {
      email.code = extractVerificationCode({
        subject: email.subject,
        text: email.text || email.preview || ''
      }) || '';
    } catch (_) { /* 提取失败不影响主流程 */ }
  }

  // 纯文本整封输出，一个 URL 直接阅读 / 喂给脚本
  if (wantTxt && !field) {
    const bodyText = email.text || email.preview || '';
    const txt = [
      `Mailbox: ${email.mailbox}`,
      `From: ${email.from}`,
      `To: ${email.to}`,
      `Subject: ${email.subject}`,
      `Received: ${email.received_at}`,
      `Code: ${email.code}`,
      '',
      bodyText
    ].join('\n');
    return new Response(txt, {
      status: 200,
      headers: { ...latestHeaders(email), 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }

  // 单字段纯文本输出模式：一个 URL 直接拿结果
  if (field && field !== 'json') {
    const text = field === 'code' ? email.code
      : field === 'subject' ? email.subject
        : field === 'preview' ? email.preview
          : field === 'text' ? email.text
            : email.html;
    return new Response(String(text || ''), {
      status: 200,
      headers: { ...latestHeaders(email), 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }

  const payload = {
    success: true,
    found: true,
    mailbox,
    total,
    // 顶层冗余一份常用字段，脚本取值更省事
    id: email.id,
    subject: email.subject,
    code: email.code,
    from: email.from,
    received_at: email.received_at,
    email,
    server_time: new Date().toISOString()
  };

  return Response.json(payload, { headers: latestHeaders(email) });
}

export default { handleLatestApi };
