# API 接口文档

## 目录

- [认证与权限](#认证与权限)
- [认证相关](#认证相关)
- [邮箱管理](#邮箱管理)
- [邮箱设置](#邮箱设置)
- [邮件操作](#邮件操作)
- [免请求头取信（最新一封）](#免请求头取信最新一封)
- [邮件清理与定时清理](#邮件清理与定时清理)
- [邮件发送](#邮件发送)
- [用户管理](#用户管理)
- [系统接口](#系统接口)

---

## 认证与权限

### 🔐 根管理员令牌（Root Admin Override）

当请求方携带与服务端环境变量 `JWT_TOKEN`（别名 `JWT_SECRET`）完全一致的令牌时，将跳过会话 Cookie/JWT 校验，直接被识别为最高管理员（strictAdmin）。

**配置项：**
- `wrangler.toml` → `[vars]` → `JWT_TOKEN="你的超管令牌"`

**令牌携带方式（任选其一）：**
- Header（标准）：`Authorization: Bearer <JWT_TOKEN>`
- Header（自定义）：`X-Admin-Token: <JWT_TOKEN>`

> 注意：**不支持** `?admin_token=` 查询参数方式。

**生效范围：**
- 所有受保护的后端接口：`/api/*`
- 会话检查：`GET /api/session`
- 管理页服务端访问判定（`/admin`/`/admin.html`）与未知路径的认证判断

**行为说明：**
- 命中令牌后，鉴权载荷为：`{ role: 'admin', username: '__root__', userId: 0 }`
- `strictAdmin` 判定对 `__root__` 为 true（与严格管理员等价）
- 若未携带或不匹配，则回退到原有 Cookie/JWT 会话验证

**使用示例：**

```bash
# Authorization 头
curl -H "Authorization: Bearer <JWT_TOKEN>" https://your.domain/api/mailboxes

# X-Admin-Token 头
curl -H "X-Admin-Token: <JWT_TOKEN>" https://your.domain/api/domains
```

**安全提示：** 严格保密 `JWT_TOKEN`，并定期更换。

### 🔑 URL 令牌（免请求头）

除了上面的 `Authorization` / `X-Admin-Token`，还支持**把令牌直接写在 URL 查询串**里，浏览器地址栏打开就能用，脚本里一条 `curl` 也行，完全不需要协议头。

**支持的参数名（任选其一，按顺序取第一个）：**

| 参数 | 示例 |
|------|------|
| `key` | `?key=xxx` |
| `token` | `?token=xxx` |
| `api_key` / `apikey` | `?api_key=xxx` |
| `access_key` | `?access_key=xxx` |

**令牌种类：**

| 令牌 | 环境变量 | 权限 |
|------|----------|------|
| 超管令牌 | `JWT_TOKEN`（别名 `JWT_SECRET`） | 等价 `__root__` 严格管理员，可读写、可清空 |
| 只读令牌 | `LATEST_API_KEY`（别名 `API_READONLY_TOKEN`） | 仅供读取：`/api/latest`、`/api/emails` 等 GET 接口；任何写操作一律 403 |

> 只读令牌建议给第三方 / 手机快捷指令使用，泄露也只能读。

**只读令牌的写操作限制（重要）：**

- 非 `GET`/`HEAD` 方法（`POST`/`PUT`/`PATCH`/`DELETE`）一律 403
- **`GET /api/clear` 也算写操作**，只读令牌调用返回 403 —— 清空即删除，不能因为方法是 GET 就放行
- `POST /api/cleanup` 同样 403

**超管令牌的 GET 清空保护：**

- 用 `GET` 调用 `/api/clear` 时必须带 `confirm=1`，否则返回 401
- 目的：防止链接被浏览器预取、爬虫或聊天软件预览误触发全量删除
- `POST` / `DELETE` 方式调用不受此限制

**允许 URL 令牌的路径（白名单，其余路径必须走请求头）：**

| 方法 | 路径 |
|------|------|
| GET | `/api/latest`、`/api/emails`、`/api/mailbox/info`、`/api/mailboxes`、`/api/domains`、`/api/cleanup` |
| POST | `/api/cleanup`、`/api/admin/cleanup` |
| POST/DELETE | `/api/emails`（清空单邮箱）、`/api/clear` |
| GET/DELETE | `/api/email/:id`（详情）、`/api/email/:id/download`（下载 EML） |

> `/api/email/*` 前缀对所有方法开放给 URL 令牌，但**只读令牌仍受方法限制**：`DELETE /api/email/:id` 会被 403。

**示例：**

```bash
# 取最新一封（只读令牌即可）
curl "https://your.domain/api/latest?mailbox=a@your.domain&key=<LATEST_API_KEY>"

# 只要验证码（直接返回纯文本）
curl "https://your.domain/api/latest?mailbox=a@your.domain&key=<LATEST_API_KEY>&field=code"
```

> 令牌写在 URL 会留在浏览器历史、代理日志和 Referer 里，请使用**只读令牌**，并定期更换；超管令牌尽量只在本机 `curl` 用。

### 用户角色

| 角色 | 说明 |
|------|------|
| `strictAdmin` | 最高管理员，完全系统访问权限 |
| `admin` | 管理员，用户管理和邮箱控制 |
| `user` | 普通用户，只能管理分配的邮箱 |
| `mailbox` | 邮箱用户，只能访问自己的单个邮箱 |
| `guest` | 访客，只读模拟数据 |

---

## 认证相关

### POST /api/login
用户登录

**请求参数：**
```json
{
  "username": "用户名或邮箱地址",
  "password": "密码"
}
```

**支持的登录方式：**
1. 管理员登录：使用 `ADMIN_NAME` / `ADMIN_PASSWORD`（别名 `ADMIN_PASS`）环境变量
2. 访客登录：用户名 `guest`，密码为 `GUEST_PASSWORD` 环境变量
3. 普通用户登录：数据库 `users` 表中的用户
4. 邮箱登录：使用邮箱地址登录（需启用 `can_login`）

**返回示例（管理员）：**
```json
{
  "success": true,
  "role": "admin",
  "can_send": 1,
  "mailbox_limit": 9999
}
```

**返回示例（访客）：**
```json
{
  "success": true,
  "role": "guest"
}
```

**返回示例（普通用户）：**
```json
{
  "success": true,
  "role": "user",
  "can_send": 0,
  "mailbox_limit": 10
}
```

**返回示例（邮箱用户）：**
```json
{
  "success": true,
  "role": "mailbox",
  "mailbox": "test@example.com",
  "can_send": 0,
  "mailbox_limit": 1
}
```

**限速：** 60 秒内最多 10 次请求。

### POST /api/logout
用户退出登录

**返回：**
```json
{ "success": true }
```

### GET /api/session
验证当前会话状态

**返回：**
```json
{
  "authenticated": true,
  "role": "admin",
  "username": "admin",
  "strictAdmin": true,
  "mailboxAddress": "test@example.com"
}
```

> `mailboxAddress` 字段仅在 `role` 为 `mailbox` 时返回。

---

## 邮箱管理

### GET /api/domains
获取可用域名列表

**返回：**
```json
["example.com", "mail.example.com"]
```

### GET /api/generate
随机生成新的临时邮箱

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `length` | number | 可选，随机字符串长度 |
| `domainIndex` | number | 可选，选择域名索引（默认 0） |

**返回：**
```json
{
  "email": "abc123@example.com",
  "expires": 1704067200000
}
```

> 已登录用户调用时会自动将邮箱分配给当前用户。

### POST /api/create
自定义创建邮箱

**请求参数：**
```json
{
  "local": "myname",
  "domainIndex": 0
}
```

**返回：**
```json
{
  "email": "myname@example.com",
  "expires": 1704067200000
}
```

> 已登录用户调用时会自动将邮箱分配给当前用户。

### GET /api/mailboxes
获取邮箱列表

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `limit` | number | 分页大小（默认 100，最大 500） |
| `offset` | number | 偏移量 |
| `page` | number | 页码（与 `limit`/`offset` 互斥，使用 `page`/`size` 分页） |
| `size` | number | 每页数量（默认 20，最大 500） |
| `domain` | string | 按域名筛选 |
| `favorite` | string | 按收藏状态筛选（`true`/`1`/`favorite` 或 `false`/`0`/`not-favorite`） |
| `forward` | string | 按转发状态筛选（`true`/`1`/`has-forward` 或 `false`/`0`/`no-forward`） |
| `login` | string | 按登录权限筛选（`true`/`1`/`allowed` 或 `false`/`0`/`denied`） |
| `q` | string | 模糊搜索邮箱地址 |

**返回：**
```json
{
  "list": [
    {
      "id": 1,
      "address": "test@example.com",
      "created_at": "2024-01-01 00:00:00",
      "is_pinned": 1,
      "password_is_default": 1,
      "can_login": 0,
      "forward_to": "backup@gmail.com",
      "is_favorite": 1
    }
  ],
  "total": 42
}
```

> 严格管理员可以看到所有邮箱；普通用户只能看到自己关联的邮箱。

### DELETE /api/mailboxes
删除指定邮箱

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `address` | string | 要删除的邮箱地址 |

**返回：**
```json
{ "success": true, "deleted": true }
```

> 管理员可删除自己关联的邮箱；严格管理员可删除任意邮箱。删除时会同时清除该邮箱下的所有邮件。

### GET /api/user/quota
获取当前用户的邮箱配额

**返回（普通用户）：**
```json
{
  "limit": 10,
  "used": 3,
  "remaining": 7
}
```

**返回（管理员）：**
```json
{
  "limit": -1,
  "used": 150,
  "remaining": -1,
  "note": "管理员无邮箱数量限制"
}
```

### GET /api/mailbox/info
获取单个邮箱详细信息

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `address` | string | 邮箱地址（必需） |

**返回：**
```json
{
  "id": 1,
  "address": "test@example.com",
  "is_favorite": true,
  "forward_to": "backup@gmail.com",
  "can_login": false
}
```

### POST /api/mailboxes/pin
切换邮箱置顶状态

**参数：**
| 参数 | 类型 | 来源 | 说明 |
|------|------|------|------|
| `address` | string | Query 或 Body | 邮箱地址 |

**返回：**
```json
{ "success": true, "pinned": true }
```

### POST /api/mailboxes/reset-password
重置邮箱密码（仅 strictAdmin）

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `address` | string | 邮箱地址 |

**返回：**
```json
{ "success": true }
```

> 重置后将 `password_hash` 设为 `NULL`，登录时回退到以邮箱地址作为密码。

### POST /api/mailboxes/toggle-login
切换邮箱登录权限（仅 strictAdmin）

**请求参数：**
```json
{
  "address": "test@example.com",
  "can_login": true
}
```

**返回：**
```json
{ "success": true, "can_login": true }
```

### POST /api/mailboxes/change-password
修改邮箱密码（仅 strictAdmin）

**请求参数：**
```json
{
  "address": "test@example.com",
  "new_password": "newpassword123"
}
```

**返回：**
```json
{ "success": true }
```

> 新密码长度至少 6 位。

### POST /api/mailboxes/batch-toggle-login
批量切换邮箱登录权限（仅 strictAdmin）

**请求参数：**
```json
{
  "addresses": ["test1@example.com", "test2@example.com"],
  "can_login": true
}
```

**返回：**
```json
{
  "success": true,
  "success_count": 2,
  "fail_count": 0,
  "total": 2,
  "results": [
    { "address": "test1@example.com", "success": true, "updated": true }
  ]
}
```

> 若某个邮箱地址不存在，会自动创建该邮箱记录。单次最多处理 100 个邮箱。

---

## 邮箱设置

### POST /api/mailbox/forward
设置邮箱转发地址

**请求参数：**
```json
{
  "mailbox_id": 1,
  "forward_to": "backup@gmail.com"
}
```

**返回：**
```json
{ "success": true }
```

### POST /api/mailbox/favorite
切换邮箱收藏状态

**请求参数：**
```json
{
  "mailbox_id": 1,
  "is_favorite": true
}
```

**返回：**
```json
{ "success": true }
```

### POST /api/mailboxes/batch-favorite
批量设置收藏（按 ID，仅 strictAdmin）

**请求参数：**
```json
{
  "mailbox_ids": [1, 2, 3],
  "is_favorite": true
}
```

### POST /api/mailboxes/batch-forward
批量设置转发（按 ID，仅 strictAdmin）

**请求参数：**
```json
{
  "mailbox_ids": [1, 2, 3],
  "forward_to": "backup@gmail.com"
}
```

### POST /api/mailboxes/batch-favorite-by-address
批量设置收藏（按地址，仅 strictAdmin）

**请求参数：**
```json
{
  "addresses": ["test1@example.com", "test2@example.com"],
  "is_favorite": true
}
```

### POST /api/mailboxes/batch-forward-by-address
批量设置转发（按地址，仅 strictAdmin）

**请求参数：**
```json
{
  "addresses": ["test1@example.com", "test2@example.com"],
  "forward_to": "backup@gmail.com"
}
```

### PUT /api/mailbox/password
邮箱用户修改自己的密码

**请求参数：**
```json
{
  "currentPassword": "oldpassword",
  "newPassword": "newpassword123"
}
```

**返回：**
```json
{ "success": true, "message": "密码修改成功" }
```

> 新密码长度至少 6 位。若当前密码尚未设置（为 `NULL`），则以邮箱地址作为当前密码进行验证。

---

## 邮件操作

### GET /api/emails
获取邮件列表

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `mailbox` | string | 邮箱地址（必需） |
| `limit` | number | 返回数量（默认 20，最大 50） |

**返回：**
```json
[
  {
    "id": 1,
    "sender": "sender@example.com",
    "subject": "邮件主题",
    "received_at": "2024-01-01 12:00:00",
    "is_read": 0,
    "preview": "邮件内容预览...",
    "verification_code": "123456"
  }
]
```

> 邮箱用户（`role: mailbox`）只能查看最近 24 小时内的邮件。

### GET /api/emails/batch
批量获取邮件元数据

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `ids` | string | 逗号分隔的邮件 ID（最多 50 个） |

**返回：**
```json
[
  {
    "id": 1,
    "sender": "sender@example.com",
    "to_addrs": "recipient@example.com",
    "subject": "邮件主题",
    "verification_code": "123456",
    "preview": "预览...",
    "r2_bucket": "mail-eml",
    "r2_object_key": "2024/01/01/test@example.com/xxx.eml",
    "received_at": "2024-01-01 12:00:00",
    "is_read": 0
  }
]
```

### GET /api/email/:id
获取单封邮件详情

**返回：**
```json
{
  "id": 1,
  "sender": "sender@example.com",
  "to_addrs": "recipient@example.com",
  "subject": "邮件主题",
  "verification_code": "123456",
  "content": "纯文本内容",
  "html_content": "<p>HTML内容</p>",
  "received_at": "2024-01-01 12:00:00",
  "is_read": 1,
  "download": "/api/email/1/download"
}
```

> 访问时会自动将 `is_read` 标记为已读。正文优先从 R2 存储的原始 EML 文件解析。

### GET /api/email/:id/download
下载原始 EML 文件

**返回：** `message/rfc822` 格式的原始邮件文件

### DELETE /api/email/:id
删除单封邮件

**返回：**
```json
{
  "success": true,
  "deleted": true,
  "message": "邮件已删除"
}
```

> 同时删除 R2 存储中的原始 EML 文件。

### DELETE /api/emails
清空邮箱所有邮件

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `mailbox` | string | 邮箱地址（必需） |

**返回：**
```json
{
  "success": true,
  "deletedCount": 5
}
```

> 同时清空 R2 存储中的原始 EML 文件。

---

## 邮件发送

> 需配置 `RESEND_API_KEY` 或 `SENDFLARE_API_KEY` 或 `CYBERPERSONS_API_KEY` 环境变量，至少配置一个。

### GET /api/sent
获取发件记录列表

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `from` | string | 发件人邮箱（必需，也支持 `mailbox` 参数名） |
| `limit` | number | 返回数量（默认 20，最大 50） |

**返回：**
```json
[
  {
    "id": 1,
    "resend_id": "abc123",
    "recipients": "to@example.com",
    "subject": "邮件主题",
    "created_at": "2024-01-01 12:00:00",
    "status": "delivered",
    "provider": "resend"
  }
]
```

### GET /api/sent/:id
获取发件详情

**返回：**
```json
{
  "id": 1,
  "resend_id": "abc123",
  "from_addr": "from@example.com",
  "recipients": "to@example.com",
  "subject": "邮件主题",
  "html_content": "<p>内容</p>",
  "text_content": "内容",
  "status": "delivered",
  "scheduled_at": null,
  "created_at": "2024-01-01 12:00:00",
  "provider": "resend"
}
```

### DELETE /api/sent/:id
删除发件记录

**返回：**
```json
{ "success": true }
```

### POST /api/send
发送单封邮件

**请求参数：**
```json
{
  "from": "sender@example.com",
  "fromName": "发件人名称",
  "to": "recipient@example.com",
  "subject": "邮件主题",
  "html": "<p>HTML内容</p>",
  "text": "纯文本内容",
  "scheduledAt": "2024-01-02T12:00:00Z"
}
```

**返回：**
```json
{ "success": true, "id": "resend-id-xxx", "provider": "resend" }
```

> `provider` 值为 `resend`、`sendflare` 或 `cyberpersons`。发件人必须是当前用户绑定的邮箱（严格管理员除外）。

### POST /api/send/batch
批量发送邮件

**请求参数：**
```json
[
  {
    "from": "sender@example.com",
    "to": "recipient1@example.com",
    "subject": "主题1",
    "html": "<p>内容1</p>"
  },
  {
    "from": "sender@example.com",
    "to": "recipient2@example.com",
    "subject": "主题2",
    "html": "<p>内容2</p>"
  }
]
```

**返回：**
```json
{
  "success": true,
  "result": [
    { "id": "resend-id-1", "provider": "resend" },
    { "id": "resend-id-2", "provider": "resend" }
  ]
}
```

### GET /api/send/:id
查询发送结果（从外部发件平台 API）

> 按路径中的 ID 作为 `resend_id` 查询外部平台。SendFlare 和 Cyberpersons 渠道暂不支持此操作。

### PATCH /api/send/:id
更新发送状态或定时时间

**请求参数：**
```json
{
  "status": "canceled",
  "scheduledAt": "2024-01-03T12:00:00Z"
}
```

> SendFlare 和 Cyberpersons 渠道暂不支持此操作。

### POST /api/send/:id/cancel
取消定时发送

**返回：**
```json
{ "success": true }
```

> SendFlare 和 Cyberpersons 渠道暂不支持此操作。

---

## 用户管理

> 以下接口需要 `strictAdmin` 权限

### GET /api/users
获取用户列表

**参数：**
| 参数 | 类型 | 说明 |
|------|------|------|
| `page` | number | 页码，从 1 开始（与 `limit`/`offset` 互斥，提供 `page` 或 `size` 时启用 `page`/`size` 分页） |
| `size` | number | 每页数量（默认 50，范围 1-100） |
| `limit` | number | 分页大小（默认 50，范围 1-100；仅在未提供 `page`/`size` 时生效） |
| `offset` | number | 偏移量（默认 0） |
| `sort` | string | 排序方式：`asc` 或 `desc`（默认 desc） |

> 两种分页风格二选一：只要请求带有 `page` 或 `size`，即按 `page`/`size` 解析（`offset = (page - 1) * size`）；否则回退到 `limit`/`offset`。非数字参数会回退到默认值。

**返回：**
```json
{
  "list": [
    {
      "id": 1,
      "username": "testuser",
      "role": "user",
      "mailbox_limit": 10,
      "can_send": 0,
      "mailbox_count": 3,
      "created_at": "2024-01-01 00:00:00"
    }
  ],
  "total": 100,
  "total_mailboxes": 530,
  "admin_count": 5,
  "active_count": 12
}
```

**返回字段说明：**
| 字段 | 类型 | 说明 |
|------|------|------|
| `list` | array | 当前页用户列表，每项的 `mailbox_count` 为该用户已分配的邮箱数 |
| `total` | number | 用户总数（全局，非当前页） |
| `total_mailboxes` | number | 系统邮箱总数（全局，含未分配给任何用户的邮箱） |
| `admin_count` | number | 管理员总数（全局） |
| `active_count` | number | 可发件用户总数（全局） |

> 演示（guest）模式返回相同结构，其中统计字段基于内置的 mock 数据计算。

### POST /api/users
创建用户

**请求参数：**
```json
{
  "username": "newuser",
  "password": "password123",
  "role": "user",
  "mailboxLimit": 10
}
```

**返回：**
```json
{
  "id": 2,
  "username": "newuser",
  "role": "user",
  "mailbox_limit": 10,
  "can_send": 0,
  "created_at": "2024-01-01 00:00:00"
}
```

### PATCH /api/users/:id
更新用户信息

**请求参数：**
```json
{
  "username": "updatedname",
  "password": "newpassword",
  "mailboxLimit": 20,
  "can_send": 1,
  "role": "admin"
}
```

**返回：**
```json
{ "success": true }
```

### DELETE /api/users/:id
删除用户

**返回：**
```json
{ "success": true }
```

### GET /api/users/:id/mailboxes
获取指定用户的邮箱列表

**权限：** 严格管理员或用户本人可访问。

**返回：**
```json
[
  {
    "address": "test@example.com",
    "created_at": "2024-01-01 00:00:00",
    "is_pinned": 0
  }
]
```

### POST /api/users/assign
给用户分配邮箱

**请求参数：**
```json
{
  "username": "testuser",
  "address": "newbox@example.com"
}
```

**返回：**
```json
{ "success": true }
```

### POST /api/users/unassign
取消用户的邮箱分配

**请求参数：**
```json
{
  "username": "testuser",
  "address": "oldbox@example.com"
}
```

**返回：**
```json
{ "success": true }
```

---

## 免请求头取信（最新一封）

### GET /api/latest

取指定邮箱的**最新一封**邮件。令牌放 URL（`?key=`），不需要任何请求头，浏览器地址栏 / 手机快捷指令 / 脚本一行请求即可。

**参数：**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `mailbox` | string | 是 | 邮箱地址。别名：`address`、`email`、`to`（四者任选其一） |
| `key` / `token` / `api_key` / `apikey` / `access_key` | string | 是 | 令牌；`LATEST_API_KEY`（只读）或 `JWT_TOKEN`（超管）。也可用 `Authorization: Bearer` 或 `X-Admin-Token` 头 |
| `format` / `type` | string | 否 | 响应格式：`json`（默认）/ `txt`（纯文本整封）。`txt` 的等价别名：`text`、`plain`、`raw` |
| `field` / `output` | string | 否 | 只返回单个字段：`code` / `subject` / `preview` / `text` / `html`；`json` 表示仍返回 JSON |
| `body` | 0/1 | 否 | `1` 时从 R2 解析原始 EML，返回 `text` / `html` 正文 |
| `mark_read` | 0/1 | 否 | `1` 时把这封标记为已读；默认**不**标记（轮询不会吃掉未读状态） |
| `since_id` | number | 否 | 只返回 `id > since_id` 的邮件；没有更新的邮件时返回 `found: false`。与 `wait` 配合即为长轮询 |
| `wait` | number | 否 | 长轮询秒数，0–25（代码常量 `MAX_WAIT_SECONDS = 25`，超出会被截断）。没有新邮件时每 1.2 秒查一次直到超时。**注意：`wait>0` 时响应可能延迟最长 25 秒**，客户端超时需大于此值 |
| `empty` | number | 否 | `404` 表示没有邮件时返回 HTTP 404（默认 200 + `found:false`）。仅接受 `404` 这一个值，其它值一律按 200 处理 |

> `format=txt` 与 `field=xxx` 会强制读取 R2 正文；`field` 优先于 `format`（两者同时给时按 `field` 输出）。

**响应头（所有成功响应都带，`format=txt` 时同样适用）：**

| 响应头 | 说明 |
|--------|------|
| `X-Mailbox` | 查询的邮箱地址 |
| `X-Verification-Code` | 提取到的验证码（无则为空） |
| `X-Message-Id` | 邮件 ID |

> 直接 `curl -I "…&format=txt"` 取 `X-Verification-Code` 比解析 body 更省事。
> 含非 ASCII 字符的响应头会被自动剔除，避免 Workers 报头非法。

**TXT 输出格式（`format=txt`）：**

```
Mailbox: a@your.domain
From: noreply@example.com
To: a@your.domain
Subject: Your verification code
Received: 2024-01-02 10:00:00
Code: 654321

正文内容…
```

> `format=txt` 模式下**错误也返回 `text/plain`**（不混 JSON），状态码依旧如实反映 401 / 403 / 400。

**返回（JSON）：**

```json
{
  "success": true,
  "found": true,
  "mailbox": "a@your.domain",
  "total": 3,
  "id": 12,
  "subject": "Your verification code",
  "code": "654321",
  "from": "noreply@example.com",
  "received_at": "2024-01-02 10:00:00",
  "email": {
    "id": 12,
    "mailbox": "a@your.domain",
    "from": "noreply@example.com",
    "to": "a@your.domain",
    "subject": "Your verification code",
    "code": "654321",
    "preview": "预览文本…",
    "received_at": "2024-01-02 10:00:00",
    "is_read": 0,
    "download": "/api/email/12/download",
    "text": "",
    "html": ""
  },
  "server_time": "2024-01-02T02:00:01.000Z"
}
```

> `text` / `html` 仅在传 `body=1` 或 `field=text|html` 时填充（从 R2 原始 EML 解析）。
> `total` 为该邮箱邮件总数，便于判断是否被清空。

**示例：**

```bash
# 1）浏览器直接打开就能看
https://your.domain/api/latest?mailbox=a@your.domain&key=你的只读令牌

# 2）只要验证码，返回纯文本 654321
curl "https://your.domain/api/latest?mailbox=a@your.domain&key=你的只读令牌&field=code"

# 3）等新邮件（最多等 25 秒），拿到即返回
curl "https://your.domain/api/latest?mailbox=a@your.domain&key=你的只读令牌&since_id=12&wait=25"

# 4）连正文一起取
curl "https://your.domain/api/latest?mailbox=a@your.domain&key=你的只读令牌&body=1"
```

**权限：**
- 只读令牌 / 超管令牌：可查任意邮箱
- 邮箱账号登录（`role: mailbox`）：只能查自己的邮箱，查别人返回 403
- 访客（`role: guest`）：演示模式，返回 `found:false`
- 邮箱不存在：返回 `found:false`（HTTP 200，除非传 `empty=404`）

---

## 邮件清理与定时清理

> 三处共用同一套清理逻辑（`src/maintenance/cleanup.js`）：**定时任务**、**后台按钮**、**接口**。
> 清理时会同时删除 D1 记录和 R2 里的原始 EML 对象。

### GET /api/cleanup

查看清理状态（严格管理员 / 超管令牌）。

**返回：**

```json
{
  "success": true,
  "retention_days": 7,
  "auto_clear_all": false,
  "cron_schedule": "0 3 * * *",
  "total_messages": 128,
  "expired_messages": 12,
  "oldest_received_at": "2023-12-01 08:00:00",
  "last_run": {
    "reason": "cron:0 3 * * *",
    "mode": "retention",
    "retention_days": 7,
    "deleted": 12,
    "r2Deleted": 12,
    "truncated": false,
    "started_at": "2024-01-02T03:00:00.000Z",
    "finished_at": "2024-01-02T03:00:02.000Z",
    "duration_ms": 2013
  },
  "server_time": "2024-01-02T09:00:00.000Z"
}
```

### POST /api/cleanup

立即按保留天数清理过期邮件。

**参数：**

| 参数 | 位置 | 说明 |
|------|------|------|
| `days` | Query | 覆盖 `MAIL_RETENTION_DAYS`；`0` 表示不清（除非带 `all=1`） |
| `all` | Query | `1` 表示忽略时间、清空全部邮件 |

**返回：**

```json
{
  "reason": "manual",
  "mode": "retention",
  "retention_days": 7,
  "deleted": 12,
  "r2Deleted": 12,
  "truncated": false
}
```

> `deleted` 为 D1 行数，`r2Deleted` 为 R2 对象数，`truncated` 为「本次达到单次上限，还有剩余」。
> 单次默认最多处理 2000 封，全站清空接口最多 5000 封（可用 `limit` 调整，上限 20000）。

### POST/DELETE /api/clear

清空邮件，覆盖「单个邮箱」和「全站」两种场景。

| 参数 | 位置 | 说明 |
|------|------|------|
| `mailbox` / `address` | Query | 只清这个邮箱（权限同收信：本人或管理员） |
| `all=1` / `scope=1` | Query | 清空**全站所有邮箱**（仅严格管理员）。`scope` 是 `all` 的别名 |
| `confirm=1` | Query | 全站清空且用 `GET` 调用时必须带，防止链接被误抓 |
| `days` | Query | 只清早于 N 天的邮件，配合 `mailbox` 或 `all=1` 使用 |
| `limit` | Query | 单次最多处理条数（1000–20000，默认 5000） |

**单个邮箱：**

```bash
curl -X POST "https://your.domain/api/clear?mailbox=a@your.domain&key=你的令牌"
# {"success":true,"scope":"a@your.domain","deleted":5,"r2Deleted":5,"truncated":false,"message":"已清空 a@your.domain 的 5 封邮件"}
```

**全站：**

```bash
curl -X POST "https://your.domain/api/clear?all=1&confirm=1&key=你的超管令牌"
# {"success":true,"scope":"all","deleted":128,"r2Deleted":128,"truncated":false,"message":"已清空 128 封邮件"}
```

> 老的 `DELETE /api/emails?mailbox=xxx` 依旧可用，现在也支持 URL 令牌。

### 定时清理（Cron）

`wrangler.toml` 新增触发器，Worker 的 `scheduled()` 每天跑一次：

```toml
[triggers]
crons = ["0 3 * * *"]   # 每天 03:00 UTC（北京时间 11:00）
```

**控制行为的两个环境变量：**

| 变量 | 默认 | 说明 |
|------|------|------|
| `MAIL_RETENTION_DAYS` | `7` | 保留天数；`<=0` 表示不自动清理 |
| `AUTO_CLEAR_ALL` | `0` | `1` 表示每轮**清空全部**（临时邮箱场景常用，注意会连新邮件一起清） |

**行为说明：**

1. 定时任务按 `MAIL_RETENTION_DAYS` 删除 `received_at` 早于截止时间的邮件，同时删除对应 R2 对象。
2. `AUTO_CLEAR_ALL=1` 时忽略时间，每轮清空所有邮件。
3. 每次运行结果写入 `app_settings` 表（键 `cleanup:last_run`），可通过 `GET /api/cleanup` 查看。
4. 本地不再需要额外部署：逻辑就是 Worker 的 `scheduled` 导出，`wrangler deploy` 后自动生效。

### 后台界面

管理页（`/html/admin.html`）新增「邮件清理」卡片：

- 显示保留天数、邮件总数、过期数量、上次清理时间
- **立即清理过期** → `POST /api/cleanup`
- **清空全部邮件** → `POST /api/clear?all=1&confirm=1`（带二次确认）

---

## 错误响应

所有 API 在发生错误时返回以下格式：

```json
{
  "error": "错误信息描述"
}
```

**常见 HTTP 状态码：**
| 状态码 | 说明 |
|--------|------|
| 400 | 请求参数错误 |
| 401 | 未认证 |
| 403 | 权限不足（演示模式限制或角色限制） |
| 404 | 资源不存在 |
| 429 | 请求过于频繁 |
| 500 | 服务器内部错误 |
