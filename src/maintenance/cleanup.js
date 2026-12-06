/**
 * 邮件清理核心逻辑。
 * @module maintenance/cleanup
 *
 * 三处共用：
 *   1. 定时任务 scheduled()（wrangler.toml [triggers] crons）
 *   2. 管理页「立即清理 / 清空全部」按钮
 *   3. /api/cleanup、/api/clear 接口（支持 ?key= 令牌，不需要协议头）
 */

import { getInitializedDatabase } from '../db/index.js';

// 单次清理最多处理的邮件数，避免 Worker 超时
const DEFAULT_MAX_ROWS = 2000;
// 单批 SQL 删除 / R2 删除的数量
const CHUNK_SIZE = 200;
// R2 并发删除数
const R2_CONCURRENCY = 8;

const SETTINGS_TABLE = 'app_settings';
const LAST_RUN_KEY = 'cleanup:last_run';

/**
 * 把毫秒时间戳转成 SQLite 儒略日，用于 julianday(received_at) 比较。
 * @param {number} ms - 毫秒时间戳
 * @returns {number} 儒略日
 */
export function toJulianDay(ms) {
  return ms / 86400000 + 2440587.5;
}

/**
 * N 天前的儒略日
 * @param {number} days - 天数
 * @returns {number} 儒略日
 */
export function julianDaysAgo(days) {
  return toJulianDay(Date.now() - Math.max(0, Number(days) || 0) * 86400000);
}

/**
 * 读取保留天数配置（MAIL_RETENTION_DAYS，默认 7；<=0 表示不自动清理）
 * @param {object} env - 环境变量
 * @returns {number} 天数
 */
export function getRetentionDays(env) {
  const raw = env?.MAIL_RETENTION_DAYS;
  if (raw === undefined || raw === null || raw === '') return 7;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : 7;
}

/**
 * 是否启用「全清模式」（AUTO_CLEAR_ALL=1：定时任务每次清空所有邮件）
 * @param {object} env - 环境变量
 * @returns {boolean}
 */
export function isClearAllMode(env) {
  return String(env?.AUTO_CLEAR_ALL || '').trim() === '1';
}

/**
 * 保证 app_settings 表存在（用于记录最近一次清理）
 * @param {object} db - D1 连接
 */
async function ensureSettingsTable(db) {
  await db.exec(`CREATE TABLE IF NOT EXISTS ${SETTINGS_TABLE} (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );`);
}

/**
 * 记录最近一次清理结果
 * @param {object} db - D1 连接
 * @param {object} run - 运行结果
 */
