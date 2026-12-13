# 小七单用户主动提醒（最小闭环）

状态：本地提醒存储、调度、确认、取消、重启恢复与离线投递状态机已实现并通过离线测试。
实体 ST7789 的主动 MOSS 播报仅在模拟 MOSS 中验证；真实 MOSS/设备实机尚未执行（见“实机状态”）。

## 调用链

### 1. 语音创建与确认

```text
用户说话
  -> MOSS-Live 语音会话
  -> personal_reminder 工具调用（intent=create, text, due_at, confirmed）
  -> Bridge.start_reminder_call / reminder_call          gateway/bridge.py
  -> ReminderService.handle                              gateway/reminders.py
  -> ReminderStore (SQLite)                              gateway/reminders.py
  -> function_call_output 回传 MOSS
```

- 第一次 `create` 不带 `confirmed`：创建 `pending_confirmation` 记录并返回 `id`、规范化后的
  `display`（例如“2026年12月11日 09:00（UTC+08:00）”）和 `timezone`，不进入调度。
- MOSS 把该时间复述给用户；用户确认后调用 `confirm`（带 `id`）或再次调用 `create` 且
  `confirmed=true`，才转为 `confirmed` 并进入调度。`confirmed=true` 必须匹配一条已存在的
  同事项、同时间的待确认记录，否则返回错误——首次调用无法直接进入调度。
- `due_at` 必须是带时区偏移的 ISO 8601；网关不猜测自然语言时间。
- 提醒是独立业务数据，不写入 `board.json`，也不自动进入长期记忆。

### 2. 到期调度与播报

```text
ReminderScheduler.tick (每秒)                            gateway/reminders.py
  -> ReminderStore.claim_due (confirmed/retry -> sending)
  -> PersonalMemoryLookup.lookup (可选，仅补充相关记忆)
  -> BridgeNotifier.send
  -> Bridge.speak_commentary
  -> MOSS session.commentary.append (event_id, content) gateway/bridge.py
  -> ReminderStore.mark_sent  (已发给 MOSS)
  -> MOSS response.audio.*
  -> Bridge 发送 QPCM 帧到 ST7789 设备
  -> 设备 playback.frame/stopped 回执
  -> Bridge 完成回执 -> ReminderScheduler._on_reminder_event('delivered')
  -> ReminderStore.mark_delivered (设备实际播放)
```

状态区分：

| 状态 | 含义 |
|---|---|
| `pending_confirmation` | 已解析但用户尚未确认，不调度 |
| `confirmed` | 用户已确认，等待到期 |
| `sending` / `retry` | 调度中 / 等待重试（设备离线、用户说话、设备播报中或发送失败） |
| `sent` | 已写入 MOSS commentary，等待/已开始设备播放；不等于已播放 |
| `delivered` | 已收到设备播放回执 |
| `cancelled` / `failed` | 用户取消 / 达到发送重试上限 |

- 用户正在说话（`Bridge.user_speaking`）或设备正在播报（`Bridge.inflight`）时，
  `speak_commentary` 返回 `busy`，提醒保留为 `retry`，不打断当前语音。
- 设备未连接或 MOSS 会话不在时返回 `offline`，提醒保留，等待设备/语音恢复。
- 离线/忙等待不计入失败次数；只有真实发送错误才消耗重试上限（3 次）。
- 同一 `event_id`（`qi.reminder.<id>`）只对应一条提醒；`sent` 在宽限期内不会重发，
  超时后才转为 `retry`，避免到期重复通知。
- `mark_sent` 只允许 `sending -> sent` 的单向转换：若设备回执先到（`delivered`），
  后返回的发送结果不会把状态倒退为 `sent`，也不会再次触发重试。

### 3. 查询与取消

- `intent=list`：返回活动提醒（待确认、已确认、等待中、已发送）。
- `intent=cancel`：只能取消待确认/已确认/等待中的提醒；已开始播报的提醒返回失败，
  不假装撤销已经发送的音频。

## 数据格式

独立 SQLite 文件，默认：

```text
%LOCALAPPDATA%\XiaoQi\reminders\reminders.db
```

可用 `--reminder-store` 或 `start-gateway.ps1 -ReminderStore` 覆盖。与
`%LOCALAPPDATA%\XiaoQi\memory\board.json` 完全分离，不读取、不覆盖、不迁移。

表 `reminders`：

| 字段 | 说明 |
|---|---|
| `id` | 12 位本地 ID |
| `text` | 提醒事项原文（≤500 字符） |
| `due_at` / `due_epoch` | 带时区 ISO 时间 / 用于比较的 epoch |
| `timezone` | 展示用偏移（例如 `UTC+08:00`） |
| `status` | 上述状态之一 |
| `created_at` / `confirmed_at` | 创建 / 确认时间 |
| `attempt_count` / `next_attempt_at` | 发送失败重试计数与下次尝试 |
| `last_error` | 最近一次等待/失败原因 |
| `memory_context` | 到期时查询到的相关记忆（JSON 数组，可为空） |
| `event_id` | MOSS commentary 幂等键 `qi.reminder.<id>` |
| `sent_at` / `delivered_at` | 发给 MOSS / 收到设备播放回执的时间 |

时间统一为带偏移的 ISO 8601；不做隐式时区猜测。

## 记忆查询边界

- 到期时通过 `PersonalMemoryLookup` 调用当前启用的记忆适配器 `execute(("recall", topic))`；
  只把最多 3 条匹配文本附在提醒后面（“相关记忆：……”）。
