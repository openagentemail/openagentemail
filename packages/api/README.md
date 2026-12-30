# @openagentemail/api

REST API service for openagent.email: identities, inbox read, OTP/verification-link
extraction, wait-for-message, and send — backed by one catch-all mailbox on
docker-mailserver (IMAP read via imapflow, SMTP send via nodemailer).

## Run

```sh
bun install
bun run dev        # watch mode
bun run start
bun test           # unit tests (OTP extraction)
bun run build      # bundle to dist/ (bun build --target bun)
bun run typecheck
```

## Env

| Var | Default | Notes |
| --- | --- | --- |
| `PORT` | `3100` | HTTP listen port |
| `DOMAIN` | — | identity domain (`localpart@DOMAIN`) |
| `API_KEYS` | — | comma-separated **admin** Bearer keys (full access; agents should use per-identity tokens instead) |
| `MCP_PUBLIC_URL` | — | optional public origin for PRM / AS issuer / MCP loopback aud（`http(s)://…`，去尾斜杠）；反代后与浏览器所见 origin 不一致时必填 |
| `MCP_RATE_READ_PER_MIN` | `60` | `/mcp` tools/call 读桶（read 级）每分钟上限；`0` 关闭；OAuth 按 grantId、`oa_` 按 address；admin 豁免 |
| `MCP_RATE_WRITE_PER_MIN` | `20` | `/mcp` tools/call 写桶（minimal+）每分钟上限；写更严；超限 `429` + `Retry-After` |
| `MCP_MAX_WAIT_SECONDS` | `60` | 阻塞等待上限（1..600）；`timeoutSec` / task wait 静默钳到此值；见响应头 `X-OAE-Wait-Timeout-Sec` |
| `TRUST_PROXY_HEADERS` | `false` | `true` 时 `clientIp` 取 `X-Forwarded-For` 首跳；直连公网开=可伪造，见 docs/security.md |
| `OAE_PUBLIC_EDGE` | `false` | `true` 时关闭 CIMD 私网 SSRF 例外（公网 AS 应开） |
| `OAUTH_RATE_PER_MIN` | `30` | `/authorize`+`/oauth/token`+`/oauth/revoke` 预鉴权 IP 限量/分钟；`0` 关 |
| `MCP_PREAUTH_RATE_PER_MIN` | `120` | `/mcp` 无/坏 token 401 路径 IP 限量/分钟；`0` 关（引导握手探 401 余量） |
| `IMAP_HOST/PORT/USER/PASS` | `127.0.0.1:993` | catch-all mailbox login |
| `IMAP_TLS` | `true` | `false` for plaintext/STARTTLS (143) |
| `SMTP_HOST/PORT/USER/PASS` | `127.0.0.1:587` | catch-all account; From is rewritten to the identity |
| `ALLOWED_SEND_DOMAINS` | `DOMAIN` | comma list of allowed `from` domains |
| `DATA_DIR` | `./data` | 全部 store 单写者，不支持多容器共享（identities / oauth / audit / ui-sessions / sent-registry / notification-log / notification-devices / send-log；0600）。 |
| `SEND_RATE_LIMIT` | `20` | 每个发件身份每小时 `/v1/send` 封数，`0` 关闭。启动时从 `send-log.jsonl` 回放最近一小时的 `queued` 行，加上 SMTP 服务器已应答的失败行；有 `rateLimitAt` 用准入时刻，否则用 `sentAt`。`0` 不写 `rateLimitAt`。日志没写上的那一封不计。 |
| `AUTO_REPLY_COOLDOWN_SEC` | `300` | `autoReply:true` 的发件身份 × 收件人冷却秒数，`0` 关闭。非整数、负数、NaN 或大于 86400 回落 300。普通邮件不读不写。表满（10000 对）时新的自动回复被拒绝，不逐出未过期项。启动回放窗口内的 `queued` 行，加上 SMTP 服务器已应答且 `autoReply:true` 的失败行。 |

## Endpoints

`GET /v1/messages/:id?address=...&uidValidity=...` accepts an optional positive
decimal generation string. Leading zeros are allowed and compared numerically
without loss of integer precision. A different generation returns
`404 {error:"stale_message_generation"}` without a message body. Omitting
`uidValidity` keeps the legacy read behavior; mailbox access checks still apply.

