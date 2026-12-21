# AGENTS.md

给在本仓库工作的 AI Agent / 人类协作者。**动手前先扫一遍第 3 节的硬约束**——每条都对应一个已经踩过的真实故障；来龙去脉在 `docs` 里。

uTools 自身的 API、`plugin.json` 字段、preload 运行环境与插件机制，一律查第 6 节的内置官方技能，不要凭记忆或本机环境推断。

## 1. 这是什么

uTools 插件「音频批量处理」。React 18 + Vite 5，`preload` 是 CommonJS 桥接层，按偏好和探测结果使用系统 FFmpeg 或宿主 `utools.runFFmpeg()`。产物不携带 FFmpeg 或 FFprobe 二进制。

运行时由 uTools 决定（8.0.2：Electron 34.5.8 / **Node 20.19.1** / Chromium 132）：preload 按 Node 20 写，别用 Node 22+ 才有的 API；构建侧 Node ≥ 20.19（见 `package.json` 的 `engines`），不要拿本机版本去推断插件运行能力。

```bash
pnpm install
pnpm dev      # 5180，host 固定 127.0.0.1
pnpm build    # vite build + 构建断言 → dist/
pnpm check    # 执行 package.json 登记的 scripts/check/ 断言和冒烟测试
```

包管理器固定 **pnpm**；`dist/` 是产物，不要手改、不要提交。构建失败先读 `✗ 构建校验失败：...`，不要绕过。

## 2. 数据流

```
params.js（参数校验）→ features/（意图 → op）→ args.js（唯一参数生成处）→ queue.js（默认 2 路并行）
  → window.audioServices → argswhitelist.js（逐 token 校验）→ guard.js（路径白名单）
  → 系统 FFmpeg / utools.runFFmpeg() → output-check.js（产物检查）
```

拖入文件后的元信息读取是另一条支路：`probeMany` → `runPool` → `probe.js`，与执行队列无关，不要合并。

详见 [docs/reference/architecture.md](docs/reference/architecture.md)。

## 3. 硬约束速查

| # | 约束 | 详见 |
|---|---|---|
| 1 | 产物里不要带 ffmpeg / ffprobe | [testing](docs/reference/testing.md) |
| 2 | 禁止 `aresample=...:resampler=soxr` | [ffmpeg](docs/reference/ffmpeg.md) |
| 3 | FLAC 合并一律重编码 | [ffmpeg](docs/reference/ffmpeg.md) |
| 4 | loudnorm 第二遍必须显式 `-ar 48000` | [ffmpeg](docs/reference/ffmpeg.md) |
| 5 | 没有 ffprobe：只能解析 `ffmpeg -i` 的 stderr | [ffmpeg](docs/reference/ffmpeg.md) |
| 6 | 工具名单一来源（`tool-names` + `TOOL_DEFS`） | [features](docs/reference/features.md) |
| 7 | `registerTool` 必须在模块加载时执行 | [features](docs/reference/features.md) |
| 8 | preload 不暴露 `fs` / `path` / `child_process` | [security](docs/reference/security.md) |
| 9 | 默认永不覆盖原文件 | [ffmpeg](docs/reference/ffmpeg.md) |
| 10 | 未指定输出目录时落到源文件同级 | [ffmpeg](docs/reference/ffmpeg.md) |
| 11 | 不要注册 `onPluginOut` 去 kill ffmpeg | [architecture](docs/reference/architecture.md) |
| 12 | 队列并行 1–4、默认 2，不要放宽 | [features](docs/reference/features.md) |
| 13 | ffmpeg 选择要同时读「偏好」和「探测」 | [features](docs/reference/features.md) |
| 14 | 两条后端（系统 / 宿主）行为必须一致 | [architecture](docs/reference/architecture.md) |
| 15 | `args.js` 每个构造器必须以 output 结尾 | [ffmpeg](docs/reference/ffmpeg.md) |
| 16 | 封面与视频画面共用 Video 流（`attached_pic`） | [ffmpeg](docs/reference/ffmpeg.md) |
| 17 | 新增桥接接口一律过 `guard.assert*` | [security](docs/reference/security.md) |
| 18 | 新增 ffmpeg flag 必须登记白名单 | [security](docs/reference/security.md) |
| 19 | 删除 / 覆盖只认本次产出 | [security](docs/reference/security.md) |
| 20 | 绝对路径与用户输入不进同步库 | [config](docs/reference/config-and-storage.md) |
| 21 | 输出命名规则只在 `src/core/paths.js` | [ffmpeg](docs/reference/ffmpeg.md) |
| 21b | 扩展名数据只有 `shared/exts.json` 一份 | [ffmpeg](docs/reference/ffmpeg.md) |
| 22 | 页面不得拥有「写白名单」的接口 | [security](docs/reference/security.md) |
| 23 | 宿主 `onPluginEnter` 只能 preload 注册 | [security](docs/reference/security.md) |
| 24 | 配置只能走键表（`SYNC_SCHEMA` / `LOCAL_SCHEMA`） | [config](docs/reference/config-and-storage.md) |
| 25 | 探测缓存只加速「同路径同 mtime/size」 | [config](docs/reference/config-and-storage.md) |
| 26 | 批量 probe 必须走 `runPool`，`onOne` 每人恰好一次 | [architecture](docs/reference/architecture.md) |
| 27 | 写授权不等于可读（`grantWriteDir` / `assertReadDir`） | [security](docs/reference/security.md) |
| 28 | 本机配置版本（`LOCAL_VERSION`）与迁移边界 | [config](docs/reference/config-and-storage.md) |
| 29 | 宿主 API 只走 `lib/host` 的加载期冻结副本，不现读 `window.utools` | [security](docs/reference/security.md) |