- 查询结果为空或查询失败：仍然播报原始提醒。
- 查询结果不决定是否创建提醒、不生成时间、不改变提醒事项。
- 不修改 ROAM 记忆核心，不调用个人知识库或统一检索接口；若启用 `-Memory governed`，记忆适配器经由新版治理层只返回已确认记忆。

## 变更文件

- `gateway/reminders.py`：独立提醒存储、服务、调度器、通知器协议、记忆适配。
- `gateway/bridge.py`：`personal_reminder` 工具、主动 commentary、播放回执关联。
- `gateway/server.py`：`--reminders` / `--reminder-store`、调度任务、桥接注入。
- `gateway/mock_moss.py`：模拟 MOSS 接受 `session.commentary.append` 并生成音频。
- `gateway/reminder_cli.py`：本地创建/确认/取消/列表验证入口。
- `gateway/tests/test_reminders.py`：调度状态机与工具接口。
- `gateway/tests/test_reminder_delivery.py`：Bridge + 模拟 MOSS 投递。
- `gateway/tests/test_reminder_server.py`：服务端 + 设备 WebSocket 模拟。
- `start-gateway.ps1`：`-Reminders` / `-ReminderStore` 参数。
- `REMINDERS.md`：本说明。

## 测试结果（2026-12-12）

环境：Windows Python 3.11；使用本机已有记忆依赖与临时可选解析依赖，未调用真实 MOSS 或设备。

```powershell
$env:PYTHONPATH = "$(Resolve-Path gateway);$(Resolve-Path qi-mem)"
& .\gateway\.venv\Scripts\python.exe -m unittest discover -s gateway/tests -p "test_*.py"
# Ran 75 tests ... OK（包含提醒、资料入口、候选页面及既有 Bridge 测试）
```

已覆盖：

- 明确创建、未确认不触发、确认后触发；
- 模糊/缺失时间返回 `needs_confirmation`（含时区）；
- 取消；已开始播报拒绝取消；
- 到期只投递一次；重复 tick 不重复；
- 重启后已投递不重发、未发送的已确认提醒可恢复；
- 设备离线/用户说话/设备播报中保留 pending，且离线等待不消耗失败次数；
- 播报失败重试、3 次后 failed；
- `sent` 回执超时重试；
- 记忆查无结果仍播报；有结果只作补充；
- Bridge + 模拟 MOSS：`session.commentary.append` 已发出、设备收到 QPCM、设备回执后 `delivered`。
- 服务端 + 设备 WebSocket：`--mock --reminders` 下设备发 `listen` 后，到期提醒由调度器主动播报，设备收到音频并回执后数据库变为 `delivered`。
- 回归修复（2026-12-10 审查后）：首次 `create(confirmed=true)` 无待确认记录被拒绝且不产生提醒；
  `confirmed=true` 与待确认记录事项不一致被拒绝；两步确认后 `create` 返回 `status=created`；
  `mark_sent` 不把 `delivered` 倒退为 `sent`；设备回执先于发送返回时仍保持 `delivered` 且不重发。

上述 75 项为当前完整网关套件；PDF/DOCX 的真实 HTTP 上传与页码/段落检索另用本地 Chroma 进行了冒烟验证。命令假定已通过启动脚本创建 `gateway/.venv` 并安装依赖。

## 实机状态

- **未执行**：没有连接 ST7789 设备，也没有使用真实 MOSS Key；没有进行付费模型调用。
- 模拟 MOSS 已验证“消息发给 MOSS → 设备收到音频 → 设备回执后标记 delivered”的代码路径。
- “不会重复播报”目前仅指**模拟链路**下的调度状态机与幂等键保证；
  真实 MOSS 对同一 `event_id` 的去重行为尚未验证。
- 真实 MOSS 是否会在无用户语音时由 `session.commentary.append` 生成音频并下发，
  尚未实测；若 MOSS 不返回 `response.audio.*`，提醒会停在 `sent`，宽限期后重试，
  不会伪造“已播放”。
- 需要实机验证：设备在线/离线、用户说话打断、设备正在播报、网络断开重连、
  真实播放回执与音频内容。

## 启动方式

```powershell
# 仅本地提醒调度 + 现有语音（需要 MOSS Key）
.\start-gateway.ps1 -Memory local -Reminders

# 离线模拟（无真实 MOSS）
.\start-gateway.ps1 -Mock -Reminders
```

手动验证：

```powershell
python gateway/reminder_cli.py create "开会" "2026-12-11T09:00:00+08:00"
python gateway/reminder_cli.py list
python gateway/reminder_cli.py confirm <id>
python gateway/reminder_cli.py cancel <id>
```

## 待接入新版 Qi Mem 的接口清单

当前只使用现有 `PersonalMemory.execute(("recall", topic))`，尚未接入：

1. 新版 `QiMemoryService`（常驻服务/统一 API）。
2. 个人知识库（上传、来源、权限、删除联动）。
3. 统一检索接口（记忆 + 知识库 + 来源引用）。
4. 候选记忆确认/拒绝冷却与多用户隔离（提醒为单用户，不共用该接口）。
5. 提醒与长期记忆的显式关联策略（当前只临时查询，不把提醒写成记忆）。

这些接口接入前，提醒仍是独立 SQLite 业务数据；不会隐式迁移 `board.json`。