All `/v1/*` require `Authorization: Bearer <key>`.

- `POST /mcp` — 无状态 MCP（SDK v2 / 2026-07-28）；**需** `Authorization: Bearer`（admin / `oa_` / OAuth access）；无/坏 token → 401 + `WWW-Authenticate`；OAuth aud 不符 → 403；critical 工具对 OAuth 票 403；超限 429 + `Retry-After`（见 `MCP_RATE_*`）；JSON-RPC **batch 数组** → `400 {error:"batch_not_supported"}`（计写桶并审计 `mcp.batch_rejected`）
- `GET /.well-known/oauth-protected-resource`（及 `/mcp` path-aware 变体）— RFC 9728 PRM；**公开**；`authorization_servers` = AS issuer。可选 env `MCP_PUBLIC_URL` 覆盖对外 origin
- `GET /.well-known/oauth-authorization-server` — RFC 8414（PKCE S256、CIMD、iss 响应）；**公开**
- `GET /authorize` → `/ui/oauth/authorize` — OAuth 同意页（Dashboard 会话）；`POST /oauth/token` / `POST /oauth/revoke`；旧管理页 `/ui/oauth/grants` 需会话后 302 → `/ui/configure/clients`
- Dashboard（ADR #26 PR1–PR6）：`/ui` 与 `/ui/*` shell 子路径（Inbox 默认落地），静态资源仍为 `/ui/styles.css` + `/ui/app.js` 单资源、零 bundler。Inbox 桌面三栏（identity/folder、list、detail）；`GET /ui/api/messages?address=&folder=inbox|sent|all&cursor=&limit=` 返回 `{messages,nextCursor}`，未知 folder 为 400；`GET /ui/api/messages/:id/source?address=` 受控 Source（同 ACL、256KiB 截断、`no-store`）。HTML 仍只进 `/ui/frame` sandbox。Bearer `/v1/messages` 仍为 Inbox（TO 匹配）、无 folder。Overview 全局导航仅 admin session 可见；shell 深链注册在 `/ui/api`、`/ui/oauth`、`/ui/frame` 之后。`/ui/connect` 为当前 identity session 生成 Kimi Code、Codex、Claude Code、Cursor、ZCode 配置及 ChatGPT/Grok 手工路径；`GET /ui/api/connect` 以 `MCP_PUBLIC_URL`（否则 request origin）给出 endpoint，且只在直接 identity 登录的进程内会话仍持有明文时返回 token。Admin、link-exchange、容器重启后恢复的 hash-only session 一律返回 unavailable，不反解、持久化或自动轮换 token。Tasks 工单板：`GET /ui/api/tasks?status=active|submitted|working|input-required|completed|failed|all&period=24h|7d|14d|30d&limit=20|50|100&cursor=` 返回 `{tasks,nextCursor,totalApprox,queryNow}`（默认 active=submitted+working；terminal 仅 `updatedAt>=now-30d` 可见，不删 IMAP）。`POST /ui/api/tasks/:id/reply`（仅 input-required → working）；admin-only `POST /:id/remind`（新 reminder event，不改 state）与 `POST /:id/close` `{reason}`（terminal failed + `closed_by_admin`；已 terminal 409）。Bearer `/v1/tasks?state=` 保持 MCP 兼容。Push & Devices：admin-only `GET|POST|DELETE /ui/api/notify/devices`（identity 与非 admin 一律 403）；POST 一次性 password + QR modules，`Cache-Control: no-store`。

