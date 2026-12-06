/**
 * 通过 GitHub Contents API 更新单个文件（绕过不稳定的 git 直连）。
 * 用法：node scripts/gh-push-file.mjs <本地路径> <仓库内路径>
 */
import fs from 'node:fs';

const TOKEN = process.env.GH_TOKEN;
const OWNER = '2747025402';
const REPO = 'mailfreefaas';
const BRANCH = 'main';

const localPath = process.argv[2];
const repoPath = process.argv[3];
const commitMessage = process.argv[4] || `update ${repoPath}`;

const content = fs.readFileSync(localPath);
const b64 = content.toString('base64');

const api = `https://api.github.com/repos/${OWNER}/${REPO}/contents/${encodeURIComponent(repoPath).replace(/%2F/g, '/')}`;

async function gh(url, opts = {}) {
  const r = await fetch(url, {
    ...opts,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'iris-push',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.headers || {})
    }
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { }
  return { status: r.status, json, text };
}

// 1) 取当前文件 sha（不存在则视为新建）
const cur = await gh(`${api}?ref=${BRANCH}`);
let sha = null;
if (cur.status === 200 && cur.json?.sha) {
  sha = cur.json.sha;
  console.log(`现有文件 sha: ${sha}`);
} else if (cur.status === 404) {
  console.log('文件不存在，将新建');
} else {
  console.log('读取失败:', cur.status, cur.text.slice(0, 200));
}

// 2) 提交
const body = { message: commitMessage, content: b64, branch: BRANCH };
if (sha) body.sha = sha;

const res = await gh(api, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

if (res.status === 200 || res.status === 201) {
  console.log('✅ 提交成功');
  console.log('   commit:', res.json.commit.sha.slice(0, 7));
  console.log('   url   :', res.json.commit.html_url);
} else {
  console.log('❌ 提交失败:', res.status);
  console.log(res.text.slice(0, 500));
  process.exit(1);
}