async function recordRun(db, run) {
  try {
    await ensureSettingsTable(db);
    await db.prepare(
      `INSERT INTO ${SETTINGS_TABLE} (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
    ).bind(LAST_RUN_KEY, JSON.stringify(run)).run();
  } catch (_) { /* 记录失败不影响清理 */ }
}

/**
 * 分批删除 R2 对象
 * @param {object} r2 - R2 绑定
 * @param {Array<string>} keys - 对象 key 列表
 * @returns {Promise<number>} 成功删除数量
 */
async function deleteR2Objects(r2, keys) {
  if (!r2 || !keys?.length) return 0;
  let deleted = 0;
  for (let i = 0; i < keys.length; i += R2_CONCURRENCY) {
    const slice = keys.slice(i, i + R2_CONCURRENCY);
    const results = await Promise.all(slice.map(async (key) => {
      try {
        await r2.delete(key);
        return 1;
      } catch (err) {
        console.error('删除 R2 对象失败:', key, err?.message || err);
        return 0;
      }
    }));
    deleted += results.reduce((a, b) => a + b, 0);
  }
  return deleted;
}

/**
 * 通用邮件清理。
 * @param {object} db - D1 连接
 * @param {object} r2 - R2 绑定（可为空）
 * @param {object} options
 * @param {number|null} [options.mailboxId] - 只清某个邮箱
 * @param {number|null} [options.beforeJulian] - 只清早于该儒略日的邮件
 * @param {boolean} [options.withR2=true] - 是否同时删除 R2 原始 EML
 * @param {number} [options.maxRows=2000] - 单次最多删除行数
 * @returns {Promise<{deleted:number, r2Deleted:number, truncated:boolean}>}
 */
export async function cleanupMessages(db, r2, {
  mailboxId = null,
  beforeJulian = null,
  withR2 = true,
  maxRows = DEFAULT_MAX_ROWS,
} = {}) {
  const where = [];
  const params = [];
  if (mailboxId) { where.push('mailbox_id = ?'); params.push(Number(mailboxId)); }
  if (beforeJulian) { where.push('julianday(received_at) < ?'); params.push(Number(beforeJulian)); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  let deleted = 0;
  let r2Deleted = 0;
  let truncated = false;

  for (;;) {
    if (deleted >= maxRows) { truncated = true; break; }

    const chunkLimit = Math.min(CHUNK_SIZE, maxRows - deleted);
    const { results } = await db.prepare(
      `SELECT id, r2_object_key FROM messages ${whereSql} ORDER BY id ASC LIMIT ?`
    ).bind(...params, chunkLimit).all();

    const rows = results || [];
    if (!rows.length) break;

    const ids = rows.map(r => r.id);
    const keys = withR2
      ? rows.map(r => r.r2_object_key).filter(k => k && String(k).trim())
      : [];

    const placeholders = ids.map(() => '?').join(',');
    const res = await db.prepare(`DELETE FROM messages WHERE id IN (${placeholders})`).bind(...ids).run();
    deleted += (res?.meta?.changes || ids.length);

    if (keys.length) r2Deleted += await deleteR2Objects(r2, keys);

    if (rows.length < chunkLimit) break;
  }

  return { deleted, r2Deleted, truncated };
}

/**
 * 定时任务：按保留天数（或全清模式）清理，并记录运行结果。
 * @param {object} env - Worker 环境变量
 * @param {object} [options]
 * @param {string} [options.reason='cron'] - 触发来源
 * @param {number|null} [options.days] - 覆盖保留天数
 * @param {boolean|null} [options.clearAll] - 覆盖全清模式
 * @returns {Promise<object>} 运行结果
 */
export async function runScheduledCleanup(env, { reason = 'cron', days = null, clearAll = null } = {}) {
  const startedAt = Date.now();
  const db = await getInitializedDatabase(env);
  const r2 = env?.MAIL_EML || null;

  const retention = days === null ? getRetentionDays(env) : Number(days);
  const allMode = clearAll === null ? isClearAllMode(env) : !!clearAll;

  const result = {
    reason,
    mode: allMode ? 'all' : 'retention',
    retention_days: retention,
    started_at: new Date(startedAt).toISOString(),
    deleted: 0,
    r2Deleted: 0,
    truncated: false,
    skipped: false
  };

  if (!allMode && !(retention > 0)) {
    result.skipped = true;
    result.finished_at = new Date().toISOString();
    await recordRun(db, result);
    return result;
  }

  try {
    const { deleted, r2Deleted, truncated } = await cleanupMessages(db, r2, {
      beforeJulian: allMode ? null : julianDaysAgo(retention),
      withR2: true
    });
    result.deleted = deleted;
    result.r2Deleted = r2Deleted;
    result.truncated = truncated;
  } catch (err) {
    result.error = String(err?.message || err);
    console.error('定时清理失败:', err);
  }

  result.finished_at = new Date().toISOString();
  result.duration_ms = Date.now() - startedAt;
  await recordRun(db, result);
  return result;
}

/**
 * 清理状态：配置 + 存量统计 + 最近一次运行
 * @param {object} db - D1 连接
 * @param {object} env - 环境变量
 * @returns {Promise<object>}
 */
export async function getCleanupStatus(db, env) {
  const retention = getRetentionDays(env);
  const allMode = isClearAllMode(env);

  let total = 0;
  let expired = 0;
  let oldest = null;

  try {
    const t = await db.prepare('SELECT COUNT(*) AS c FROM messages').first();
    total = Number(t?.c || 0);
    const o = await db.prepare('SELECT MIN(received_at) AS oldest FROM messages').first();
    oldest = o?.oldest || null;
    if (!allMode && retention > 0) {
      const e = await db.prepare('SELECT COUNT(*) AS c FROM messages WHERE julianday(received_at) < ?')
        .bind(julianDaysAgo(retention)).first();
      expired = Number(e?.c || 0);
    }
  } catch (err) {
    console.error('统计邮件失败:', err);
  }

  let lastRun = null;
  try {
    await ensureSettingsTable(db);
    const row = await db.prepare(`SELECT value FROM ${SETTINGS_TABLE} WHERE key = ?`).bind(LAST_RUN_KEY).first();
    if (row?.value) lastRun = JSON.parse(row.value);
  } catch (_) { /* ignore */ }

  return {
    success: true,
    retention_days: retention,
    auto_clear_all: allMode,
    cron_schedule: String(env?.CLEANUP_CRON_HINT || '0 3 * * *'),
    total_messages: total,
    expired_messages: expired,
    oldest_received_at: oldest,
    last_run: lastRun,
    server_time: new Date().toISOString()
  };
}

export default { cleanupMessages, runScheduledCleanup, getCleanupStatus, julianDaysAgo, getRetentionDays };