Task REST creation accepts optional `parentTaskId` for ordinary and approval roots; the authenticated caller remains the sender. The pointer is immutable after creation: it is authenticated inside the signed creation root and survives IMAP reconstruction. `GET /v1/tasks/:id/children?limit=20|50|100&cursor=` lists only direct readable children after ACL filtering, with a parent/viewer/limit-bound opaque cursor (max 1024 characters) and no hidden or global totals or descendants. Parent and child state remain independent. This backend/API change adds no automatic completion or failure propagation, scheduling, agent selection, result sharing, or descendant automation; dashboard ancestry and rollup are deliberately not included (the UI remains frozen). Root-retention / replay-suppression and the fail-closed recovery path for missing or poisoned creation roots are documented in `docs/security.md`.
- OAuth 存储：`DATA_DIR/oauth.json`（只存哈希；与 identities.json 同模式）
- `GET /v1/audit/events?limit=&event=` → `{events:[…]}`（**admin only**；scrubbed JSONL `DATA_DIR/audit.jsonl`；见 docs/security.md）
- `POST /v1/identities` `{name?, localpart?, canNotifyUser?, scopes?: string[]}` → `201 {address, name?, pushContentTier, token, scopes?}` (admin only; 409 if taken). Optional `scopes` restricts the token (e.g. `['read:messages']`); absent means legacy full power. Unknown or misspelled fields are rejected rather than silently minting a full token.
- `GET /v1/identities` → `{identities:[{address,name?,createdAt,pushContentTier,scopes?...}]}` (admin only; includes `scopes` when present, including `[]`)
- `PATCH /v1/identities/:address` `{canNotifyUser:boolean}` → updated public identity (admin only; strict body; scoped identities reject `true`)
- `POST /v1/identities/:address/token` optional strict JSON object `{scopes?: string[] | null, cascadeChildren?: boolean}` → `{address, token, scopes?, narrowedChildren?}` (admin only). A truly empty body preserves existing scopes; `{}` is still rejected with 400. A body without `scopes` is accepted only when it carries `cascadeChildren`. Use `[]` for no permissions or `null` for full access. Child rotations reject `null` and the `cascadeChildren` field with 400.
  - If any child would exceed the resulting parent scopes, `409 children_exceed_new_scopes` lists affected addresses in `children` and leaves everything unchanged. Narrow those children first or retry with `"cascadeChildren": true` to restrict them immediately without changing their tokens. The response then includes the `narrowedChildren` count. UI rotation preserves scopes and only encounters this conflict if children already exceed them. A child holding an unsupported (e.g. newer-version) scope counts as exceeding, and cascading sets it to `[]` so it stays denied; a parent whose preserved scopes include an unsupported scope is treated as granting nothing.
- `GET /v1/identities/:address/push-tier` → `{address, pushContentTier, warning?}` (admin any; identity own only)
- `PUT /v1/identities/:address/push-tier` `{pushContentTier:1|2|3, confirm_risk?}` → admin only; tier 3 requires `confirm_risk: true`
- **Identity Token Scopes**:
  - Subtractive permission model: `scopes === undefined` retains legacy full-power identity access. Supplying `scopes` restricts privileges to only the explicitly granted capabilities (default deny for all other routes).
  - Supported scopes:
    - `read:messages`: Grants read-only access to messages for the token's own identity:
      - REST: `GET /v1/messages`, `GET /v1/messages/:id`, `POST /v1/messages/wait` (long-poll read).
      - MCP: `mail_list_messages`, `mail_read_message`, `mail_wait_for`.
      - Denied: All mutations (`POST /v1/send`, `POST /v1/messages/:id/seen`, tasks, identities, notifications) and unrelated reads (`GET /v1/identities`, `GET /v1/send/history`, etc.) return 403 `forbidden: insufficient_scope`.
    - `messages:send`: Grants `POST /v1/send` plus `GET /v1/send/history` and `GET /v1/send/history/:id`. History is limited to the token's own sender address. Requests for another address's history return 403.
    - `[]` (empty scopes): No `/v1` operation permissions; MCP protocol discovery may authenticate, but every MCP tool execution fails at its `/v1` operation.
  - Scoped identity tokens are rejected from UI session creation and cannot access the web dashboard.
  - Per-mailbox cross-identity delegation is not included in this batch and is tracked by #125.
