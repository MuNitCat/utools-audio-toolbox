/**
 * preload 对外接口面（window.audioServices）的断言脚本。
 *
 * 目的：锁死「页面不能自己往白名单里写路径」这件事。
 * 审核标准 2.2 明确点名「授权白名单能被页面自己写入也算」违规，历史版本曾在
 * preload 暴露过 grantPaths / grantDir，等于给页面发通行证的接口。这里用三条断言兜住：
 *   1. 这两个具体名字不存在
 *   2. 任何以 grant 开头的导出都不存在（防止换个名字加回来）
 *   3. 导出键集合必须与 EXPECTED_KEYS 逐字相同（新增接口必须显式登记 → 强制 review）
 *
 * 另附「文件关联进入」的行为断言：路径由 preload 在 onPluginEnter 里授权并转发，
 * 页面只能订阅、不能授权。
 *
 * 直接 node scripts/check/api-surface.test.mjs 运行，不依赖测试框架。
 */
import assert from 'node:assert/strict'
import { TOOL_NAMES } from '../../src/core/tool-names.js'
import Module, { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)

/**
 * electron.webUtils 的打桩：本脚本跑在纯 Node 下（没有 Electron），
 * 而 pathForFile 只肯用 webUtils.getPathForFile 取路径。这里改用 Module._load 拦一次
 * 'electron'，把「File → 磁盘路径」换成读 File 上的 __testPath 标记，
 * 等价于 Electron 内部那张 File↔磁盘的映射表。只拦这一个 specifier。
 */
const origLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') {
    return { webUtils: { getPathForFile: (file) => (file && file.__testPath) || '' } }
  }
  return origLoad.call(this, request, ...rest)
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-test-'))
process.env.HOME = root
process.env.USERPROFILE = root
// 关掉 binaries 的启动预热：断言只关心接口面，不该在加载时真跑一轮 -version
process.env.AUDIO_BATCH_NO_WARMUP = '1'

const work = path.join(root, 'work')
const outside = path.join(root, 'outside')
const tempDir = path.join(root, 'tmp')
const deskDir = path.join(root, 'desk')
for (const d of [work, outside, tempDir, deskDir]) fs.mkdirSync(d, { recursive: true })

const enterFile = path.join(work, 'enter.wav')
const enterFile2 = path.join(work, 'enter2.wav')
const foreign = path.join(outside, 'foreign.wav')
for (const f of [enterFile, enterFile2, foreign]) fs.writeFileSync(f, 'x')

/** 宿主 onPluginEnter 是单槽赋值：这里用同一个槽模拟，能复现「后注册覆盖先注册」 */
let hostEnterCb = null
/** 记录 openPath 真的交给了宿主的路径（用来断言「被拒时没交给宿主」） */
const openedPaths = []
const tools = new Map()
/** 选择框的返回值：默认空（取消），用例可以临时改成某个目录 */
let nextOpenResult = () => []

global.window = {
  utools: {
    registerTool: (name, handler) => tools.set(name, handler),
    dbStorage: { getItem: () => null, setItem: () => {} },
    getPath: (name) => (name === 'desktop' ? deskDir : name === 'downloads' ? tempDir : root),
    getPluginTempPath: () => tempDir,
    onPluginEnter: (cb) => {
      hostEnterCb = cb
    },
    // 选择题走「真手势」路径：这里永远返回空，页面改写它也不该被 preload 采纳
    showOpenDialog: (opts) => nextOpenResult(opts),
    shellOpenPath: (p) => openedPaths.push(p)
  }
}

const api = require('../../preload/index.js') && global.window.audioServices
const guard = require('../../preload/lib/guard.js')

let pass = 0
const fails = []
const ok = (name, cond, detail = '') => (cond ? (pass += 1) : fails.push(`${name}${detail ? ' → ' + String(detail).slice(0, 300) : ''}`))

/** probe 的错误码：未授权是 EREAD_DENIED，授权后就算 ffmpeg 报错也不会是这个码 */
const probeCode = async (file) => {
  try {
    await api.probe(file)
    return ''
  } catch (err) {
    return (err && err.code) || (err && err.message) || 'unknown'
  }
}

/* ---------------------- 1. 接口面：页面没有写白名单的能力 ---------------------- */

