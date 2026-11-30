# 安全模型（审核红线）

插件被审核的标准是「**只允许操作经用户选择 / 拖入得到的路径**」。这份文档说明代码里怎么落地，以及哪些地方一改就会重现历史问题。

## 1. 授权只发生在用户手势里

页面**没有**任何写白名单的接口（`grantPaths` / `grantDir` 不在 `window.audioServices` 上，`scripts/check/api-surface.test.mjs` 会断言导出面与快照逐字相同）。

授权来源只有五处，全在 preload 内部：

| 来源 | 触发方式 | 授权范围 |
|---|---|---|
| `pathForFile(file)` | 拖入 / `<input type=file>` | 该文件可读 + 其父目录可写（「输出到源文件同级」的依据）；**只认真实 `File`**，路径优先从 `webUtils.getPathForFile` 取（详见 1b） |
| `chooseFiles()` | 系统文件选择框 | 同上，逐个文件 |
| `chooseDir()` | 选输出目录 | 目录**只写** |
| `getPath('desktop' \| 'downloads')` | 页面调用（仅这两个名字） | 目录**只写** |
| 宿主 `onPluginEnter` 的 files/over payload | 文件关联、拖到主输入框 | 同 `pathForFile` |

`getPath` 只接受 `desktop` / `downloads`；`home`、`documents`、`userData`、`appData`、`exe` 等名字一律返回空字符串，**不返回路径也不授权**。

ffmpeg 可执行文件是另一类「能被执行的路径」，规则同上：唯一入口是 `pickFfmpeg()`（preload 自己弹文件选择框，校验后加入候选并持久化）。`setFfmpegPreference({mode:'custom'})` 只接受 **scan 扫到的候选**或**本次选择过的路径**（`binaries.isTrustedBin`），页面塞不进新路径——因为 `validatePath` 会先执行目标文件的 `-version`，放任页面指定路径等于允许执行任意可执行文件。

旧版本写下的路径同样不作数：本机配置 `LOCAL_VERSION` 升到 3 后，`ffmpegPath` / `ffmpegMode` / `ffmpegExtras` 在版本升级时一律丢弃（与 `outputDir` 同一条理由——来源无法证明），同步库里的这三个键也不再迁移。

## 1b. 宿主 API 只走冻结副本（`preload/lib/host.js`）

preload 与页面共享同一个 window，`window.utools.showOpenDialog` 页面当然也改得到。只要 preload 在**调用时**才读属性，页面把它换成「返回任意路径」的假实现，`chooseFiles` / `chooseDir` / `pickFfmpeg` 拿到的就全是页面指定的路径——白名单又变成「页面可自行扩权」。

所以 `lib/host.js` 在**模块加载时**（preload 先于页面脚本执行）把要用的函数 `bind` 后存下来，`index.js` / `fsx.js` / `ffmpeg.js` / `config.js` 一律只用这份副本，谁都不许再写 `window.utools.xxx`。`dbStorage` 同样按方法冻结。`pathForFile` 不经宿主（走 `webUtils.getPathForFile`）。

代价与约定：**测试要模拟用户手势，必须先装 `global.window` 再 require preload 模块**，加载之后再改 `window.utools` 不会生效（`probe.test.mjs` 的注释里写了这条）。

### 宿主版本决定拖入路径怎么取

`webUtils.getPathForFile` 是 **Electron ≥ 32** 才有的能力。两条通道，按宿主能力切换：

| 宿主 | 取路径 | 校验 |
| --- | --- | --- |
| uTools 8.x（Electron 34） | 优先 `webUtils.getPathForFile(file)` | 先过 `isRealFile`，取到才授权 |
| 取不到时（7.x 无此能力；8.x 宿主重包装过 File） | `file.path` | 必须先过 `fileMatchesDisk`：文件名 + 字节数 + mtime（±3s）与磁盘一致 |