- `GET /v1/messages?address=&limit=50` → `{messages:[{id,from,to,subject,date,seen,snippet}]}`. Only the **newest 500 messages in the shared catch-all** are scanned for a match, so on a very busy instance an identity's older mail can fall outside that window and stop being listed even though retention has not deleted it yet
- `GET /v1/messages/:id?address=` → `{id,from,to,subject,date,text,html?,otp:{codes,links},messageId?,references?}`。`id` 是 IMAP UID。`messageId` / `references` 仅在通过与 `inReplyTo` 相同的校验时出现；列表和 webhook 没有这两项
- `POST /v1/messages/:id/seen` `{address, seen}` → `{id, seen}` (404 unless the message is TO `address` **or** a server-trusted Sent item (From match **and** Message-ID in the outbound registry) — #26 PR 2 / 返工第2轮；reading never sets `\Seen` by itself — agents mark messages processed through here)
- `POST /v1/messages/wait` `{address, fromContains?, subjectContains?, timeoutSec?≤600}` → message or `408 {error:"timeout", timeoutSec}` (IMAP IDLE + 3 s polling hybrid). Schema max 仍 600；服务端按 `MCP_MAX_WAIT_SECONDS` 静默钳制（头 `X-OAE-Wait-Timeout-Sec`，与 408 体 `timeoutSec` 同为实际等待的整数秒 `N>=1`）。**REST 每段钳制**只约束这一次 wait；**MCP `mail_wait_for` 另有调用方总截止**，仅当 408 身份完整且单调 elapsed ≥ `N*1000-250ms` 才再武装下一段。缺头/坏体/过早 408 在 MCP 客户端 fail-fast（`upstream_408_malformed` / `upstream_timeout_early`），不是最终总超时文案。调用方断开 → `499 {error:"client_disconnected"}`（同样带 `X-OAE-Wait-Timeout-Sec`），与委托撤销 403 / 超时 408 可区分；槽位仍由路由 `finally` 释放一次。并发：3/地址、8 全局 → `429 {error:"too_many_waits"}`。
- `POST /v1/send` `{from,to,subject,text,html?,autoReply?,inReplyTo?,references?}` → `{queued:true, messageId, id?}`（`id` 为发送审计条目；失败 502 也可带 `id`）。可选请求头 `Idempotency-Key`（trim 后 1–128 个可打印 ASCII，码位 0x20–0x7E；控制字符、DEL 和非 ASCII 为 400；缺省和空白头与旧调用相同，键不进 body）。键按发件身份（`from` 小写）分开。校验和身份检查之后、冷却与每小时额度之前：相同指纹在 24 小时（`SEND_IDEMPOTENCY_TTL_SEC = 86400`）内回放原状态码和 JSON，响应头 `Idempotent-Replayed: true`，不再发信、不占额度、不碰冷却、不新写日志；指纹不同 **422** `idempotency_key_reused`；同一指纹仍在发送 **409** `idempotency_in_flight`。缓存 200、对端已应答的 502，以及 DATA/BDAT 及更晚才断线的 502（后者额度与冷却仍退还，日志 `failureKind` 仍是 `local`）。4xx/429 与更早的连接类失败放开键。表满 10000 时先丢过期再暂时逐出最老的已完成项，请求被拒绝或放开键时放回；全是进行中则 **429** `idempotency_table_full`。启动回放失败时带键请求 **503** `idempotency_unavailable`（冷却、额度与 SMTP 之前），不带键照常，回放成功后恢复。日志只存 `idempotencyKeyHash`（键的 sha256）和 `requestHash`（校验后 body 的指纹，含 `inReplyTo` / `references`），不存原始键。超过 10000 行或 8MB 时优先丢掉其它旧行，窗口内成对哈希行最多留 10000 条（最新优先）。启动时与额度、冷却一起回放窗口内的 `queued`、`smtp_response`，以及带哈希的 `local` 行，忽略未来的 `sentAt` 和早于当前身份 `createdAt` 的行。身份库读失败时不重建幂等行。SMTP 已接受后身份库读取抛错则把实际响应记成终态，不放开占位。删除身份会清掉该地址的内存项。MCP `mail_send` 用可选 `idempotencyKey`（trim 后 1–128 个可打印 ASCII；空白在 MCP 校验失败）传同一请求头，并可同时带 `inReplyTo` / `references`。`autoReply` 只能是布尔；仅 `true` 让服务端写 `Auto-Submitted: auto-replied`，`false` 与省略不写，也不读不写冷却表。可选 `inReplyTo`（尖括号 Message-ID）写 `In-Reply-To` 与 `References`；`references` 为 1–50 个同类 id，必须与 `inReplyTo` 同在，空格拼接后不超过 8000。省略这两个字段则不写这两条头。主题不会自动加 `Re:`。`GET /v1/messages/:id` 的 `id` 仍是 IMAP UID。回收到的信时，把详情里的 `messageId` 当作 `inReplyTo`，把详情里的 `references`（如果有）当作 `references`。回自己发出的信时，用本接口响应（或发送历史同一行）里的 `messageId`。线程字段不参与自动回复冷却，也不改变每小时额度。同一键换了 `inReplyTo` 或 `references` 是 422；相同线程参数才回放。非法线程字段在占位之前 400，不占键。`autoReply:true` 在幂等键处理之后、每小时额度之前按发件身份 × 收件人冷却（`AUTO_REPLY_COOLDOWN_SEC`，默认 300，`0` 关）。检查与占位同步完成。任一收件人仍在冷却或仍有进行中的占位，则整封 `429 {error:"auto_reply_cooldown", retryAfterSec}`，不打 SMTP、不占每小时额度、不写发送日志。每小时额度拒绝或连接类失败会释放这次占位。冷却截止时间从 SMTP 接受或对端错误应答起算。表满（10000 对）时新的自动回复同样 429，不逐出未过期项。回放忽略未来的 `sentAt`。每小时额度（`SEND_RATE_LIMIT`）仍计算自动回复；超限 `429 {error:"rate_limited", limit, retryAfterSec}`。两条 429 都不带 `Retry-After` 头。启动时从 `send-log.jsonl` 回放这两张表：`queued` 行，加上 SMTP 服务器已应答的失败行（冷却还要 `autoReply:true`）；日志没写上的那一封不计。`AUTO_REPLY_COOLDOWN_SEC` 大于 86400 回落 300。`headers` 及其他未知键 400 `invalid_request`。本期只审计 API/MCP 发送，SMTP 直发不在此列。`from`/`to` 单项 ≤254。MCP 来源靠内部 HMAC 签头，不信任 `X-OAE-Send-Source`。
- `GET /v1/send/history?address=&limit=20|50|100&cursor=` → `{items,nextCursor,queryNow}`（admin 全量或按 from 筛；identity 只能看自己，看他人 403）。SMTP 失败行可带 `failureKind`：`smtp_response`（对端已应答）或 `local`（连接类失败）。`rate_limited` 和旧行没有该字段。已缓存的幂等发送还可带 `idempotencyKeyHash` 与 `requestHash`（sha256，不含原始键）。DATA 阶段不确定失败的 `local` 行也会带这两个哈希；额度与冷却回放仍不认 `local`。
- `POST /v1/notify/devices` `{publicUrl, displayName?}` → `201` 一次性 ntfy 凭据（password / `qrPayload` / `qr` 只此一次；`Cache-Control: no-store`）。旧 client 只传 `publicUrl` 仍可用，缺省 displayName=`Phone`。**admin only**
- `GET /v1/notify/devices` → `{devices:[{id,displayName,topicLabels,pairedAt,revokeStatus,…}]}`（默认隐藏 `revoked`；不含 password/token）。**admin only**
- `DELETE /v1/notify/devices/:id` → `204`（`pending_revoke` 中间态；ntfy 缺失 user = HTTP 400/code 40031 或 404+缺失正文，视为成功；已 revoked 幂等 204）。ntfy 临时关闭且行含 `ntfyUsername` 时 `503`，不标 revoked。**admin only**
- `GET /healthz` → `{ok:true}` by default. When `SOURCE_COMMIT` is set (40-char
  lowercase hex), the same endpoint returns
  `{ok:true, status:"ok", commit:<SOURCE_COMMIT>, version:<packages/api version>}` —
  **`ok:true` is always present** so setup CLI / demo health checks keep working.
  `commit` and `version` are visible to unauthenticated callers (operator
  choice when enabling the env). Host/CI platforms that auto-inject a
  `SOURCE_COMMIT` of a different shape will fail boot (zod fail-fast); echo the
  value before `compose up` / rebuild. Compose passes `${SOURCE_COMMIT:-}` as a
  build arg into the API image.

## Operating notes

- **Inbox scan window.** Every identity reads the same catch-all mailbox, and
  list/wait scan its newest 500 messages (`SCAN_BACK` in `src/lib/imap.ts`) to
  find the ones addressed to the caller. Mail that is still within
  `RETENTION_DAYS` but sits behind 500 newer messages is invisible to the API.
  Keep `RETENTION_DAYS` tight enough that the mailbox stays well under that,
  or raise `SCAN_BACK` (it costs one envelope fetch per message per call).
- **Identity store integrity.** `DATA_DIR/identities.json` is the only copy of
  every identity and its token hash, and it is written 0600 in a 0700 dir. If
  it is ever damaged (manual edit, filesystem trouble) the API **fails closed**
  rather than treating it as empty — an empty store would be saved over the
  damaged one on the next create/rotate and lose every identity. While it is
  damaged, anything that reads the store answers `500`: that is every request
  authenticated with an identity token, plus all `/v1/identities` calls.
  **`GET /healthz` does not read the store and always includes `{ok:true}` (plus
  optional commit/version when `SOURCE_COMMIT` is set), so the container
  healthcheck stays green** — watch the API log for `identity_store_corrupt`
  and restore the file from backup.
- **Notification log.** `DATA_DIR/notification-log.jsonl` records successful
  ntfy publishes for 30 days (0600, single-writer queue, UTC daily compact).
  Do not backfill ntfy 12h cache into it. Trailing half-lines are isolated to
  `notification-log.jsonl.partial`; a corrupt line in the middle fail-closes
  queries (`500 notification_log_corrupt`). See `docs/security.md`.
- **Paired devices.** `DATA_DIR/notification-devices.json` is the instance device
  registry (0600, directory 0700, single-writer queue, same-dir `.tmp` + fsync
  file + rename + fsync directory). It stores id / displayName / ntfyUsername / topic labels / pairedAt /
  lastSeenAt / revokeStatus / revokedAt — **never password or token keys**
  (the persist guard walks object keys, so a displayName like
  `My "password": vault` is allowed). Revoke is
  `active → pending_revoke` (persist first; failure must not call ntfy) → delete
  ntfy user (live ntfy missing user is HTTP 400 / code 40031 / "user does not
  exist"; HTTP 404 counts as success **only** with code 40031 or that text —
  a bare `not_found` substring such as `{"error":"route_not_found"}` is
  transient; **all 5xx are transient regardless of body text**) → `revoked`.
  Revoke reconciles other pending rows but skips the target so one call
  issues a single DELETE. If ntfy is temporarily disabled or the admin
  password is missing **and** the registry row has an `ntfyUsername`, revoke
  is refused (503) so a still-valid phone credential is not marked revoked.
  Already-revoked rows stay idempotent 204 with no outbound call. Local
  converge is only for rows with no remote username (ntfy never provisioned). Pairing QR is ISO/IEC 18004
  byte-mode ECC-M: data codewords are column-interleaved across RS blocks
  (short blocks skip the extra data column), then ECC columns follow. Alignment
  patterns are drawn after timing and overwrite it except the three finder
  corners. Format information is stored at ISO (x,y) into `modules[y][x]`.
  Pairing QR canvas includes a 4-module quiet zone. Startup
  inspect fail-closes a corrupt registry without blocking the rest of the API
  (startup `initializeNotifications` reconcile swallows the same corrupt error).
  Overwrite persist keeps the previous registry as `.bak` and restores it if
  directory fsync fails, so a 502 matches the on-disk devices. If dest is
  missing and `.bak` cannot be renamed back, the registry fail-closes instead
  of treating the store as empty. After a rollback (unlink dest or restore
  `.bak`), the directory is fsynced again; a second fsync failure fail-closes
  the registry (`.failclosed` marker, all evidence files kept). If directory fsync, `.bak` rename, and the
  in-memory snapshot write all fail, the new dest is isolated as `.unrestored`
  and the API fail-closes; `.bak` is kept and must not be discarded.

## Console i18n（#137 B1 / R2 / R3）

Dashboard UI uses an en source dictionary (`src/ui/client/i18n-en.ts`) plus `t(key)` / `tFormat(key, vars)`.
Locale resolution is `resolveUiLocale` (cookie `oa_lang` → `Accept-Language` with `q=0` filtered → `en`).
Shell HTML is a **key-slot template** (`{{key}}` → `fillI18nSlots`); en fill is byte-identical to pre-i18n main.
B1 ships locale assets at `/ui/i18n/{locale}.js` (es/ja/ko/zh-CN empty skeletons); the shell switches `lang` and injects that script **only** when given a non-empty locale dict (`hasRealDict`).
English remains the default with **byte-identical** shell HTML vs pre-i18n main.
