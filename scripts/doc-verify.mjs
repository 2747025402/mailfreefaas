/**
 * 文档一致性核验（走 curl 子进程，规避 Node fetch 的 TLS 指纹被 Cloudflare 拦截）
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.BASE || 'https://youxiang.wrmaill.top';
const ROOT = process.env.ROOT_TOKEN || 'dfvhluhdaslufhvdv';
const ROK = process.env.READONLY_TOKEN || 'lk_7f3c9a2e5b8d41c6';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-'));
let seq = 0;

function curl(urlPath, method = 'GET') {
  const hFile = path.join(tmpDir, `h${seq}.txt`);
  const bFile = path.join(tmpDir, `b${seq}.txt`);
  seq++;
  const args = [
    '-s', '-D', hFile, '-o', bFile,
    '-w', '%{http_code}',
    '--max-time', '25',
    '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  ];
  if (method !== 'GET') args.push('-X', method);
  args.push(BASE + urlPath);

  let status = '0';
  try { status = execFileSync('curl.exe', args, { encoding: 'utf8' }).trim(); } catch { }
  const body = fs.existsSync(bFile) ? fs.readFileSync(bFile, 'utf8') : '';
  const head = fs.existsSync(hFile) ? fs.readFileSync(hFile, 'utf8') : '';
  const ctMatch = head.match(/content-type:\s*([^\r\n]+)/i);
  const hasXMailbox = /x-mailbox:/i.test(head);
  return { status: Number(status), ct: ctMatch ? ctMatch[1].trim() : '', body, hasXMailbox };
}

const results = [];
function check(name, expect, fn, { path: p, method = 'GET' } = {}) {
  const r = curl(p, method);
  const ok = fn(r);
  results.push({ name, expect, actual: `${r.status} ${r.ct}`, ok, body: ok ? '' : r.body.slice(0, 100) });
}

const L = (q) => `/api/latest?mailbox=x@wrmaill.top&key=${ROOT}${q || ''}`;

// URL 令牌
check('?key= 生效', '200', r => r.status === 200, { path: L() });
check('?token= 别名生效', '200', r => r.status === 200, { path: `/api/latest?mailbox=x@wrmaill.top&token=${ROOT}` });
check('?api_key= 别名生效', '200', r => r.status === 200, { path: `/api/latest?mailbox=x@wrmaill.top&api_key=${ROOT}` });
check('?apikey= 别名生效', '200', r => r.status === 200, { path: `/api/latest?mailbox=x@wrmaill.top&apikey=${ROOT}` });
check('?access_key= 别名生效', '200', r => r.status === 200, { path: `/api/latest?mailbox=x@wrmaill.top&access_key=${ROOT}` });
check('无效令牌 401', '401', r => r.status === 401, { path: '/api/latest?mailbox=x@wrmaill.top&key=bad' });
check('?admin_token= 不支持 401', '401', r => r.status === 401, { path: `/api/session?admin_token=${ROOT}` });

// 只读令牌
check('只读令牌可读 latest', '200', r => r.status === 200, { path: `/api/latest?mailbox=x@wrmaill.top&key=${ROK}` });
check('只读令牌 GET clear 403', '403', r => r.status === 403, { path: `/api/clear?mailbox=x@wrmaill.top&key=${ROK}` });
check('只读令牌 POST clear 403', '403', r => r.status === 403, { path: `/api/clear?mailbox=x@wrmaill.top&key=${ROK}`, method: 'POST' });

// format / field
check('format=txt → text/plain', '200 text/plain', r => r.status === 200 && r.ct.includes('text/plain'), { path: L('&format=txt') });
check('format=plain 别名', '200 text/plain', r => r.status === 200 && r.ct.includes('text/plain'), { path: L('&format=plain') });
check('field=code → text/plain', '200 text/plain', r => r.status === 200 && r.ct.includes('text/plain'), { path: L('&field=code') });
check('field 非法值 400', '400', r => r.status === 400, { path: L('&field=bogus') });

// 响应头
check('JSON 带 X-Mailbox 头', 'header 存在', r => r.hasXMailbox, { path: L() });

// empty
check('empty=404 无邮件 → 404', '404', r => r.status === 404, { path: `/api/latest?mailbox=none@wrmaill.top&key=${ROK}&empty=404` });

// 管理接口
check('GET /api/cleanup', '200 含 retention_days', r => r.status === 200 && r.body.includes('retention_days'), { path: `/api/cleanup?key=${ROOT}` });
check('GET /api/domains', '200', r => r.status === 200, { path: `/api/domains?key=${ROOT}` });
check('GET /api/mailboxes', '200', r => r.status === 200, { path: `/api/mailboxes?key=${ROOT}` });

console.log('\n=== 文档一致性核验（curl 通道）===\n');
let pass = 0;
for (const r of results) {
  if (r.ok) { pass++; console.log(`✅ ${r.name}`); }
  else console.log(`❌ ${r.name}\n   期望: ${r.expect}\n   实际: ${r.actual}\n   ${r.body}`);
}
console.log(`\n===== ${pass}/${results.length} 通过 =====`);
fs.rmSync(tmpDir, { recursive: true, force: true });
if (pass !== results.length) process.exitCode = 1;
