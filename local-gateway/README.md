# 小七本地语音网关（第一批基础代码）

状态：MOSS 协议基础与握手逻辑，尚不是可运行的实时网关。遵循项目 V1.1；不冻结跨模块协议或进程边界。

## 开发环境

推荐 Node.js 22 LTS（至少 22.19.0，与社区插件的最低要求一致）。在本目录运行：

```sh
npm install
npm test
```

`npm test` 编译 TypeScript 并运行离线单元测试，不连接 MOSS，不消耗额度。首次依赖安装后应生成并审查 package-lock.json；当前未能访问 npm registry，尚未生成锁文件。

API Key 只由未来本地服务从环境变量读取。`.env.example` 是空密钥示例，不自动加载；不得将真实密钥写入源码、Git、固件、前端或日志。

## 已有实现

- `src/moss/protocol.ts`：连接 URL、鉴权配置、会话请求、事件解析及音频片段标识；默认 PCM 参数依据官方文档。
- `src/moss/handshake.ts`：单连接初始化握手，等待 session_attached 和可选 session.updated 成功后才允许生成 mic_state 请求；拒绝非预期会话配置。
- `test/protocol.test.mjs`：正常流程、非法事件、缺失密钥、配置失败、顺序及状态检查。

初始协议代码由小七自主编写，未复制社区插件源码。默认 session 记忆范围、none 委派仅用于基础阶段，不是最终业务选型；可显式请求 client 委派。实际连接应在同一用户和选项下按官方规范恢复会话。

## 未实现与验证边界

尚无实际 WebSocket 传输、连接超时及自动重连、音频收发、播放器、播放回执、设备服务、DSH 工具或正式记忆策略。握手类只处理初始化阶段，不承担后续运行期配置或任务状态。后续不得将收到音频与实际播放等同，也不得将语音中断等同于取消工作。

官方依据（2026-12-02）：[实时对话场景指南](https://platform.moss.cn/docs/scenarios/moss-live/)、[实时接口参考](https://platform.moss.cn/docs/reference/moss-live/)；项目依据：[V1.1](../docs/PRODUCT_ARCHITECTURE_V1.1.md)、[复用调研](../docs/research/08-open-source-reuse-and-plugin-gaps.md)。

本批本地离线测试使用环境自带 Node.js 22.16.0 和 TypeScript 5.8.3，10 项通过；未在目标 Node.js 版本、全新依赖安装或真实 MOSS 连接上验证。