## 4. 不要做

- ❌ 在 `features.js` 或 `features/` 里直接拼 ffmpeg 参数
- ❌ 把 `utools.registerTool` 挪进组件生命周期
- ❌ 给渲染层暴露 `fs` / `path` / 进程对象
- ❌ 默认改成覆盖原文件、或默认输出到下载目录
- ❌ 为加速而绕过并行上限或并发执行同一任务内的步骤
- ❌ 提交 `dist/`

## 5. 文档

| 文档 | 内容 |
|---|---|
| [architecture](docs/reference/architecture.md) | 数据流、模块职责、两条后端、生命周期 |
| [security](docs/reference/security.md) | 授权模型、guard API、参数白名单、审核红线 |
| [config-and-storage](docs/reference/config-and-storage.md) | 配置键表、同步/本机边界、迁移、探测缓存 |
| [features](docs/reference/features.md) | 加功能 / 加 MCP 工具、字段、并发布局 |
| [ui](docs/reference/ui.md) | 三栏骨架、主题、Select、层级、调试坑 |
| [ffmpeg](docs/reference/ffmpeg.md) | 宿主能力、不可逆参数、已知坑、命名规则 |
| [testing](docs/reference/testing.md) | 构建断言、check 脚本、验证阶梯 |
| [style](docs/reference/style.md) | 依赖、分层、注释与 JSDoc |
| [docs/README](docs/README.md) | 修复日志索引（改样式/主题前先翻） |

## 6. 内置 uTools 官方技能（`.agents/skills/`）

仓库里放了两份 uTools 官方 Agent Skill，是 uTools API、配置字段、运行机制与审核标准的**唯一事实来源**。凭记忆、第三方示例或本机 Node / Electron / Chromium 版本推断插件行为，一律无效。

| 技能 | 用途 | 什么时候读 |
|---|---|---|
| [`utools-plugin-dev`](.agents/skills/utools-plugin-dev/SKILL.md) | 开发与维护：API 参考 + 开发规范 | 改 `preload/`、`plugin.json`、任何 `utools.*` 调用、MCP tool、窗口与存储，或排查「进插件不触发」类问题 |
| [`utools-plugin-selfcheck`](.agents/skills/utools-plugin-selfcheck/SKILL.md) | 提交审核前静态自查 | 准备打包发版、被审核打回时 |

`utools-plugin-dev` 的内容分布：

- `SKILL.md`：工作流（读架构 → 查文档 → 读现有代码 → 定方案 → 改 → 自检）、`plugin.json` / preload / 存储 / 自定义窗口 / MCP 的核心规范、API 能力索引、常见需求 → 方案对照。
- `references/api-reference/*.md`：逐个 API 的签名、参数、返回值、调用时机与适用条件，覆盖 events / window / system / db / copy / input / screen / ai / features / schedule / redirect / ffmpeg / sharp / simulate / payment / ubrowser。
- `references/development/*.md`：`plugin-architecture`、`plugin-json`、`preload`、`storage`、`custom-window`、`mcp`。

使用规则：

- 动到 `utools.*` 前先读对应 `references/` 章节，按文档写 API 名、大小写、参数顺序与类型、返回值、默认值和调用时机；文档没写的不要编，文档说不支持的直接说不支持。
- 仅做增量开发：保持现有技术栈、目录与代码风格，不为单个功能迁移技术栈或扩成脚手架重建（与 §4 一致）。
- 自检按 `SKILL.md` 第 6 步执行，「构建通过」不等于「插件跑通」；没在 uTools 里实际运行过就不要写成已验证。
- 技能目录名必须与 `SKILL.md` 的 `name` 一致，改名会导致加载失效。
- `references/` 里 ffmpeg 侧「只有 `ffmpeg`、没有 `ffprobe`」的结论与 §3 第 5 条一致；但本项目侧的不可逆参数、命名规则仍以 `docs` 为准。

**冲突时的优先级**：§3 硬约束 > `references/` 文档 > `SKILL.md` 通用规范 > 临时想法。硬约束是本项目踩过的真实故障，与技能通用建议冲突（例如并行度、覆盖策略）一律按硬约束。