ok('preload 加载', Boolean(api && api.version), 'audioServices 为空')
const { audition } = await import('../../src/core/args.js')
let blocked = false
try {
  await api.renderAudition('outside', audition({ input: foreign, start: 0, output: 'preview.wav' }))
} catch (err) {
  blocked = /未授权/.test(err.message)
}
ok('未授权文件不能试听', blocked)
ok('caps.enterFiles', Boolean(api && api.caps && api.caps.enterFiles === 1))

ok('grantPaths 不在页面上', api && typeof api.grantPaths === 'undefined', typeof (api || {}).grantPaths)
ok('grantDir 不在页面上', api && typeof api.grantDir === 'undefined', typeof (api || {}).grantDir)
// 审核意见：addFfmpegPath 允许页面直传任意路径，validatePath 会执行它读 -version
// 并把结果持久化。取路径的能力已收到 preload 的 pickFfmpeg（弹选择框）里。
ok('addFfmpegPath 不在页面上', api && typeof api.addFfmpegPath === 'undefined', typeof (api || {}).addFfmpegPath)
ok('pickFfmpeg 是函数', typeof (api || {}).pickFfmpeg === 'function')

const grantish = Object.keys(api || {}).filter((k) => /grant|allow|authorize|whitelist|permit/i.test(k))
ok('没有任何 grant/allow/authorize 类导出', grantish.length === 0, grantish.join(','))

/** 导出面快照：加接口会在这里失败，确认过没引入授权入口后再补进列表 */
const EXPECTED_KEYS = [
  'AUDIO_EXTS',
  'MEDIA_EXTS',
  'VIDEO_EXTS',
  'cancelProbe',
  'cancelTask',
  'caps',
  'checkDir',
  'chooseDir',
  'chooseFiles',
  'cleanupTemp',
  'copyText',
  'coverDataUrl',
  'exists',
  'getBinaries',
  'getBinariesAsync',
  'getConfig',
  'getDownloadsPath',
  'getHostInfo',
  'getPath',
  'isDir',
  'isRunning',
  'listMedia',
  'makeConcatList',
  'notify',
  'onEnterFiles',
  'openExternal',
  'openInFolder',
  'openPath',
  'pathForFile',
  'pickFfmpeg',
  'platform',
  'probe',
  'probeMany',
  'refreshBinaries',
  'registerAudioTool',
  'removeFfmpegPath',
  'removeFile',
  'renameFile',
  'renderAudition',
  'renderPreview',
  'run',
  'runCapture',
  'scanBinaries',
  'setConfigGuarded',
  'setFfmpegPreference',
  'tempDir',
  'version'
].sort()

// 页面替换宿主函数后，仍应通过加载期冻结的引用注册清单中的工具。
global.window.utools.registerTool = () => { throw new Error('调用了页面替换的函数') }
assert.throws(() => api.registerAudioTool('other', () => {}), /无效/)
assert.throws(() => api.registerAudioTool(TOOL_NAMES[0], null), /无效/)
await import('../../src/core/register.js')
assert.deepEqual([...tools.keys()], TOOL_NAMES)
assert.throws(() => api.registerAudioTool(TOOL_NAMES[0], () => {}), /已注册/)

const actualKeys = Object.keys(api || {}).sort()
const missing = EXPECTED_KEYS.filter((k) => !actualKeys.includes(k))
const extra = actualKeys.filter((k) => !EXPECTED_KEYS.includes(k))
ok('导出面与快照一致', missing.length === 0 && extra.length === 0, `缺少 [${missing.join(',')}] 多出 [${extra.join(',')}]`)

/* ------------------ 1b. 输出目录只写：写授权不等于可读 ------------------ */
// 审核意见：getPath('desktop') 曾把桌面同时登记为可读，页面能 listMedia 递归枚举整个桌面

const desk = api.getPath('desktop')
ok('getPath("desktop") 返回路径', desk === deskDir, String(desk))
ok('桌面被登记为可写目录', api.checkDir(desk).ok === true, JSON.stringify(api.checkDir(desk)))
fs.writeFileSync(path.join(desk, 'leak.wav'), 'x')
const deskPending = api.listMedia(desk, { recursive: true })
ok('listMedia 是异步的', deskPending && typeof deskPending.then === 'function')
const deskList = await deskPending
ok('桌面不可被枚举', Array.isArray(deskList) && deskList.length === 0, JSON.stringify(deskList))
ok('桌面里的文件不可被 probe', (await probeCode(path.join(desk, 'leak.wav'))) === 'EREAD_DENIED', await probeCode(path.join(desk, 'leak.wav')))
ok('未列入白名单的名字仍返回空串', api.getPath('home') === '' && api.getPath('documents') === '')

