/**
 * 本地冒烟测试（不依赖 wrangler / Cloudflare）
 *
 * 用 node:sqlite 模拟 D1，用 Map 模拟 R2，直接调用 Worker 的 fetch / scheduled。
 * 运行：node scripts/local-smoke.mjs
 */

import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname || '.', '..');

// ---------- D1 适配层 ----------
class D1Adapter {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.name = 'local-smoke';
  }
  prepare(sql) {
    const db = this.db;
    const stmt = (params) => {
      const s = db.prepare(sql);
      return s;
    };
    const self = this;
    const wrapper = {
      _params: [],
      bind(...p) { this._params = p; return this; },
      async all() {
        const s = db.prepare(sql);
        const rows = this._params.length ? s.all(...this._params) : s.all();
        return { results: rows, success: true, meta: {} };
      },
      async first() {
        const s = db.prepare(sql);
        const row = this._params.length ? s.get(...this._params) : s.get();
        return row ?? null;
      },
      async run() {
        const s = db.prepare(sql);
        const r = this._params.length ? s.run(...this._params) : s.run();
        return { success: true, meta: { changes: r.changes, last_row_id: r.lastInsertRowid } };
      }
    };
    return wrapper;
  }
  exec(sql) { this.db.exec(sql); }
}

// ---------- 假 R2 ----------
function createFakeR2() {
  const store = new Map();
  return {
    _store: store,
    async put(key, value) { store.set(key, value); return {}; },
    async get(key) {
      if (!store.has(key)) return null;
      const v = store.get(key);
      const buf = typeof v === 'string' ? new TextEncoder().encode(v) : v;
      return {
        text: async () => new TextDecoder().decode(buf),
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      };
    },
    async delete(key) { const had = store.has(key); store.delete(key); return had; }
  };
}

// ---------- 工具 ----------
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  —— ' + detail : ''}`);
}

