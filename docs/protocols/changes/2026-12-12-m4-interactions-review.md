# M4-2 原生待决交互联审材料

> 2026-12-12 · 讨论稿 0.1，未确认、未注册、未发布。线上继续使用 [V1.0.2](../LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) 的 `api_version=1.0`。参考 [8025443 草案](https://github.com/Qi0331/Zhihuhackathon-SYSU/blob/802544385da51ab6c1c50fecba95b0312bf9a603/docs/protocols/DSH_VOICE_INTERACTIONS_DRAFT.md)。仅作差异评审，不授权按此稿上线。

## 缺口与职责

现行 `pending_input`、`waiting_user`、L2 事件和交接摘要能提示需要输入，缺少原题、选项、审批范围、稳定事项身份和原生答复入口。`steer` 与 `queue` 不解除原生等待。Q11 候选审核与 DSH 操作审批分开。

拟由插件监听当前绑定主会话的原生待决流，过滤其他会话，映射不透明的公开事项 ID，处理撤权、占用和原生答复。需另核对 owner peer 的访问面、事件重投、丢失和对电脑端答复的影响。网关负责用户意图、播放证据及确认，模型不能自行授权。影响 DSH 插件、桌面与 ST7789 网关、测试与配置。设备协议和 Q11 不变。

## 候选请求和结果

| 相对现有前缀的路径 | 候选语义 |
|---|---|
| `GET /interactions` | 仅返回当前授权的 `session_id`、`binding_version` 和 `items`。每项提供 `interaction_id` 与 `kind`。问题提供题目 ID、正文、选项、是否多选及自由输入限制。审批只公开经筛选的操作、目标、影响和授权范围。不能确认范围时转电脑处理 |
| `POST /interactions/{interaction_id}/response` | 带 `expected_binding_version` 和 `Idempotency-Key`。普通问题为 `kind=question` 加 `answers`，每项按原题 ID 传 `selected` 标签和允许的 `custom`。审批为 `kind=approval` 加 `decision=allow_once\|deny`。禁止将会话级、永久授权或带审批性质的问题作为普通选择 |
| 成功回执 | 候选字段 `accepted=true`、`status=submitted`、事项 ID、会话 ID、绑定版本。仍须观察原生等待解除、归属任务继续和实际产物。桌面已答时 RPC 成功可能没有效果 |

- 沿用直连回环、独立 Bearer 和 `X-Request-ID`。公开 ID 绑定会话、版本和订阅代次，换绑、解绑、重载或原生撤销后失效。即使 A → B → A 也不能复用。禁止外传原生事件 ID、未筛选工具参数和原始音频。
- 普通答复需要当前问题之后的新用户回答。审批和取消需要复述具体目标、操作、范围及影响，提示实际播完后再收新语音和最终转写，确认只消费一次。打断、拒绝、旧转写修订、换参、换绑和断线均使确认失效。确认凭据的签发、校验位置及是否需要新字段待联审。终端路径独立标记。
- 同键同请求返回原受理结果，同键异参沿用 409 `IDEMPOTENCY_CONFLICT`。同一事项异键竞争需原子占用。发送后不确定时保持占用，重查待决和原生结果，禁止自动二次答复。崩溃恢复、持久化期限和多端抢答的证据要求待确认。
- 沿用 400 参数错误、401/403 鉴权或来源错误、409 无绑定或版本冲突、422 能力不可用。参考实现新增的 409 `INTERACTION_STALE`、409 `INTERACTION_BUSY`、503 `INTERACTION_UNAVAILABLE` 及各自重试语义待审。建议失效后重查，繁忙时等结果，服务不可用时转电脑，不重发写请求。

## 评审记录与兼容

2026-12-12 已完成仓库内差异核对和现行契约回归，见 [M4-1 至 M4-3 记录](../../dsh-plugin/19-m4-workflow-validation.md)。随后在 [M4-4 至 M4-6 隔离实验](../../dsh-plugin/20-m4-voice-validation.md) 中验证候选路由、单选、固定合成操作审批和模拟语音门控。实验字段 `interaction_lab` 仅供测试。真实语音、原生桌面 UI 并发、多选、持久占用与重载仍待核对。插件侧、两种网关侧的通知、共同评审和签核均待完成，未替团队指定负责人。

建议扩展默认关闭，能力协商字段、路由版本及同步发布顺序由双方确定。未协商、旧端或停用时不注册答复工具，保留 V1.0.2 的电脑处理提示。停用时释放订阅，撤销未消费确认，保留已发送操作的对账记录。签核前只允许隔离实验。联调须覆盖单选、多选、无效回答、同意一次、拒绝、打断、过期、换绑、桌面抢答、丢响应、重载与降级，按 [M4-5 至 M4-7](../../dsh-plugin/18-m4-software-integration-plan.md) 核实。
