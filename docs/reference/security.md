# 安全模型（审核红线）

插件被审核的标准是「**只允许操作经用户选择 / 拖入得到的路径**」。这份文档说明代码里怎么落地，以及哪些地方一改就会重现历史问题。

## 1. 授权只发生在用户手势里

页面**没有**任何写白名单的接口（`grantPaths` / `grantDir` 不在 `window.audioServices` 上，`scripts/check/api-surface.test.mjs` 会断言导出面与快照逐字相同）。

授权来源只有五处，全在 preload 内部：

| 来源 | 触发方式 | 授权范围 |
|---|---|---|
| `pathForFile(file)` | 拖入 / `<input type=file>` | 该文件可读 + 其父目录可写（「输出到源文件同级」的依据）；**只认真实 `File`**，路径**只能**来自 `webUtils.getPathForFile`（详见 1b） |
| `chooseFiles()` | 系统文件选择框 | 同上，逐个文件 |
| `chooseDir()` | 选输出目录 | 目录**只写** |
| `getPath('desktop' \| 'downloads')` | 页面调用（仅这两个名字） | 目录**只写** |
| 宿主 `onPluginEnter` 的 files/over payload | 文件关联、拖到主输入框 | **只读**，且只认 plugin.json 声明过的媒体文件；不给目录、不给父目录写（详见 1c） |

`getPath` 只接受 `desktop` / `downloads`；`home`、`documents`、`userData`、`appData`、`exe` 等名字一律返回空字符串，**不返回路径也不授权**。

ffmpeg 可执行文件是另一类「能被执行的路径」，规则同上：唯一入口是 `pickFfmpeg()`（preload 自己弹文件选择框，校验后加入候选并持久化）。`setFfmpegPreference({mode:'custom'})` 只接受 **scan 扫到的候选**或**本次选择过的路径**（`binaries.isTrustedBin`），页面塞不进新路径——因为 `validatePath` 会先执行目标文件的 `-version`，放任页面指定路径等于允许执行任意可执行文件。

旧版本写下的路径同样不作数：本机配置 `LOCAL_VERSION` 升到 3 后，`ffmpegPath` / `ffmpegMode` / `ffmpegExtras` 在版本升级时一律丢弃（与 `outputDir` 同一条理由——来源无法证明），同步库里的这三个键也不再迁移。

## 1b. 宿主 API 只走冻结副本（`preload/lib/host.js`）

preload 与页面共享同一个 window，`window.utools.showOpenDialog` 页面当然也改得到。只要 preload 在**调用时**才读属性，页面把它换成「返回任意路径」的假实现，`chooseFiles` / `chooseDir` / `pickFfmpeg` 拿到的就全是页面指定的路径——白名单又变成「页面可自行扩权」。

所以 `lib/host.js` 在**模块加载时**（preload 先于页面脚本执行）把要用的函数 `bind` 后存下来，`index.js` / `fsx.js` / `ffmpeg.js` / `config.js` 一律只用这份副本，谁都不许再写 `window.utools.xxx`。`dbStorage` 同样按方法冻结。`pathForFile` 不经宿主（走 `webUtils.getPathForFile`）。

代价与约定：**测试要模拟用户手势，必须先装 `global.window` 再 require preload 模块**，加载之后再改 `window.utools` 不会生效（`probe.test.mjs` 的注释里写了这条）。

### 拖入路径只有一条通道：`webUtils.getPathForFile`

`webUtils.getPathForFile(file)`（Electron ≥ 32，uTools 8.x 具备）走宿主内部那张「File 实例 ↔ 磁盘路径」映射表，页面伪造不出来。流程固定为：

1. `isRealFile(file)`（`instanceof File`，跨 realm 退回 `[object File]` 标记）；
2. `webUtils.getPathForFile(file)`；
3. 取到路径才 `grantPaths`，否则返回空串**且不登记任何授权**。

