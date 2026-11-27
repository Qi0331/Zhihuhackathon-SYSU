# 01. MOSS-Live 与 DSH 本地接入调研

> 2026-11-27 整理｜产品边界以 [V1.1](../PRODUCT_ARCHITECTURE_V1.1.md) 为准。下面的协议字段与音频格式源自 2026-11-19 官方文档快照，未重新进行在线协议测试，不是冻结规格。

## 1. 当前接入方向

设备经本地电脑网关连接 MOSS-Live；本地前端管理连接和会话选择。MOSS-Live 负责统一实时语音、普通对话、意图理解、工具调用及任务委派；本地适配器和 DSH 插件负责实际工作会话的创建、绑定、指令、监听与结果回传。设备至电脑协议、网关进程组织和具体 SDK 版本待决定，不新增自研云服务器。

优先评估客户端任务委派（client delegation / custom harness）和自定义工具。已将社区插件 [dsh-moss-live](https://github.com/HudsonHuang/dsh-moss-live) 纳入重点复用与改造方案，并对关键源码及仓库 MIT 许可证进行了审查。具体复用范围、依赖许可证、版本兼容与联调仍待验证。详见 [开源复用与功能差距](08-open-source-reuse-and-plugin-gaps.md)。

## 2. 官方连接方式与鉴权

官方接口：
- WebSocket 基础地址：wss://api.mosi.cn/v1/realtime（原生 WebSocket 握手时必须通过 model 查询参数指定模型，如 wss://api.mosi.cn/v1/realtime?model=moss-live-1.0；使用 SDK 时按 SDK 的模型参数传递规则）
- 稳定模型 ID：moss-live-1.0
- 当前公开快照：moss-live-1.0-2026-11-02
- API Key：通过 WebSocket 握手请求头 Authorization: Bearer <API Key> 传入。

API Key 由本地受控服务或安全凭证存储管理，不得写入固件、前端、Git 或日志。设备通过待定的本地协议连接电脑网关。

官方会话基本流程：

1. 本地语音网关建立 MOSS WebSocket。
2. 连接后发送 attach_session。
3. 收到 session_attached 后保存 data.session_id。
4. 需要人格、会话指令或工具时发送 session.update，等待 session.updated 并检查 data.error。
5. 需要指定音色时发送 change_voice，等待 voice_changed。
6. 根据 media.configure 确认最终音频配置。
7. 发送 mic_state 开启麦克风输入。
8. 持续上传实时音频；无语音时继续上传静音帧。
9. 关闭 WebSocket 结束本次会话。

纯音频接入可以直接发送 PCM 二进制帧。启用 tagged-v1 时，音频二进制帧带 0x00 类型前缀；视频帧使用其他类型前缀。MVP 只做纯音频时，不必为了视频先引入 tagged 媒体协议。

## 3. 音频格式

默认标准配置：

| 方向 | 格式 | 采样率 | 声道 |
|---|---|---:|---|
| 设备 → MOSS | PCM16 / S16LE | 16 kHz | 单声道 |
| MOSS → 设备 | PCM16 / S16LE | 48 kHz | 单声道 |

PCM16 原始数据率：
- 上行：16,000 × 2 = 32,000 bytes/s。
- 下行：48,000 × 2 = 96,000 bytes/s。

官方还提供 low profile 低码率方案，可使用 Opus。MOSS 的 Opus 二进制封装不是任意裸 Opus 或 RTP 包：官方定义了 MLD1 包表格式，且每个 run_id 需要建立对应解码器。只有完成 PCM 方案验证后才建议评估 Opus。

**架构影响：** MOSS 默认上行 16 kHz、下行 48 kHz。设备需要独立处理采集和播放采样率，AEC 的播放参考也需要从实际播放路径转换到 AFE 所需的 16 kHz。

## 4. 关键事件

### 4.1 服务端事件

| 事件 | 作用 |
|---|---|
| session_attached | 会话建立或恢复成功 |
| session.updated | 会话配置更新结果 |
| voice_changed | 音色切换结果 |
| response.audio.context | 给出后续音频片段的 run_id、turn_id、chunk_id |
| response.audio.started | 回答音频开始 |
| response.audio.done | 当前回答音频已经发送完毕，不代表设备已经播放完 |
| response.audio.stop | 要求客户端立即停止指定回答并清空其待播音频 |
| response.interrupted | 回答进入中断终态 |
| response.ended | 回答结束，包含 completed、aborted 或 failed 等状态 |
| input.transcript.done | 用户输入转写完成 |
| output.transcript.done | 模型输出文本完成 |

### 4.2 客户端播放回执

| 事件 | 作用 |
|---|---|
| playback.chunk.completed | 某个音频片段已经实际完整播放 |
| playback.completed | 收到 response.audio.done 且整条回答已实际播放完成 |
| playback.stopped | 停止播放后报告当前未完成片段的实际播放进度 |

播放回执必须由真实播放器状态触发，不能在收到网络包或将音频写入队列时提前发送。

### 4.3 三个标识

- run_id：一条模型回答的标识。
- turn_id：该回答所属对话轮次的标识。
- chunk_id：回答中的音频片段标识。

必须原样保存并回传。设备端播放队列、解码任务和中断事件都应关联这些标识。

## 5. 正常播放与打断时序

### 正常播放

1. 收到 response.audio.context，记录当前 run_id、turn_id、chunk_id。
2. 接收对应二进制音频并进入解码/播放队列。
3. 片段实际播放完成后发送 playback.chunk.completed。
4. 收到 response.audio.done 后，继续等待设备队列和实际播放完成。
5. 所有片段播放完成后发送 playback.completed。
6. 根据 response.ended 更新回答终态。

### 被打断

1. 用户讲话期间，设备必须持续采集并上传麦克风音频。
2. MOSS 判断需要打断时，发送 response.audio.stop。
3. 设备立即停止对应 run_id 的扬声器输出，清除该回答的待播音频。
4. 设备先确认已完整播放的片段，再发送 playback.stopped，其中 played_audio_ms 只表示当前未完成队首片段已经播放的部分时长。
5. 收到 response.interrupted 后，将对应回答标记为终态。
6. 保持会话和麦克风采集，继续接收用户输入及新回答。

关键区别：

- response.audio.stop 是停止播放指令。
- response.interrupted 是回答终态事件。
- response.audio.done 只表示服务端发送完成。
- playback.completed 才表示设备实际播放完成。

设备收到 response.audio.stop 后不能等到 response.interrupted 才静音。

当前公开客户端事件列表没有发现通用的客户端 response.cancel 事件。因此，设备本地静音不应被误认为已经取消了服务端模型生成。

## 6. 播放同步设计要求

设备端需要独立的 Playback Synchronizer（播放同步器），至少维护：

- run_id、turn_id、chunk_id；
- 音频总采样数；
- 软件队列采样数；
- 已提交 DMA 的采样数；
- DMA 已完成采样数；
- 当前未完成片段实际播放进度；
- 播放代次（generation）。

以下状态不能混为一谈：

- 云端已经发送；
- 设备网络层已经收到；
- 解码器已经解码；
- 软件队列已经入队；
- I2S DMA 已经提交；
- DMA 已完成；
- 用户实际听到。

I2S DMA 完成仍不完全等于声学输出完成，Codec、功放和扬声器的固定延迟需要测量或校准。中断时先硬件静音，再清理旧任务和队列；不能为了清队列关闭麦克风 RX 或 AEC。

## 7. 人格、音色与工具

官方支持：
- session.update：设置 persona、instructions 和工具列表。
- change_voice：切换官方音色 ID。
- media.output.configure：调整输出音量和语速。
- session.tools：注册自定义工具。
- attach_session 的 delegation：可选择由客户端接入的执行框架执行复杂后台任务。

后台任务委派与 DSH 控制属于全国赛核心功能；人格、音色等配置按需验证。

## 8. 会话恢复、费用与并发

官方 attach_session 支持创建新会话或恢复已有 session_id。重连前应先关闭旧连接，恢复时使用原 session_id、相同 user 和相同创建选项；业务工具执行记录由应用自行保存，不能假定 MOSS 会话恢复会自动恢复 DSH 工作任务。

截至 2026-11-19，MOSS-Live 官方模型页显示：
- 实时会话按连接时长计费：¥0.15 / 分钟（页面注明优惠价）。
- 成功收到 session_attached 后开始计时。
- 会话加入前预占 3 分钟额度；失败或未成功加入时释放。
- 静音、等待回答和配置等待时间仍计入连接时长。
- 每个用户最多同时保持 3 条 MOSS-Live 连接。
- 平台容量不足时，即使用户没有达到并发上限，也可能暂时无法建立会话。

费用、优惠和限额可能变化，产品上线前必须重新核对控制台和官方文档。

## 9. DSH 适配验证重点

- 语音创建/检索/切换与接管已有工作会话、绑定单一会话、解除绑定及原会话继续工作；语音 Session ID 与工作 Session ID 独立。接管或切换时基于当前状态生成交接摘要。
- 提交任务、运行中引导、取消、状态查询；验证操作生效边界、手动与语音并发协调。
- 监听工作事件，按 L0/L1/L2 分级；通过简要/详细模式的重要性筛选控制主动汇报频率，单次摘要详略不变；语音切换模式。关键事件判断、重要性阈值和摘要算法暂不决定。
- 语音播报停止不等于取消工作；取消不等于回滚。验证结束语音后后台继续工作、关键事件触发重新交互，以及旧结果不会误播。
- 普通对话及个人知识与记忆工具不依赖绑定 DSH 工作会话空闲。验证会话级授权、记忆注入和生命周期。

## 10. 官方资料与待核对项

### 官方资料

- [MOSS-Live 实时对话场景指南](https://platform.moss.cn/docs/scenarios/moss-live/)
- [MOSS-Live 完整接口参考](https://platform.moss.cn/docs/reference/moss-live/)
- [MOSS-Live 模型详情、能力、价格与并发](https://platform.moss.cn/docs/models/moss-live/)
- [ESP-IDF WebSocket 客户端组件](https://components.espressif.com/components/espressif/esp_websocket_client)

### 语音链路待验证

- 附和、停顿、真正打断的准确率和延迟。
- MOSS 语音输出的实际分块时序和网络抖动表现。
- playback.stopped 与真实扬声器输出的进度误差。
- 设备至电脑链路与 MOSS WSS 长时间并发连接稳定性。
- 会话恢复时上下文和工具任务的一致性。
- Opus 低码率模式相对 PCM16 的端到端收益。



完整旧版研究见 [历史归档](../archive/pre-v1.0/docs/research/01-moss-live-and-cloud-architecture.md)。知乎工具的现行接入见 [知乎调研](05-zhihu-s3-open-platform-api-inventory.md)。
