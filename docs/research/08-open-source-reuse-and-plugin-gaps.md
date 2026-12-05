# 08. 开源复用与社区插件功能差距

> 2026-11-27｜依据 [产品架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md)。关键源码已静态审查；尚未引入本仓库、安装、编译或实机联调。复用方向已确认，独立小七固件工程（方案 B）已确认，具体文件选择、依赖版本及接口仍待验证。

## 1. 复用对象与证据版本

| 项目 | 审查版本 | 用途 |
|---|---|---|
| [xiaozhi-esp32](https://github.com/78/xiaozhi-esp32/tree/v2.5.2) | v2.5.2（已审查，历史对照）；[v2.6.0](https://github.com/78/xiaozhi-esp32/tree/v2.6.0)（优先研究，未冻结）；v2.5.2 [LICENSE](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/LICENSE) 为 MIT | ESP32 固件底层组件 |
| [dsh-moss-live](https://github.com/HudsonHuang/dsh-moss-live/tree/f967e00365ec8b83f6bc8cef1b223c317c5edab3) | f967e00365ec8b83f6bc8cef1b223c317c5edab3；[LICENSE](https://github.com/HudsonHuang/dsh-moss-live/blob/f967e00365ec8b83f6bc8cef1b223c317c5edab3/LICENSE) 为 MIT | MOSS/DSH 接入与本地插件改造基础 |
| MOSS-Live 官方 SDK | 社区插件 package.json 使用 @mossai/mosslive 0.1.0；实际采用版本待定 | 实时接口、工具及委派协议 |

MIT 允许在遵守版权与许可声明条件下复用；第三方依赖、语音模型、资源文件及其他资产须分别检查。所列版本是调研证据，不是冻结依赖。

## 2. 社区插件现有机制（源码所示）

- [index.js L213–257](https://github.com/HudsonHuang/dsh-moss-live/blob/f967e00365ec8b83f6bc8cef1b223c317c5edab3/index.js#L213-L257)：优先在绑定父会话下通过 subagents.startActivation 为每条语音工作任务创建独立子智能体，获取结果并在取消时尝试中断子智能体。
- [index.js L259–315](https://github.com/HudsonHuang/dsh-moss-live/blob/f967e00365ec8b83f6bc8cef1b223c317c5edab3/index.js#L259-L315)：子智能体不可用或出错时向绑定会话 sessionController.prompt 以 queue 模式提交，并等待结果；并非只支持子智能体。等待 input-required 时提示用户在 DSH 处理。
- [index.js L410–444](https://github.com/HudsonHuang/dsh-moss-live/blob/f967e00365ec8b83f6bc8cef1b223c317c5edab3/index.js#L410-L444)：从打开语音通话的 HTTP 请求获取 session ID，检查存在后更新 boundSessionId，具备手动绑定基础。L446–471 的沙箱创建属于测试/演示入口，不等于语音创建会话。
- [server.mjs L171–186](https://github.com/HudsonHuang/dsh-moss-live/blob/f967e00365ec8b83f6bc8cef1b223c317c5edab3/vendor/runtime/server.mjs#L171-L186)：注册 dsh_task(objective) 和 dsh_tasks()，提供工作派发及任务状态查询；未发现专门语音会话检索、切换、创建或运行中引导工具。
- [server.mjs L225–256](https://github.com/HudsonHuang/dsh-moss-live/blob/f967e00365ec8b83f6bc8cef1b223c317c5edab3/vendor/runtime/server.mjs#L225-L256)：异步任务、状态记录、长任务结果后续 commentary 回传；该路径 reportProgress 回调返回 false，不能等同于持续语义化关键节点汇报。
- [server.mjs L281–284](https://github.com/HudsonHuang/dsh-moss-live/blob/f967e00365ec8b83f6bc8cef1b223c317c5edab3/vendor/runtime/server.mjs#L281-L284)：收到 function_call.cancel_requested 时遍历当前 inflight 项发送 abort 信号。需审查并改造为目标明确的取消，不能断言所有后台任务必然被取消。
- [server.mjs L63–76](https://github.com/HudsonHuang/dsh-moss-live/blob/f967e00365ec8b83f6bc8cef1b223c317c5edab3/vendor/runtime/server.mjs#L63-L76)：中继限制回环地址；ESP32 无法直接连电脑的 127.0.0.1。须新增经认证的设备接入，不能简单暴露既有端口。
- [server.mjs L133–139](https://github.com/HudsonHuang/dsh-moss-live/blob/f967e00365ec8b83f6bc8cef1b223c317c5edab3/vendor/runtime/server.mjs#L133-L139)：语音连接停止时关闭委派桥；需验证任务独立生命周期，不假定已有通话结束后持续监督能力。

## 3. 小七开发范围

| 功能 | 已审查社区插件 | 小七策略 |
|---|---|---|
| 全双工对话与本地中继 | 已有接入实现 | 复用并适配硬件 |
| 手动绑定、异步多任务派发 | 已有 | 复用绑定与底层能力 |
| 任务查询和完成结果播报 | 已有 | 复用与扩展 |
| 直接控制当前会话 | 有备用排队执行路径 | 改为小七默认控制目标，新增运行中引导 |
| 语音创建/检索/指定切换会话 | 未发现专门工具 | 自研 |
| 运行中工作流接管 | 有父会话绑定基础 | 增强接管、事件跟踪、交接摘要 |
| 执行中关键节点主动汇报 | 未发现完整机制 | 自研 L0/L1/L2、进度摘要和双模式筛选 |
| 精准任务取消 | 有基础取消机制 | 明确目标、避免其他任务受影响 |
| 语音关闭后的持续监督 | 未发现完整机制 | 解耦语音与工作生命周期 |
| 个人知识/记忆工具及会话授权 | 未发现专门支持 | 自研 |
| 实体硬件接入 | 原插件面向浏览器音频 | 新增 |

小七的用户控制对象是一个绑定工作会话，不禁止该会话内部派生子智能体；不额外开发多会话并行语音调度。语音切换不等于取消旧任务；必须管理事件归属、知识授权与延迟结果。简要/详细双模式只改变重要性筛选和汇报频率，不改变单次汇报详略，L2 与任务终态均汇报；复杂任意规则留待未来。交接摘要应据实际会话记录生成，不虚构进展。

## 4. 小智固件复用范围

| 组件/文件 | 候选处理 |
|---|---|
| [main/audio/README.md](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/audio/README.md) | 音频任务、队列、单引擎结构参考 |
| [afe_audio_engine.cc](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/audio/engines/afe_audio_engine.cc) | AFE/AEC、唤醒重点复用，验证 MR/MMR 候选、持续采集 |
| [audio_service.cc](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/audio/audio_service.cc) | 复用结构与重采样，改造 PCM 传输/播放回执 |
| main/audio/codecs/、main/boards/common/ | 按自研 PCB 适配芯片、引脚与回采 |
| main/audio/wake_words/、main/display/ | 按需复用唤醒、显示等 |
| [application.cc](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/application.cc) | 参考状态机，重写小七业务控制 |
| [websocket_protocol.cc](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/protocols/websocket_protocol.cc) | 小智专有协议不能原样对接 MOSS；设备协议另行设计 |

小智音频默认 Opus；MOSS 默认 PCM16 上行 16 kHz、下行 48 kHz（历史接口快照，详见 [接入调研](01-moss-live-and-dsh-integration.md)）。优先验证 PCM 路径，若采用 Opus 必须核查 MOSS 封装和解码生命周期。小智 Box Lite 软件播放参考与自研板 DAC 硬件回采不同，不直接照搬驱动。自研板麦克风数量待定；MR/MMR 及 AEC 实际效果需实测。播放同步必须关联真实播放进度及回答/片段标识；停止播放不停止采集，亦不等于取消 DSH 工作。

### 4.1 版本演进与构建依赖（静态证据）

| 发布版本 | 已审查的音频配置 |
|---|---|
| [v2.2.6](https://github.com/78/xiaozhi-esp32/blob/v2.2.6/main/audio/processors/afe_audio_processor.cc#L22-L64) | 旧处理器，VC / VOIP_HIGH_PERF |
| [v2.4.0](https://github.com/78/xiaozhi-esp32/blob/v2.4.0/main/audio/engines/afe_audio_engine.cc#L117-L136) | 统一音频引擎，FD / FD_LOW_COST，迁移 ESP-IDF 6 |
| [v2.4.2](https://github.com/78/xiaozhi-esp32/blob/v2.4.2/main/audio/engines/afe_audio_engine.cc#L117-L136) | 统一引擎，VC / VOIP_HIGH_PERF |
| [v2.5.0](https://github.com/78/xiaozhi-esp32/blob/v2.5.0/main/audio/engines/afe_audio_engine.cc#L133-L151) | 恢复 FD / FD_LOW_COST，AFE 任务栈使用 PSRAM |
| [v2.5.2](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/audio/engines/afe_audio_engine.cc#L132-L152) | FD / FD_LOW_COST |
| [v2.6.0](https://github.com/78/xiaozhi-esp32/blob/v2.6.0/main/audio/engines/afe_audio_engine.cc#L116-L134) | FD / FD_LOW_COST；新增唤醒词查询能力 |

v2.4.0 是已检查版本中的重要架构转折点，不主张其为历史上首个支持全双工的版本。[2026-09-09 关键提交 7aa9266](https://github.com/78/xiaozhi-esp32/commit/7aa926669486adf3e7ed8d4f265f69dbe4bdaa2f) 恢复 FD 低资源消耗配置并缓解内部 SRAM 压力。[v2.6.0 发布](https://github.com/78/xiaozhi-esp32/releases/tag/v2.6.0)（北京时间 2026-11-14）与 [v2.5.2 比较](https://github.com/78/xiaozhi-esp32/compare/v2.5.2...v2.6.0) 有 177 个提交；已检查的核心 AFE 配置一致，未完成全部差异审查。算法配置不代表自然打断或声学全双工已通过实测。

| 上游构建依赖（非小七冻结版本） | v2.5.2 | v2.6.0 |
|---|---|---|
| ESP-IDF 最低要求 | 6.0.1 | 6.0.1（README 推荐 release/v6.1 分支） |
| esp-sr | 2.4.7 | 2.4.7 |
| esp_codec_dev | ~1.6.2 | ~1.6.2 |
| esp_audio_effects | ~1.3.0 | ~1.3.0 |
| esp_audio_codec | ~2.5.0 | ~2.5.0 |
| esp-wifi-connect | ~3.3.1 | ~3.3.3 |

依据：[v2.5.2 依赖清单](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/idf_component.yml)、[v2.6.0 依赖清单](https://github.com/78/xiaozhi-esp32/blob/v2.6.0/main/idf_component.yml)、[v2.6.0 中文说明](https://github.com/78/xiaozhi-esp32/blob/v2.6.0/README_zh.md)。原工程使用 CMake、GNU C++23、FreeRTOS 等；具体小七工具链及锁定版本待构建验证。

### 4.2 独立固件工程（已确认方案 B）

正式工程由小七定义构建、模块边界、应用状态机及设备协议。原始小智工程可用作隔离的验证环境，先跑通必要组件再迁入独立工程。对比完整工程裁剪方案：初期构建与解耦成本较高，但不会被旧服务端、OTA 激活流程、MCP 业务和 Opus 协议牵制。无需同时维护两套产品。按需引入官方组件依赖，保留版权和上游版本出处；迁移前核查 v2.6.0 许可证、第三方模型与资产许可。

初步分类（不是最终文件清单）：`audio/audio_codec.*`、`audio/engines/afe_audio_engine.*`、`audio/fixed_queue.h` 为重点复用候选；`audio/audio_service.*`、`audio/codecs/box_audio_codec.*`、`boards/common/wifi_board.*` 需适配；`audio/wake_words/`、`display/`、`led/`、`notify/`、`settings.*` 按需引入。参考 `main.cc` 初始化和 `protocols/websocket_protocol.*` 网络实现；重写应用状态机、设备协议及播放同步/回执；不继承原云端业务及设备 MCP 体系，原 OTA 与 MQTT 不优先引入。原 `main/CMakeLists.txt` 和 `idf_component.yml` 涉及大量无关板型、外设及资源，需整理依赖，而非盲目复制。

### 4.3 板级驱动及单麦/双麦待选

- [BoxAudioCodec v2.5.2 构造函数](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/audio/codecs/box_audio_codec.cc#L9-L23) 与 [v2.6.0](https://github.com/78/xiaozhi-esp32/blob/v2.6.0/main/audio/codecs/box_audio_codec.cc#L9-L23) 均在有参考时声明两路输入，即 MR。双麦 MMR 需改造驱动；[输入通道与增益代码](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/audio/codecs/box_audio_codec.cc#L193-L223) 注释指出物理 MIC 编号与 TDM 槽序不同（MIC1、MIC3、MIC2、MIC4），必须核对实际掩码、增益、排列和参考位置。
- AFE 根据通道数动态构造 M/R 字符串，[v2.6.0 音频说明](https://github.com/78/xiaozhi-esp32/blob/v2.6.0/main/audio/README.md) 明确多麦是实验配置，不是默认或已验证能力。MR 并非不能全双工；MMR 是否改善双讲和拾音必须实测。
- [小智 Korvo-2 V3.0 配置](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/boards/espressif/esp32-s3-korvo-2-v3.0/config.h#L7-L10) 为 24 kHz 同步采放，与小七候选 48 kHz 不同。两种麦克风配置都要验证时钟、同步重采样、AFE 输入及真实播放回执。参考板代码版本与 Korvo-2 V3.1 硬件参考不是同一概念。

## 5. 候选连接及工程组织（网关—DSH API 已确认，其余未冻结）

ESP32 固件经待定本地音频/控制协议连接电脑网关；网关作为 MOSS 客户端，通过官方实时接口交换音频、事件和工具调用。本地语音网关与 DSH 插件的业务接口已形成 V1.0 契约：复用 DSH 宿主现有 WebServer，通过本机 HTTP+JSON 提供命令/查询、SSE 推送事件，不另启独立业务服务器；详见 [接口规范](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)。该选择只冻结网关↔插件外部接口，不冻结两者进程组织、语言/框架，也不代表实现或联调已验证。DSH 插件通过原生 API 控制绑定会话并回传进展。管理前端连接本地服务；个人知识/记忆采用受控本地工具接口，知乎 CLI 在 DSH 工具环境运行。

设备接口的初步候选（未确认、非开发契约）：ESP32 主动连接局域网网关，WebSocket 长连接、PCM16 二进制音频（候选上行 16 kHz、下行 48 kHz）、JSON 控制与状态事件、mDNS 加手动地址、本地配对凭证。设备连接可持续，MOSS 会话优先评估按需建立；正式连接安全、分帧、标识、缓冲、重连、播放回执、停止指令队头阻塞等均待验证。MOSS API Key 仅在电脑端受控存储。停止播放与取消工作独立。未冻结进程组织或通信协议。

候选逻辑目录：firmware/、local-gateway/、dsh-plugin/、desktop-ui/、knowledge/、memory-adapter/、docs/。不要求每个目录独立进程，不在本次文档提交初始化空工程。

## 6. 待验证建议

- 先审查依赖许可证、锁定可复现版本，运行社区插件原始示例及 DSH API 测试；验证直接控制会话、接管、运行中引导、精细取消、手动并发。
- 验证会话索引、自然语言切换、交接摘要、双模式筛选及旧结果隔离；算法和阈值暂不锁定。
- 固件先验证采集/播放/AEC、真实播放回执及打断，再联调本地网关。电脑麦克风和扬声器可用来并行验证软件闭环。
- 验证语音会话结束后持续监听、按需唤起、个人知识权限和知乎工具实际调用。以上不是已完成测试或团队排期。