/* ---------- 1b2. listMedia：异步、限制递归深度 ---------- */
// 选择框返回一个目录时 grantPaths 会把它登记为可读，用来测列举本身。
const tree = path.join(root, 'tree')
const treeShallow = path.join(tree, 'a', 'near.wav')
const treeDeep = path.join(tree, 'a', 'b', 'c', 'd', 'deep.wav')
fs.mkdirSync(path.dirname(treeShallow), { recursive: true })
fs.mkdirSync(path.dirname(treeDeep), { recursive: true })
fs.writeFileSync(treeShallow, 'x')
fs.writeFileSync(treeDeep, 'x')
nextOpenResult = () => [tree]
const pickedTree = api.chooseFiles()
nextOpenResult = () => []
ok('目录经选择框成为可读', pickedTree.length === 1 && guard.assertReadDir(tree).ok === true)

const shallowOnly = await api.listMedia(tree, { recursive: true, maxDepth: 1 })
const shallowReal = fs.realpathSync(treeShallow)
const deepReal = fs.realpathSync(treeDeep)
ok(
  '深度 1 只看到第一层子目录里的文件',
  shallowOnly.includes(shallowReal) && !shallowOnly.includes(deepReal),
  JSON.stringify(shallowOnly)
)
const treeAll = await api.listMedia(tree, { recursive: true })
ok('默认深度能看到更深的文件', treeAll.includes(shallowReal) && treeAll.includes(deepReal), JSON.stringify(treeAll))
const capped = await api.listMedia(tree, { recursive: true, maxDepth: 100 })
ok('超过上限的深度被夹住后仍能看到深处文件', capped.includes(deepReal))

/* ---------- 1c. pathForFile 只认真实 File：`{path}` 对象不能当授权依据 ---------- */
// 审核意见：旧实现只要 `typeof file.path === 'string'` 就 grantPaths，
// 页面调 pathForFile({path:'/任意文件'}) 就能把任意文件登记为可读、把其父目录登记为可写。

const spoofDir = path.join(root, 'spoof')
fs.mkdirSync(spoofDir, { recursive: true })
const spoofFile = path.join(spoofDir, 'spoof.wav')
fs.writeFileSync(spoofFile, 'x')

ok('pathForFile 拒绝 {path} 对象', api.pathForFile({ path: spoofFile }) === '')
ok('字符串 / null 也不认', api.pathForFile(spoofFile) === '' && api.pathForFile(null) === '' && api.pathForFile() === '')
ok('伪造路径未获得读授权', (await probeCode(spoofFile)) === 'EREAD_DENIED', await probeCode(spoofFile))
ok('伪造路径的父目录未获得写授权', guard.assertWriteDir(spoofDir).ok === false)

// 正向：真实 File + webUtils 能给出路径时才授权（拖入 / <input type=file> 的手势路径）
if (typeof File === 'function') {
  const dragDir = path.join(root, 'drag')
  fs.mkdirSync(dragDir, { recursive: true })
  const dragFile = path.join(dragDir, 'drag.wav')
  fs.writeFileSync(dragFile, 'x')

  const dragged = new File(['x'], 'drag.wav')
  dragged.__testPath = dragFile
  ok('真实 File 能还原路径', api.pathForFile(dragged) === dragFile, String(api.pathForFile(dragged)))
  ok('真实 File 获得读授权', (await probeCode(dragFile)) !== 'EREAD_DENIED', await probeCode(dragFile))
  ok('真实 File 的父目录获得写授权', guard.assertWriteDir(dragDir).ok === true)

  // 内存里 new 出来的 File 没有磁盘路径：返回空串，且不登记任何授权
  ok('取不到路径返回空串', api.pathForFile(new File(['x'], 'memory.wav')) === '')

  // 页面给 File 挂 `path` 不算路径来源（审核报告第 1 条的原型：真 File + 任意 path）
  const pathed = new File(['x'], 'drag.wav', { lastModified: Date.now() })
  pathed.path = dragFile
  ok('webUtils 给不出路径时不看 file.path', api.pathForFile(pathed) === '', String(api.pathForFile(pathed)))
} else {
  console.log('跳过：本机 Node 没有 File 全局')
}