`webUtils` **给不出路径才**退回 `file.path`，不是「有 webUtils 就不用管」——uTools 8.0.2 自己的插件商店界面仍在读 `dataTransfer.files[n].path`，说明拖入对象可能被宿主重包装过（Electron 32+ 已删原生 `File.path`）。只看 webUtils 会让这种宿主上的拖入全部失效。

为什么 7.x 不能只用 `webUtils`：**它不存在**，写了等于拖入功能全挂（实测 uTools 7.8.0 / Electron 22.3.27，`Electron Framework` 里 `getPathForFile` 符号数为 0；uTools 自己的插件商店界面也是读 `dataTransfer.files[n].path`）。

为什么 7.x 也不能无条件信 `file.path`：页面可以 `new File([...], 'x')` 造一个真 File 再挂 `path`。`fileMatchesDisk` 要求名字、字节数、mtime 三项同时对上——页面读不到磁盘，凑不出这组（mtime 猜不中）。有 `webUtils` 时**绝不**看 `file.path`，否则等于把口子开回来。回归防线：`path-for-file.test.mjs`。

## 1c. 「带文件进入」payload 的信任边界（未根治）

uTools 把 `onPluginEnter` 实现成单槽赋值：`utools.onPluginEnter(cb)` 会写进
`window.utools.__event__.onPluginEnter`。这个对象**页面脚本同样拿得到**（开发期在 DevTools 里
`typeof window.utools.__event__` 是 `'object'`；上架后控制台打不开，但页面里跑的 JS 不受影响），
所以页面可以自己调一次派发器，伪造「用户带着文件进入插件」：

```js
window.utools.__event__.onPluginEnter({ type: 'files', payload: [{ path: '/任意文件' }] })
```

插件侧**无法证明调用者是宿主**（payload 的每个字段都能伪造，注册权已经用冻结副本保住，但派发器是宿主的），
只能降权：`isEnterGrantable()` 只放行「真实存在的目录」与「扩展名在 `shared/exts.json` 里的真实文件」，
其余路径丢弃并打日志。这样伪造事件最多换到「媒体文件可读 + 其父目录可写」，换不到任意文件。

要根治只能靠宿主：派发通道不出现在页面可访问的对象上。已记录为宿主侧问题。

## 2. guard 的读写是分开的

```js
readFiles   // 用户选中的单个文件
readDirs    // 用户选中的目录（可枚举、可读其中的文件）
writeDirs   // 只能往里写
produced    // 本次会话的产出
```

| API | 语义 |
|---|---|
| `grantPaths(paths)` | 文件：`readFiles` + 父目录 `writeDirs`；目录：`readDirs` + `writeDirs` |
| `grantDir(dir)` | 读 + 写。**只给用户手势选中的目录** |
| `grantWriteDir(dir)` | 只写。输出位置一律用它 |
| `noteProduced(file)` | 登记本次产出（必须在执行**前**调用，失败/取消时半成品才删得掉） |
| `assertReadFile` | `readFiles` / `produced` / 临时文件 / **父目录在 `readDirs`** |
| `assertReadDir` | `readDirs` / 临时文件。**不看 `writeDirs`** |
| `assertWriteDir` / `assertWriteTarget` | 只认 `writeDirs`；目标已存在时只放行 produced / 临时文件（即便 `overwrite=true`） |
| `assertDelete` | 只放行 `produced` 与插件临时目录 |
| `assertRename` | 源必须是 produced / 临时文件，目标走 `assertWriteTarget` 且不允许已存在 |
| `assertProbe` | 只探测 `writeDirs` 下的存在性（前端做 `(1)(2)` 重名检测） |
| `assertOpen` | 打开文件/文件夹：已授权读、已产出、临时文件、已授权的目录 |

**写授权不等于可读**：`assertReadDir` 一旦重新认 `writeDirs`，页面调一次 `getPath('desktop')` 就能 `listMedia` 递归枚举整个桌面（这是被审核点名的原始问题）。

## 3. 参数白名单

`preload/lib/argswhitelist.js` 默认拒绝一切未登记 flag。

