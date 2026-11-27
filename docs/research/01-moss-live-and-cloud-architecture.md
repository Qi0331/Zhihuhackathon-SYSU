# 01. MOSS-Live 与云端实时语音架构

> **2026-11-27 架构替代说明：** 本文保留 11-19 官方协议快照及早期设计，当前以 [V1.0](../PRODUCT_ARCHITECTURE_V1.0.md) 为准。自研 Voice Gateway 改为用户电脑本地进程，长期凭证由受控本地服务保护；设备不直接访问第三方云。后台委派、DSH 接入、主动汇报不再后置，而是全国赛核心。第 9、10 节云端部署及旧 MVP/工具路由建议均非当前方案。协议、事件、音频格式和回执仍须按当前官方接口重新核对。

> 调研基准日期：2026-11-19  
> 状态：官方协议已核对；云端实现方案为初步建议

## 1. 结论摘要

MOSS-Live 1.0 是小七当前首选的原生实时语音引擎。它不是需要小七自行串联 ASR → LLM → TTS 的传统流水线，而是通过持续 WebSocket 会话接收实时音频并流式输出文本和语音，官方明确列出语义打断、附和、播报进度感知和后台任务委派等能力。

推荐的职责划分：

- MOSS-Live：语音理解、对话生成、语义打断、语音输出。
- ESP32-S3：持续麦克风采集、本地 AEC、音频缓冲、I2S 播放、实际播放进度测量。
- Voice Gateway：设备认证、设备与 MOSS 会话映射、双向音频转发、协议适配、断线恢复和日志监控。

**重要边界：MOSS 内部如何判断附和和语义打断没有公开算法细节。** 官方能力声明不等于已经证明小七目标环境下的打断准确率，必须用真实音频测试集验证。

## 2. 官方连接方式与鉴权

官方接口：
- WebSocket 基础地址：wss://api.mosi.cn/v1/realtime（原生 WebSocket 握手时必须通过 model 查询参数指定模型，如 wss://api.mosi.cn/v1/realtime?model=moss-live-1.0；使用 SDK 时按 SDK 的模型参数传递规则）
- 稳定模型 ID：moss-live-1.0
- 当前公开快照：moss-live-1.0-2026-11-02
- API Key：通过 WebSocket 握手请求头 Authorization: Bearer <API Key> 传入。

API Key 必须保存在云端服务，不得编译进 ESP32 固件。设备只连接小七自己的 WSS 服务。

官方会话基本流程：

1. 云端建立 MOSS WebSocket。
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
- attach_session 的 delegation：可选择由客户端云端执行复杂后台任务。

MVP 先实现人格、音色和基础对话。后台任务委派、复杂工具执行和多 Agent 协作放在后续阶段。

## 8. 会话恢复、费用与并发

官方 attach_session 支持创建新会话或恢复已有 session_id。重连前应先关闭旧连接，恢复时使用原 session_id、相同 user 和相同创建选项；业务工具执行记录由应用自行保存，不能假定 MOSS 会话恢复会自动恢复云端业务任务。

截至 2026-11-19，MOSS-Live 官方模型页显示：
- 实时会话按连接时长计费：¥0.15 / 分钟（页面注明优惠价）。
- 成功收到 session_attached 后开始计时。
- 会话加入前预占 3 分钟额度；失败或未成功加入时释放。
- 静音、等待回答和配置等待时间仍计入连接时长。
- 每个用户最多同时保持 3 条 MOSS-Live 连接。
- 平台容量不足时，即使用户没有达到并发上限，也可能暂时无法建立会话。

费用、优惠和限额可能变化，产品上线前必须重新核对控制台和官方文档。

## 9. 云端 Voice Gateway

推荐采用独立 Voice Gateway（语音网关）。MVP 不拆微服务，一个长期运行进程内部按职责划分模块：

| 模块 | 职责 |
|---|---|
| Device Gateway | 设备身份验证、设备 WSS 连接 |
| MOSS Adapter | MOSS WSS 连接、协议事件解析与适配 |
| Session Manager | 设备会话与 MOSS session_id 映射、生命周期管理 |
| Audio Relay | 双向音频流转发和背压控制 |
| Playback Synchronizer | 接收设备播放回执、关联 run/turn/chunk |
| Device State Manager | 在线、离线、采集、播放和异常状态 |
| Configuration Manager | 人格、音色、音量和设备配置 |
| Logging & Monitoring | 延迟、队列长度、丢包、错误、连接和计费指标 |

设备与云端建议使用 WSS：
- JSON 文本帧：控制事件、会话、状态和回执。
- 二进制帧：PCM 音频。
- 小七设备协议应包含版本、方向、序列号、时间戳、采样率、编码和数据长度。
- 设备协议是小七自定义协议，不冒充 MOSS 官方协议。