/* ---------- 1d. 宿主 API 冻结：页面改写 window.utools 伪造不了「用户手势」 ---------- */
// 审核意见：preload 与页面共享同一个 window，若调用时才读 window.utools.showOpenDialog，
// 页面把它换成「返回任意路径」就能让 chooseFiles / pickFfmpeg 拿到任意路径。
// lib/host 在加载期冻结函数取值，所以这里改了也没用。

const realOpen = global.window.utools.showOpenDialog
global.window.utools.showOpenDialog = () => [spoofFile]
ok('改写 showOpenDialog 后 chooseFiles 仍返回空', api.chooseFiles().length === 0)
ok('改写后 spoof 仍未获得读授权', (await probeCode(spoofFile)) === 'EREAD_DENIED')
global.window.utools.showOpenDialog = realOpen

const realGetPath = global.window.utools.getPath
global.window.utools.getPath = () => '/etc'
ok('改写 getPath 后仍返回真实桌面目录', api.getPath('desktop') === deskDir, String(api.getPath('desktop')))
global.window.utools.getPath = realGetPath

/* -------------------------- 2. 文件关联进入：授权 + 转发 -------------------------- */

ok('preload 注册了宿主进入事件', typeof hostEnterCb === 'function')

// 事件先于页面订阅：preload 必须自己授权，并把路径暂存
if (typeof hostEnterCb === 'function') hostEnterCb({ code: 'utools-audio-toolbox', type: 'files', payload: [{ isFile: true, path: enterFile }] })
ok('未订阅时也已完成授权', (await probeCode(enterFile)) !== 'EREAD_DENIED')

// addPaths 的第一步就是 probeMany，denied 标记是界面报「未授权」的来源
const manyOk = await api.probeMany([enterFile])
ok('probeMany 未标记 denied', manyOk[0] && manyOk[0].denied !== true, JSON.stringify(manyOk[0] && manyOk[0].error))

const got = []
const off = api.onEnterFiles((paths) => got.push(paths))
ok('订阅时补发暂存的路径', got.length === 1 && got[0][0] === enterFile, JSON.stringify(got))

// 事件晚于订阅：直接转发，不重复补发
if (typeof hostEnterCb === 'function') hostEnterCb({ code: 'utools-audio-toolbox', type: 'files', payload: [{ isFile: false, path: enterFile2 }] })
ok('订阅后实时收到', got.length === 2 && got[1][0] === enterFile2, JSON.stringify(got))
ok('第二次进入的路径已授权', (await probeCode(enterFile2)) !== 'EREAD_DENIED')

// 文本类 payload 不能当授权依据（否则输入框里随手贴个路径就成了通行证）
if (typeof hostEnterCb === 'function') hostEnterCb({ code: 'utools-audio-toolbox', type: 'text', payload: foreign })
ok('text payload 不授权', (await probeCode(foreign)) === 'EREAD_DENIED', await probeCode(foreign))

const manyDenied = await api.probeMany([foreign])
ok('probeMany 对未授权路径标记 denied', manyDenied[0] && manyDenied[0].denied === true, JSON.stringify(manyDenied[0]))

/* ---------------------- 2b. 批量探测的契约（并发改造后不能变） ---------------------- */

// MCP 的 mcp.js 依赖 `infos[i]` 与入参对齐，结果必须同序等长
// 注意：授权路径会经 guard 解析成 realpath（macOS 的 /var → /private/var），比对要用同一形态
const enterReal = fs.realpathSync(enterFile)
const orderedA = await api.probeMany([foreign, enterFile])
ok(
  'probeMany 同序等长（未授权在前）',
  orderedA.length === 2 && orderedA[0].path === foreign && orderedA[1].path === enterReal,
  JSON.stringify(orderedA.map((o) => o.path))
)

const orderedB = await api.probeMany([enterFile, foreign])
ok(
  'probeMany 同序等长（未授权在后）',
  orderedB.length === 2 && orderedB[0].path === enterReal && orderedB[1].path === foreign,
  JSON.stringify(orderedB.map((o) => o.path))
)

// 第 2 参传对象时视为 options：mcp.js 只传数组，新签名不能把这类调用搞崩
const withJob = await api.probeMany([enterFile], { jobId: 'surfacetest1' })
ok('probeMany(files, {jobId}) 兼容', Array.isArray(withJob) && withJob.length === 1 && withJob[0].path === enterReal)