- `-i`：拒绝协议前缀（`http:` / `file:` 等）、相对路径、`-` 开头；每个输入必须过 `assertReadFile`，最多 32 个
- `-af`：只认 `FILTERS` 里的 18 个滤镜，且字符集先挡 `/` `'` 等（防 `movie=` 读文件）
- `-lavfi`：只认频谱 / 波形两条整串模板
- `-filter_complex`：只认 `amix` 与 `concat` 两条整串模板
- `-f concat`：必须紧跟 `-safe 0 -i <插件临时目录里的 .txt>`，并逐条解析 `file '...'` 后各自 `assertReadFile`（上限 200 条）
- 路径型参数（`-attach` / `-passlogfile` / `-filter_complex_script` / `-dump_attachment`）**根本没有登记**，不要加
- 输出：必须是绝对路径，走 `assertWriteTarget`

加 flag 时：在 `buildSpec` 登记值规则，然后跑 `node scripts/check/features-args.test.mjs`（17 个功能的真实参数会全过一遍）。

## 4. 删除与覆盖

- 删除只认 `produced` 与插件临时目录（临时目录里也只删 `utools-audio-toolbox-` 前缀的文件）
- 覆盖只放宽到 `produced`，**不会**放宽到任意已存在文件
- `ffmpeg.run` 在 spawn 之前就 `noteProduced(output)`，异常/取消时半成品删得掉

## 5. preload 的能力面

- 不暴露 `fs` / `path` / `child_process` 裸对象，也不把进程对象交出去
- 不提供「读写任意路径 / 执行任意命令 / 请求任意 URL」的通用函数
- 新增接受路径的接口，必须调用 `assertReadFile / assertWriteDir / assertWriteTarget / assertDelete` 之一（`writeBase64`、`ensureDir`、`size` 就是按这条删掉的）
- 任何会被拼进进程 id 的字符串（`renderPreview` 的 `token`）先夹到 `^[A-Za-z0-9_-]{1,40}$`，否则 `cancelTask` 的 id 正则不认，任务就取消不掉
- 对外只开 `openExternal`（https + 6 个白名单主机）、`copyText`（只写不读）、`notify`
- `openPath` / `openInFolder` 只认 `assertOpen` 放行的路径，且 `openPath` 还要过**媒体扩展名白名单**（`MEDIA_EXT_SET`，数据来自 `shared/exts.json`）：目录里的任意文件都能过 `assertOpen`，而 macOS 上「用默认程序打开」一个 `.command` / `.sh` 等于执行它
- `cleanupTemp(maxAgeMs)` 的年龄参数由页面传入，`fsx` 里夹到 **[1 分钟, 30 天]**（非有限值回落 24h）：否则传 `0` / 负数就等于「把正在用的 concat 列表和预览图全删了」

## 6. 宿主事件单槽

`utools.onPluginEnter` 是单槽赋值（后注册覆盖先注册）。监听权归 preload（`handlePluginEnter`），页面用 `audioServices.onEnterFiles(cb)` 订阅。不要在 `App.jsx` 里再调，否则把授权回调顶掉，表现为「文件关联进来列表是空的」。

## 7. 提交前自查

```bash
# 官方自检 skill 在 .agents/skills/utools-plugin-selfcheck/SKILL.md
# 按它的流程对 dist/ 静态检查：产物卫生、preload 明文性、能力面、网络/剪贴板、同步库、logo
```

历史被拒的三类问题（都已有回归断言）：

1. `getPath` 扩权到家目录 / 文档 / 图片 → 现在只允许 desktop、downloads，且只写
2. `setConfig({outputDir})` 给下个会话发写通行证 → `setConfigGuarded` 只放行**本次选择框挑过**的目录（`pickedOutputDirs`）或与已存值一致；不要用 `assertWriteDir` 当判据，它连「被拖入文件的父目录」都认
3. 任意文本写临时目录 + concat 列表未校验 → 改为 `makeConcatList(paths)`，列表条目逐条 `assertReadFile`