function daysAgoISO(days) {
  return new Date(Date.now() - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
}

async function main() {
  const dbfile = path.join(os.tmpdir(), `mailfreefaas-smoke-${Date.now()}.db`);
  const db = new D1Adapter(dbfile);
  const r2 = createFakeR2();

  const JWT_TOKEN = 'root-token-test';
  const LATEST_API_KEY = 'readonly-token-test';

  const env = {
    TEMP_MAIL_DB: db,
    MAIL_EML: r2,
    MAIL_DOMAIN: 'test.local',
    ADMIN_NAME: 'admin',
    ADMIN_PASSWORD: 'admin123',
    GUEST_PASSWORD: 'guest',
    JWT_TOKEN,
    LATEST_API_KEY,
    MAIL_RETENTION_DAYS: '7',
    AUTO_CLEAR_ALL: '0',
    SESSION_EXPIRE_DAYS: '1'
  };

  // 初始化表结构
  const { initDatabase } = await import(pathToFileURL(path.join(ROOT, 'src/db/init.js')).href);
  await initDatabase(db);

  // 造数据
  db.db.prepare("INSERT INTO mailboxes (address, local_part, domain) VALUES (?,?,?)").run('a@test.local', 'a', 'test.local');
  const mb = db.db.prepare('SELECT id FROM mailboxes WHERE address = ?').get('a@test.local');

  const insMsg = db.db.prepare(`INSERT INTO messages (mailbox_id, sender, to_addrs, subject, verification_code, preview, r2_object_key, received_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  insMsg.run(mb.id, 'noreply@x.com', 'a@test.local', '旧邮件 验证码 111111', '111111', '旧', '2026/01/01/a@test.local/old.eml', daysAgoISO(30));
  insMsg.run(mb.id, 'noreply@y.com', 'a@test.local', 'Your code is 654321', '654321', '预览', '2026/01/02/a@test.local/new.eml', daysAgoISO(1));
  insMsg.run(mb.id, 'noreply@z.com', 'a@test.local', '中间邮件', '222222', '预览2', '2026/01/03/a@test.local/mid.eml', daysAgoISO(10));
  r2._store.set('2026/01/03/a@test.local/mid.eml', 'Subject: mid\r\n\r\nbody mid');
  r2._store.set('2026/01/02/a@test.local/new.eml', 'Subject: new\r\n\r\n验证码 654321');

  const worker = (await import(pathToFileURL(path.join(ROOT, 'src/server.js')).href)).default;
  const call = async (u, init = {}) => {
    const req = new Request(`http://localhost${u}`, init);
    return worker.fetch(req, env, { waitUntil(_p) { }, passThroughOnException() { } });
  };
  const json = async (r) => { try { return await r.json(); } catch { return null; } };

  // 1. 无令牌
  let r = await call('/api/latest?mailbox=a@test.local');
  check('无令牌 → 401', r.status === 401, `status=${r.status}`);

  // 2. 错误令牌
  r = await call('/api/latest?mailbox=a@test.local&key=wrong');
  check('错误令牌 → 401', r.status === 401, `status=${r.status}`);

  // 3. 正确令牌，取最新一封
  r = await call(`/api/latest?mailbox=a@test.local&key=${LATEST_API_KEY}`);
  let body = await json(r);
  check('URL 令牌取最新一封', r.status === 200 && body?.found === true && body?.code === '654321',
    `status=${r.status} code=${body?.code} subject=${body?.subject}`);

  // 4. field=code 纯文本
  r = await call(`/api/latest?mailbox=a@test.local&key=${LATEST_API_KEY}&field=code`);
  const txt = (await r.text()).trim();
  check('field=code 返回纯文本', r.status === 200 && txt === '654321', `body="${txt}"`);

  // 4b. format=txt 纯文本整封
  r = await call(`/api/latest?mailbox=a@test.local&key=${LATEST_API_KEY}&format=txt`);
  const txtAll = await r.text();
  check('format=txt 返回整封纯文本',
    r.status === 200 && txtAll.includes('Subject: Your code is 654321') && txtAll.includes('Code: 654321'),
    JSON.stringify(txtAll.slice(0, 48)));

  // 4c. 响应头直接带走验证码
  r = await call(`/api/latest?mailbox=a@test.local&key=${LATEST_API_KEY}`);
  const codeHdr = r.headers.get('X-Verification-Code');
  const mbHdr = r.headers.get('X-Mailbox');
  check('X-Verification-Code / X-Mailbox 响应头', codeHdr === '654321' && mbHdr === 'a@test.local',
    `code=${codeHdr} mailbox=${mbHdr}`);

  // 4d. TXT 模式下错误也保持纯文本
  r = await call(`/api/latest?key=${LATEST_API_KEY}&format=txt`);
  const errTxt = await r.text();
  const errCt = r.headers.get('Content-Type') || '';
  check('TXT 模式错误仍为 text/plain', r.status === 400 && errCt.includes('text/plain') && !errTxt.trim().startsWith('{'),
    `status=${r.status} ct=${errCt}`);

  // 5. 带正文（R2 解析）
  r = await call(`/api/latest?mailbox=a@test.local&key=${LATEST_API_KEY}&body=1`);
  body = await json(r);
  check('body=1 从 R2 取正文', body?.email?.text?.includes('654321') === true, `text="${body?.email?.text}"`);

  // 6. since_id 过滤（最新一封 id 不 > since_id 时返回 found:false）
  const newestId = body?.email?.id;
  r = await call(`/api/latest?mailbox=a@test.local&key=${LATEST_API_KEY}&since_id=${newestId}`);
  body = await json(r);
  check('since_id 过滤生效', body?.found === false, `found=${body?.found}`);

  // 7. 只读令牌不能删除
  r = await call(`/api/clear?mailbox=a@test.local&key=${LATEST_API_KEY}`, { method: 'POST' });
  check('只读令牌不能清空 → 403', r.status === 403, `status=${r.status} body=${JSON.stringify(await json(r))}`);

  // 7b. 只读令牌用 GET 调 /api/clear 也必须被拒（否则等于删除后门）
  r = await call(`/api/clear?mailbox=a@test.local&key=${LATEST_API_KEY}`);
  check('只读令牌 GET 清空 → 403', r.status === 403, `status=${r.status}`);

  // 7c. 超管令牌 GET 清空缺 confirm → 拒绝
  r = await call(`/api/clear?all=1&key=${JWT_TOKEN}`);
  check('超管令牌 GET 清空缺 confirm → 401/400', r.status === 401 || r.status === 400, `status=${r.status}`);

  // 8. 超管令牌 GET 状态
  r = await call(`/api/cleanup?key=${JWT_TOKEN}`);
  body = await json(r);
  check('GET /api/cleanup 状态', r.status === 200 && body?.total_messages === 3,
    `total=${body?.total_messages} expired=${body?.expired_messages} retention=${body?.retention_days}`);

  // 9. 立即清理（保留 7 天）：应删掉 10 天前 + 30 天前两条
  r = await call(`/api/cleanup?key=${JWT_TOKEN}`, { method: 'POST' });
  body = await json(r);
  check('POST /api/cleanup 按保留天数清理', body?.deleted === 2 && body?.r2Deleted >= 1,
    `deleted=${body?.deleted} r2=${body?.r2Deleted}`);

  // 10. 残留数
  const left = db.db.prepare('SELECT COUNT(*) AS c FROM messages').get();
  check('清理后剩余 1 封', left.c === 1, `left=${left.c}`);

  // 11. 清空全部（需 confirm=1）
  r = await call(`/api/clear?all=1&confirm=1&key=${JWT_TOKEN}`, { method: 'POST' });
  body = await json(r);
  check('清空全部邮件', body?.success === true && body?.deleted === 1, `deleted=${body?.deleted}`);

  // 12. 清空全部但不带 confirm（GET）
  r = await call(`/api/clear?all=1&key=${JWT_TOKEN}`);
  check('全站清空缺少 confirm → 被拦截', r.status === 401 || r.status === 400, `status=${r.status}`);

  // 13. 定时任务入口
  insMsg.run(mb.id, 'x@y.com', 'a@test.local', '过期邮件', '999999', 'p', 'k1', daysAgoISO(20));
  const { runScheduledCleanup } = await import(pathToFileURL(path.join(ROOT, 'src/maintenance/cleanup.js')).href);
  const run = await runScheduledCleanup(env, { reason: 'smoke' });
  check('scheduled 清理入口可执行', run.deleted >= 1, `deleted=${run.deleted} mode=${run.mode}`);

  // 14. 邮箱不存在
  r = await call(`/api/latest?mailbox=none@test.local&key=${JWT_TOKEN}`);
  body = await json(r);
  check('不存在的邮箱 → found:false', body?.found === false, `found=${body?.found}`);

  // 15. 老接口不受影响：DELETE /api/emails 用 URL 令牌
  insMsg.run(mb.id, 'q@y.com', 'a@test.local', '待清空', '123123', 'p', 'k2', daysAgoISO(0));
  r = await call(`/api/emails?mailbox=a@test.local&key=${JWT_TOKEN}`, { method: 'DELETE' });
  body = await json(r);
  check('DELETE /api/emails 支持 URL 令牌', body?.success === true && body?.deletedCount === 1,
    `deletedCount=${body?.deletedCount}`);

  try { db.db.close(); } catch (_) { }
  try { fs.rmSync(dbfile, { force: true }); } catch (_) { }

  const failed = results.filter(x => !x.ok);
  console.log(`\n===== ${results.length - failed.length}/${results.length} 通过 =====`);
  if (failed.length) {
    console.log('失败项：', failed.map(f => f.name).join(' | '));
    process.exit(1);
  }
}

main().catch(err => {
  console.error('冒烟测试异常:', err);
  process.exit(2);
});