// 取消入口只认 jobId：未知 id、路径、对象一律 false，不能借它做别的事
ok('caps.probeCancel', Boolean(api.caps && api.caps.probeCancel === 1))
ok('cancelProbe 是函数', typeof api.cancelProbe === 'function')
ok('cancelProbe 对未知 jobId 返回 false', api.cancelProbe('nope') === false)
ok('cancelProbe 拒绝路径形态与对象', api.cancelProbe('../etc/passwd') === false && api.cancelProbe({ jobId: 'x' }) === false)

// 取消订阅后不再收到，但授权仍然有效（授权与订阅解耦）
off()
if (typeof hostEnterCb === 'function') hostEnterCb({ code: 'utools-audio-toolbox', type: 'files', payload: [{ path: path.join(work, 'third.wav') }] })
ok('退订后不再回调', got.length === 2, String(got.length))

/* ---------- 2b2. enter payload 只换到「媒体文件可读」，目录与写权限都不给 ---------- */
// 宿主把派发器挂在页面也摸得到的 utools.__event__ 上，页面能伪造「带文件进入」。
// 插件侧证明不了来源，所以这条链路只放行 plugin.json 声明过的真实媒体文件，且只给读。
const secretTxt = path.join(work, 'secret.txt')
fs.writeFileSync(secretTxt, 'x')
if (typeof hostEnterCb === 'function') hostEnterCb({ code: 'utools-audio-toolbox', type: 'files', payload: [{ isFile: true, path: secretTxt }] })
ok('伪造 enter 也拿不到非媒体文件', guard.assertReadFile(secretTxt).ok === false)

// 审核报告第 2 条原型：payload 里塞一个已存在的目录，旧实现给「可读 + 可写」
const enterDir = path.join(root, 'enter-dir')
fs.mkdirSync(enterDir, { recursive: true })
if (typeof hostEnterCb === 'function') hostEnterCb({ code: 'utools-audio-toolbox', type: 'over', payload: [{ isFile: false, path: enterDir }] })
ok('enter 不再授权目录（不可枚举）', guard.assertReadDir(enterDir).ok === false)
ok('enter 不再授权目录（不可写）', guard.assertWriteDir(enterDir).ok === false)

// 媒体文件可以进读白名单，但**不**顺带放开父目录：输出目录只由 chooseDir / showOpenDialog 授权
const enterSrcDir = path.join(root, 'enter-src')
fs.mkdirSync(enterSrcDir, { recursive: true })
const enterSrc = path.join(enterSrcDir, 'clip.mp4')
fs.writeFileSync(enterSrc, 'x')
if (typeof hostEnterCb === 'function') hostEnterCb({ code: 'utools-audio-toolbox', type: 'files', payload: [{ isFile: true, path: enterSrc }] })
ok('媒体文件经 enter 可读', guard.assertReadFile(enterSrc).ok === true)
ok('媒体文件的父目录没有获得写授权', guard.assertWriteDir(enterSrcDir).ok === false)

// 符号链接绕过：名字是 .mp3，真实目标是私有文件 → 拒绝（扩展名要按 realpath 判）
const linkDir = path.join(root, 'enter-link')
fs.mkdirSync(linkDir, { recursive: true })
const linkTarget = path.join(linkDir, 'no-ext-secret')
fs.writeFileSync(linkTarget, 'x')
const linkPath = path.join(linkDir, 'cover.mp3')
let linkMade = false
try {
  fs.symlinkSync(linkTarget, linkPath)
  linkMade = true
} catch (_) {}
if (linkMade && typeof hostEnterCb === 'function') {
  hostEnterCb({ code: 'utools-audio-toolbox', type: 'files', payload: [{ path: linkPath }] })
  ok('符号链接改名绕不过扩展名校验', guard.assertReadFile(linkTarget).ok === false && guard.assertReadFile(linkPath).ok === false)
}

const ghostPath = path.join(work, 'never-created.wav')
if (typeof hostEnterCb === 'function') hostEnterCb({ code: 'utools-audio-toolbox', type: 'files', payload: [{ path: ghostPath }] })
ok('不存在的路径不会被授权', guard.assertReadFile(ghostPath).ok === false)

/* ---------- 2c. openPath 只放行媒体扩展名：别把「打开」变成「执行」 ---------- */
// 拖入过目录后，目录里的任意文件都能过 assertOpen；macOS 上打开 .command 就是执行它。
// 用选择框授权（enter 事件已经不放行非媒体文件了），模拟用户自己在对话框里挑了个脚本
const scriptFile = path.join(work, 'evil.command')
fs.writeFileSync(scriptFile, 'echo hi')
nextOpenResult = () => [scriptFile]
const pickedScript = api.chooseFiles()
nextOpenResult = () => []