MVP 推荐 WSS 而不是 MQTT、WebRTC 或自定义 UDP。MOSS 本身也是 WSS，先减少协议转换层，实测 TCP 队头阻塞和网络抖动是否成为瓶颈。

## 10. 云端技术栈

初步推荐 Node.js + TypeScript + ws + Fastify，部署为持续运行的容器或云服务器进程。原因是 MOSS 官方提供 JavaScript WebSocket 接入示例，且音频转发以 I/O 为主。

Go 是合理备选，适合未来高并发网关。Python + FastAPI 可以用于验证，但必须采用持续运行的 ASGI 服务，不应把核心实时音频链路放入短生命周期函数。

MVP 暂不引入 Kubernetes、Kafka 或微服务拆分。

## 11. 官方资料

- [MOSS-Live 实时对话场景指南](https://platform.moss.cn/docs/scenarios/moss-live/)
- [MOSS-Live 完整接口参考](https://platform.moss.cn/docs/reference/moss-live/)
- [MOSS-Live 模型详情、能力、价格与并发](https://platform.moss.cn/docs/models/moss-live/)
- [ESP-IDF WebSocket 客户端组件](https://components.espressif.com/components/espressif/esp_websocket_client)

## 12. 待验证事项

- 附和、停顿、真正打断的准确率和延迟。
- MOSS 语音输出的实际分块时序和网络抖动表现。
- playback.stopped 与真实扬声器输出的进度误差。
- 设备 WSS 与 MOSS WSS 长时间并发连接稳定性。
- 会话恢复时上下文和工具任务的一致性。
- Opus 低码率模式相对 PCM16 的端到端收益。


## 13. 知乎开放能力与知识工具接入

用户提供的知乎 S3 资料和 `zhihu-cli-skill` 0.7.5 显示，云端可按需接入：
- 知乎 Knowledge Base API：列出知识库、列出内容、上传单文件、RAG 检索；
- 知乎站内搜索、全网搜索、热榜；
- 知乎直答；
- 问题发现与回答摘要；
- OAuth 用户基础信息、授权用户内容/关注/收藏；
- 额度查询。

详细端点和限制见 [05 知乎开放能力与 API 接入调研](05-zhihu-s3-open-platform-api-inventory.md)。

### 13.1 在 Voice Gateway 内增加 Tool Router

建议在原有模块化单体中增加 Tool Router（工具路由器），不另起一套语音网关：

| 适配器 | 职责 |
|---|---|
| Internal RAG | 检索小七自有团队/个人文档 |
| Personal Memory | 读取/写入当前用户的结构化长期记忆 |
| Zhihu Knowledge Adapter | 访问当前 Access Secret 可访问的知乎知识库 |
| Zhihu Search Adapter | 知乎站内搜索 |
| Global Search Adapter | 外部全网搜索 |
| Zhida Adapter | 用户显式要求时调用知乎直答 |
| Hot/Question Adapter | 热榜、问题发现和回答摘要 |

MOSS-Live 仍是实时语音主引擎。知乎工具作为 MOSS 可调用的云端工具，不让 ESP32 直接访问知乎 API。

### 13.2 实时语音与知识任务隔离

知识检索可能比音频处理慢得多，因此：
- 音频 RX、AEC、MOSS 音频上行、扬声器 TX 不等待知识检索。
- 工具任务关联 user_id、session_id、turn_id 和工具调用 ID。
- 新 turn 到来或旧 turn 被中断时，取消旧检索任务；无法取消的结果必须标记为 stale，不得注入新 turn。
- 返回给 MOSS 的证据应限长，并包含来源标识和可用引用信息。
- 不把“工具调用完成”当成“回答已播放”；最终音频仍走原有播放同步器。

### 13.3 不要默认调用所有知乎能力

- 普通闲聊：MOSS 直接回答。
- 用户资料问题：先查当前用户有权限的自有 RAG。
- 用户明确要求查知乎：调用 Zhihu Search。
- 用户要求最新外部信息：调用 Global Search。
- 用户要求热点：调用 Hot List。
- 用户要求知乎直答/深度研究：调用 Zhida。
- 用户要求记住偏好：调用 Personal Memory Service。

### 13.4 鉴权边界

Access Secret、OAuth App Key、OAuth access_token 和 MOSS API Key 都由云端保管。设备只持有小七设备身份凭证。知乎知识库 API 当前资料只说明 Access Secret 鉴权，不能推断普通用户 OAuth Token 可访问其知识库；详见 [06 知识库与长期记忆架构](06-knowledge-base-and-personal-memory-architecture.md)。

当前未配置任何知乎凭证，以上仅为架构建议，尚未实测。