`file.path` **一律不看**，也不再拿磁盘元信息（名字 / size / mtime）给它兜底。历史上那套兜底被审核打回两次，原因是它必然有可绕过的分支：

```js
// 旧实现的绕过（doc/review-list.md 第 1 条）
const f = new File([], 'Documents')          // 是真 File
f.path = '/Users/xxx/Documents'              // 页面挂上的目录
Object.defineProperty(f, 'lastModified', { value: undefined })
// → Number(undefined) 是 NaN，mtime 校验整段跳过；
// → 目录分支不比对 size，只比 basename 就 return true；
// → grantPaths 把整个目录登记成可读 + 可写。
```

代价与约定：宿主若没有 `webUtils`（uTools 7.x / Electron 22），拖入直接失效（返回空串）。**这是有意接受的代价**——宁可让拖入不可用，也不让页面自己指定路径。回归防线：`scripts/check/path-for-file.test.mjs`（含 `--no-web-utils` 子场景，锁住「没有 webUtils 也不退回 `file.path`」）。

## 1c. 「带文件进入」payload 的信任边界（未根治，但已降权到只读）

uTools 把 `onPluginEnter` 实现成单槽赋值：`utools.onPluginEnter(cb)` 会写进
`window.utools.__event__.onPluginEnter`。这个对象**页面脚本同样拿得到**（开发期在 DevTools 里
`typeof window.utools.__event__` 是 `'object'`；上架后控制台打不开，但页面里跑的 JS 不受影响），
所以页面可以自己调一次派发器，伪造「用户带着文件进入插件」：

```js
window.utools.__event__.onPluginEnter({ type: 'files', payload: [{ path: '/Users/xxx' }] })
```

插件侧**无法证明调用者是宿主**（payload 的每个字段都能伪造，注册权已经用冻结副本保住，但派发器是宿主的），
所以这条链路只保留「打开媒体文件」所需的最小权限，两重限制缺一不可：

| 限制 | 实现 | 挡住的攻击 |
|---|---|---|
| 只认媒体文件 | `isEnterGrantable()`：`fileExtOf` 在 `MEDIA_EXT_SET` 内 + `realpath` 后 `statSync().isFile()` + 真实目标自身也是媒体扩展名 | 目录（可 `listMedia` 递归枚举整个树）、`.txt` / `.command`、`song.mp3 -> ~/.ssh/id_rsa` 这类符号链接改名 |
| 只给读 | `guard.grantPaths(list, { write: false })` | 伪造事件换到父目录写权限 → 页面可在任意目录落文件 |

`MEDIA_EXT_SET` 的数据就是 `shared/exts.json`，而 `scripts/build-plugin.mjs` 逐条比对
`plugin.json` 的 `cmds[type=files].extensions` 与它，所以「`MEDIA_EXT_SET` 内」等价于「plugin.json 声明范围内」。

**输出目录只由 `chooseDir` / `showOpenDialog` 授权**：进入事件不再给父目录写权限，所以「文件关联进来 + 输出位置＝与源文件同目录」这条默认组合拿不到写权限，用户需要先在设置里选一次输出目录（或改用下载 / 桌面）。这是审核要求换来的行为变化，不要为了「顺手」把写权限加回来。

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
| `grantPaths(paths, {write:false})` | 只读版：文件只进 `readFiles`、目录只进 `readDirs`，**不**碰 `writeDirs`。「带文件进入」用它 |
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
2. `setConfig({outputDir})` 给下个会话发写通行证 → `setConfigGuarded` 只放行**本次选择框挑过**的目录（`pickedOutputDirs`）或与已存值一致；不要用 `assertWriteDir` 当判据，它连「被拖入文件的父目录」都认。被丢掉的字段记在返回值的 `rejected`（不入库），界面要提示重新选择，不要只看合并后的配置
3. 任意文本写临时目录 + concat 列表未校验 → 改为 `makeConcatList(paths)`，列表条目逐条 `assertReadFile`