ok('脚本经选择框进了读白名单（前置条件）', pickedScript.length === 1 && guard.assertReadFile(scriptFile).ok === true)
ok('openPath 拒绝脚本文件', api.openPath(scriptFile) === false)
ok('被拒时没有交给宿主', !openedPaths.includes(fs.realpathSync(scriptFile)))
const openedMedia = api.openPath(enterFile)
ok('openPath 放行媒体文件', openedMedia === true, String(openedMedia))
ok('媒体文件确实交给了宿主', openedPaths.includes(fs.realpathSync(enterFile)), JSON.stringify(openedPaths))

/* ---------- 2d. cleanupTemp 的年龄参数夹到 [1 分钟, 30 天] ---------- */
// 页面能直接传这个参数：0 / 负数等于「把正在用的 concat 列表和预览图全删了」
const keepFile = path.join(tempDir, 'utools-audio-toolbox-keep.wav')
fs.writeFileSync(keepFile, 'x')
ok('cleanupTemp(0) 不会清空临时目录', api.cleanupTemp(0) === 0 && fs.existsSync(keepFile))
ok('cleanupTemp(-1) 不会清空临时目录', api.cleanupTemp(-1) === 0 && fs.existsSync(keepFile))

/* ---------- 2e. outputDir 只能来自选择框，不能被「拖过文件的目录」固化 ---------- */
// guard.assertWriteDir 认所有写目录，其中还有「被拖入文件的父目录」。
// 用它当 setConfigGuarded 的判据，等于页面能把这种目录固化成下个会话的白名单。
ok('前置条件：源文件父目录已是写目录', guard.assertWriteDir(work).ok === true)
// theme 走同步库，本脚本的 dbStorage 是空实现，写不进去；用本机键 artistHistory 证明「同一次的其他字段还在」
const droppedDir = api.setConfigGuarded({ outputDir: work, artistHistory: ['Ada'] })
ok(
  '拖入文件的父目录不能持久化为 outputDir',
  droppedDir.outputDir === '' && api.getConfig().outputDir === '',
  JSON.stringify(api.getConfig().outputDir)
)
ok(
  '被丢弃的 outputDir 记在 rejected 里',
  Array.isArray(droppedDir.rejected) && droppedDir.rejected.length === 1 && droppedDir.rejected[0] === 'outputDir',
  JSON.stringify(droppedDir.rejected)
)
ok(
  'rejected 不进配置，同一次的其他字段仍然保存',
  api.getConfig().rejected === undefined && Array.isArray(api.getConfig().artistHistory) && api.getConfig().artistHistory[0] === 'Ada',
  JSON.stringify(api.getConfig())
)

const outPick = path.join(root, 'out-pick')
fs.mkdirSync(outPick, { recursive: true })
nextOpenResult = () => [outPick]
const chosenDir = api.chooseDir('选输出目录')
nextOpenResult = () => []
ok('chooseDir 返回选择框里的目录', chosenDir === outPick, String(chosenDir))
const savedDir = api.setConfigGuarded({ outputDir: outPick })
ok('选择框挑过的目录可以持久化', savedDir.outputDir === outPick, JSON.stringify(api.getConfig().outputDir))
ok('合法写入不带 rejected', savedDir.rejected === undefined)
const clearedDir = api.setConfigGuarded({ outputDir: '' })
ok('空串可以清掉自定义目录', clearedDir.outputDir === '' && clearedDir.rejected === undefined, JSON.stringify(clearedDir.outputDir))

/* --------------------------- 3. 页面不能反向写白名单 --------------------------- */

// 页面能调的接口里没有任何一个能让 outside 变成可写目录
ok('outside 目录不可写', !guard.assertWriteDir(outside).ok)
const writeMethods = Object.keys(api || {}).filter((k) => typeof api[k] === 'function')
ok('接口面里没有能授权 outside 的入口', writeMethods.every((k) => k !== 'grantPaths' && k !== 'grantDir'), writeMethods.join(','))

fs.rmSync(root, { recursive: true, force: true })

console.log(`\n通过 ${pass} 项`)
if (fails.length) {
  console.log(`失败 ${fails.length} 项：`)
  for (const f of fails) console.log('  ✗', f)
  process.exit(1)
}
console.log('✓ preload 接口面检查通过')
