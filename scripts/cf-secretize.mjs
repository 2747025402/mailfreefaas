/**
 * 用 Cloudflare API 把 Worker 的明文绑定改为 secret_text。
 * 一次性工具，用完可删。
 */
import fs from 'node:fs';

const TOKEN = process.env.CF_TOKEN;
const ACCOUNT = process.env.CF_ACCOUNT;
const SCRIPT = 'mailfreefaas';
const SECRET_NAMES = new Set([
  'ADMIN_PASSWORD', 'GUEST_PASSWORD', 'JWT_TOKEN', 'JWT_TOKENGUEST_PASSWORD',
  'RESEND_API_KEY', 'SENDFLARE_API_KEY', 'CYBERPERSONS_API_KEY'
]);

const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}`;
const H = { Authorization: `Bearer ${TOKEN}` };

async function getSettings() {
  const r = await fetch(`${base}/settings`, { headers: H });
  const j = await r.json();
  if (!j.success) throw new Error('读取 settings 失败: ' + JSON.stringify(j.errors));
  return j.result;
}

async function patchSettings(bindings) {
  const fd = new FormData();
  fd.append('settings', new Blob([JSON.stringify({ bindings })], { type: 'application/json' }), 'settings');
  const r = await fetch(`${base}/settings`, { method: 'PATCH', headers: H, body: fd });
  const j = await r.json();
  return j;
}

async function putSecret(name, text) {
  const r = await fetch(`${base}/secrets`, {
    method: 'PUT',
    headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, type: 'secret_text', text })
  });
  return await r.json();
}

const cur = await getSettings();
const plain = {};
for (const b of cur.bindings) if (b.type === 'plain_text') plain[b.name] = b.text;
console.log('现有明文变量:', Object.keys(plain).sort().join(', '));

// 1) 先删掉敏感项（PATCH 时不给这些名字），让 secret 名字空出来
const kept = cur.bindings
  .filter(b => !(b.type === 'plain_text' && SECRET_NAMES.has(b.name)))
  .map(b => {
    if (b.type === 'plain_text') return { name: b.name, type: 'plain_text', text: b.text };
    if (b.type === 'secret_text') return { name: b.name, type: 'secret_text' };
    if (b.type === 'd1') return { name: b.name, type: 'd1', id: b.id };
    if (b.type === 'r2_bucket') return { name: b.name, type: 'r2_bucket', bucket_name: b.bucket_name };
    if (b.type === 'assets') return { name: b.name, type: 'assets' };
    return { name: b.name, type: b.type };
  });

const p1 = await patchSettings(kept);
console.log('步骤1 PATCH（移除敏感明文）:', p1.success ? 'OK' : JSON.stringify(p1.errors));

// 2) 再逐个写成 secret_text
for (const name of SECRET_NAMES) {
  if (plain[name] === undefined) { console.log(`  ${name}: 线上无明文值，跳过`); continue; }
  const res = await putSecret(name, String(plain[name]));
  console.log(`  ${name}: ${res.success ? 'OK' : JSON.stringify(res.errors)}`);
}

// 3) 确保 LATEST_API_KEY 存在
if (process.env.LATEST_KEY) {
  const res = await putSecret('LATEST_API_KEY', process.env.LATEST_KEY);
  console.log(`  LATEST_API_KEY: ${res.success ? 'OK' : JSON.stringify(res.errors)}`);
}

const after = await getSettings();
console.log('\n最终绑定:');
for (const b of after.bindings) console.log(`  ${b.name.padEnd(24)} ${b.type}`);
