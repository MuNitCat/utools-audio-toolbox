'use strict'

/**
 * preload 桥接层：唯一出口 window.audioServices
 * 原则：只暴露编排级接口，不暴露 fs / path / child_process 裸对象，
 *      也不把 ffmpeg 进程对象交给渲染层。
 *
 * 安全边界（对应市场审核意见）：
 * - 所有接受路径的方法先过 guard（会话级白名单：只认用户选择 / 拖入 / 文件关联得到的路径）
 * - 宿主 API 一律走 lib/host 的加载期冻结副本：页面改 window.utools.* 伪造不了「用户手势」
 * - 拖入的 File 只认 webUtils.getPathForFile 还原出的路径，页面无法用 {path} 自行扩权
 * - 「带文件进入」的 payload 可被页面伪造，所以只放行媒体文件、只给读，不放目录也不给写
 * - 写权限只来自 chooseDir / showOpenDialog 与 getPath 的两个输出位置
 * - run / runCapture 的参数先过 argswhitelist（默认拒绝未登记 flag）
 * - 删除与覆盖只允许「本次会话产出」与插件临时目录
 * - 打开外链只允许 ffmpeg 下载相关站点
 */

const { probe } = require('./lib/probe')
const { runPool } = require('./lib/pool')
const fpm = require('./lib/ffmpeg')
const binaries = require('./lib/binaries')
const previewer = require('./lib/previewer')
const fsx = require('./lib/fsx')
const exts = require('./lib/exts')
const guard = require('./lib/guard')
const fs = require('node:fs')
const path = require('node:path')
const host = require('./lib/host')
const { getConfig, setConfig } = require('./lib/config')

const VERSION = '1.5.0'

/** 允许 openExternal 打开的站点（与设置页硬编码的三个下载地址对应） */
const EXTERNAL_HOSTS = new Set(['evermeet.cx', 'www.evermeet.cx', 'gyan.dev', 'www.gyan.dev', 'ffmpeg.org', 'www.ffmpeg.org'])
/** getPath 允许的约定名：只有作为输出默认位置的两个目录，其余系统目录一律不提供 */
const PATH_NAMES = new Set(['desktop', 'downloads'])
/**
 * openPath 允许交给系统默认程序打开的扩展名（只放媒体）。
 * 授权目录里的任意文件都能过 assertOpen，而 macOS 上「打开」一个 .command / .sh
 * 等于在终端里执行它 —— 所以这里必须再收一道扩展名白名单。
 */
const MEDIA_EXT_SET = new Set(exts.MEDIA_EXTS.map((e) => String(e).toLowerCase()))
/**
 * 本次会话里用户**通过选择框挑过**的输出目录。
 * 只有这个集合里的目录才允许被持久化成 outputDir（见 setConfigGuarded）：
 * `guard.assertWriteDir` 认的是所有写目录，还包括「被拖入文件的父目录」，
 * 用它当判据等于允许页面把「曾经拖过一个文件的目录」固化成下个会话的白名单。
 */
const pickedOutputDirs = new Set()
/** 「带文件进入」一次最多处理的条目数（拖几百个文件足够，挡住伪造的超长数组） */
const MAX_ENTER_ITEMS = 500

/**
 * @param {string} target 路径
 * @returns {string} 小写扩展名（不含点）；没有扩展名时空字符串
 */
function fileExtOf(target) {
  const base = String(target || '').split(/[\\/]/).pop() || ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/**
 * @param {string} name getPath 的约定名
 * @returns {string} 系统目录；不可用时空字符串
 */
function safeGetPath(name) {
  if (!host.getPath) return ''
  try {
    return host.getPath(name) || ''
  } catch (_) {
    return ''
  }
}

/**
 * 渲染层传进来的是不是真实 File（拖入 / `<input type=file>` / FileList 成员）。
 * 页面可以随手构造 `{path:'/任意文件'}`，只要实现里读 `file.path`，就等于把
 * 「哪些路径进白名单」的决定权交回给页面（审核按「白名单可被页面写入」拒绝）。
 * FileList 的成员本身就是 File 实例，不必单独放行。
 * @param {*} file 待校验的值
 * @returns {boolean} 是真实 File 时返回 true
 */
function isRealFile(file) {
  if (!file || typeof file !== 'object') return false
  if (typeof File === 'function' && file instanceof File) return true
  // preload 与页面不共享 realm 时 instanceof 会失效，退回原生 toString 标记；
  // 伪造标记也过不了后面的 getPathForFile（非真实 File 会抛错）
  return Object.prototype.toString.call(file) === '[object File]'
}

/** webUtils 只有 Electron 里才有；取一次缓存，省掉每次拖入的 require 与异常 */
let webUtilsCache
function electronWebUtils() {
  if (webUtilsCache !== undefined) return webUtilsCache
  webUtilsCache = null
  try {
    const electron = require('electron')
    if (electron && electron.webUtils && typeof electron.webUtils.getPathForFile === 'function') {
      webUtilsCache = electron.webUtils
    }
  } catch (_) {}
  return webUtilsCache
}

/**
 * 宿主 uTools 版本（getAppVersion 走加载期冻结副本，读不到时为空串）。
 * uTools 7.x 对应 Electron 22，没有 webUtils；页面据此提示升级到 8.x。
 */
const UT_VERSION = (() => {
  try {
    return host.getAppVersion ? String(host.getAppVersion() || '') : ''
  } catch (_) {
    return ''
  }
})()
const UT_MAJOR = Number.parseInt(UT_VERSION, 10)
/** 7.x 或更老，或者宿主根本没给 webUtils，都按旧宿主处理 */
const UT_LEGACY = (Number.isFinite(UT_MAJOR) && UT_MAJOR < 8) || !electronWebUtils()

/**
 * 把渲染层拖入的 File 还原成绝对路径，并登记为已授权。
 *
 * 路径**只有一条来源**：`webUtils.getPathForFile(file)`（Electron ≥ 32，uTools 8.x 具备）。
 * 它走宿主内部那张「File 实例 ↔ 磁盘路径」映射表，页面伪造不出来。
 *
 * `file.path` 一律不看，也不再拿磁盘元信息给它做兜底：页面能 `new File([], 'Documents')`
 * 造出真 File，再挂任意 `path`、把 `lastModified` 抹成 undefined，任何「名字 / 大小 / mtime」
 * 式的核对都有被绕过的分支（目录没有 size、`Number(undefined)` 是 NaN），一旦绕过，
 * `grantPaths` 就把整个目录登记成可读可写 —— 等于白名单交给页面。详见 doc/review-list.md 第 1 条。
 *
 * 取不到路径（内存里 new 的 File、宿主没给 webUtils、getPathForFile 抛错）返回空串，
 * 并且**不登记任何授权**。宁可拖入失效，也不让页面自己指定路径。
 * @param {File} file 拖入的文件对象
 * @returns {string} 绝对路径；取不到时空字符串
 */
function pathForFile(file) {
  if (!isRealFile(file)) return ''
  const webUtils = electronWebUtils()
  if (!webUtils) return ''
  let p = ''
  try {
    p = webUtils.getPathForFile(file) || ''
  } catch (_) {
    p = ''
  }
  if (typeof p !== 'string' || !p) return ''
  guard.grantPaths([p])
  return p
}

/**
 * 打开文件选择框。返回的路径全部登记为已授权。
 * @param {{title?: string, filters?: Array<{name: string, extensions: string[]}>}} [opts]
 * @returns {string[]} 选中的绝对路径
 */
function chooseFiles(opts = {}) {
  if (!host.showOpenDialog) return []
  const filters = Array.isArray(opts.filters) && opts.filters.length
    ? opts.filters
        .filter((f) => f && Array.isArray(f.extensions))
        .slice(0, 8)
        .map((f) => ({
          name: String(f.name || '文件').slice(0, 40),
          extensions: f.extensions
            .map((e) => String(e).trim())
            .filter((e) => e === '*' || /^[a-z0-9]{1,8}$/i.test(e))
            .slice(0, 40)
        }))
        .filter((f) => f.extensions.length)
    : [
        { name: '音频', extensions: exts.AUDIO_EXTS },
        { name: '视频', extensions: exts.VIDEO_EXTS },
        { name: '全部文件', extensions: ['*'] }
      ]
  const res = host.showOpenDialog({
    title: String(opts.title || '选择音频 / 视频文件').slice(0, 80),
    filters: filters.length ? filters : [{ name: '全部文件', extensions: ['*'] }],
    properties: ['openFile', 'multiSelections']
  })
  const list = Array.isArray(res) ? res.filter((p) => typeof p === 'string' && p) : []
  if (list.length) guard.grantPaths(list)
  return list
}

/**
 * 选择目录。返回值登记为**只写**目录（输出位置不需要读，避免顺带放开目录枚举）。
 * @param {string} [title] 对话框标题
 * @returns {string} 目录绝对路径；取消时空字符串
 */
function chooseDir(title = '选择输出目录') {
  if (!host.showOpenDialog) return ''
  const res = host.showOpenDialog({
    title: String(title).slice(0, 80),
    properties: ['openDirectory', 'createDirectory']
  })
  const dir = Array.isArray(res) && res.length ? res[0] : ''
  if (dir) {
    guard.grantWriteDir(dir)
    // 只有这里挑过的目录才算「用户指定了输出位置」，才允许被持久化
    pickedOutputDirs.add(path.resolve(dir))
  }
  return dir
}

/**
 * 让用户在系统文件选择框里挑一个 ffmpeg 可执行文件，校验后加入候选列表。
 * 路径只能由 preload 自己弹框产生：页面没有「直传任意路径」的入口。
 * 否则页面一次调用就能让插件去执行磁盘上任意叫 ffmpeg 的可执行文件
 * （validatePath 会先跑目标文件的 -version，通过后还会持久化成本机配置）。
 * @returns {Promise<object>} addExtra 的结果；用户取消时 {ok: false, canceled: true}
 */
async function pickFfmpeg() {
  if (!host.showOpenDialog) return { ok: false, error: '当前环境不支持文件选择框' }
  let picked = ''
  try {
    const res = host.showOpenDialog({
      title: '选择 ffmpeg 可执行文件',
      filters: [{ name: '全部文件', extensions: ['*'] }],
      properties: ['openFile']
    })
    picked = Array.isArray(res) && res.length ? String(res[0] || '') : ''
  } catch (err) {
    return { ok: false, error: (err && err.message) || '选择失败' }
  }
  if (!picked) return { ok: false, canceled: true }
  return binaries.addExtra(picked)
}

/**
 * 宿主「带文件进入」payload 里的这条路径值不值得登记为**只读**。
 *
 * 这条链路没法证明调用者就是宿主：uTools 把派发器挂在页面同样摸得到的
 * `utools.__event__` 上，页面脚本伪造一次 enter 事件就能喂进任意 `{path}`。
 * 既然证明不了来源，就把它能换到的权限压到「插件打开媒体文件所需的最小集合」：
 *
 * 1. 必须是**真实文件**（目录、设备、管道一律拒绝——目录进白名单就能被 `listMedia` 递归枚举）；
 * 2. 扩展名必须属于 `MEDIA_EXT_SET`，也就是 plugin.json 的 `cmds[type=files].extensions`：
 *    这份数据来自 shared/exts.json，构建脚本逐条比对两边，所以它就是「插件声明过的类型」；
 * 3. 按 `realpath` 判，且真实目标自身也必须是媒体扩展名——挡住 `song.mp3 -> ~/.ssh/id_rsa`。
 *
 * 只决定「能不能读」；写权限不从这里出（见 handlePluginEnter）。
 * @param {string} target 绝对路径
 * @returns {boolean} 可以登记为只读时返回 true
 */
function isEnterGrantable(target) {
  if (!MEDIA_EXT_SET.has(fileExtOf(target))) return false
  try {
    const real = fs.realpathSync.native(target)
    if (!fs.statSync(real).isFile()) return false
    return MEDIA_EXT_SET.has(fileExtOf(real))
  } catch (_) {
    return false
  }
}

/**
 * 从宿主的进入事件里取出文件路径。
 * 只认 files / over（文件关联、拖到主输入框），文本类 payload 一律忽略——
 * 否则「输入框里的文本恰好是个路径」也会被当成授权依据。
 * @param {object} action 宿主传给 onPluginEnter 的 action
 * @returns {string[]} 绝对路径列表（全部是媒体文件，且只用于读）
 */
function enterPathsOf(action) {
  if (!action || (action.type !== 'files' && action.type !== 'over')) return []
  const raw = Array.isArray(action.payload) ? action.payload : [action.payload]
  // 一次进入最多认这么多条：下面每条都要 realpath + statSync，页面伪造超长数组会卡住界面
  const out = []
  for (const item of raw.slice(0, MAX_ENTER_ITEMS)) {
    const path = item && typeof item.path === 'string' ? item.path : ''
    if (!path) continue
    if (!isEnterGrantable(path)) {
      console.warn('[utools-audio-toolbox] 忽略与插件声明不符的进入路径：', path)
      continue
    }
    out.push(path)
  }
  return out
}

/** 页面订阅回调（同一时刻只有一个，页面重新挂载会覆盖） */
let enterListener = null
/** 页面还没订阅时先存着，订阅时补发一次，避免「事件早于 React 挂载」丢文件 */
let pendingEnter = []

/**
 * 把一批已授权的路径交给页面。
 * @param {string[]} list 绝对路径
 * @returns {void}
 */
function deliverEnter(list) {
  if (typeof enterListener !== 'function') return
  try {
    enterListener(list.slice())
  } catch (err) {
    console.warn('[utools-audio-toolbox] onEnterFiles 回调异常：', (err && err.message) || err)
  }
}

/**
 * 宿主「进入插件」回调：登记**只读**白名单 + 转发给页面。
 *
 * 为什么整个插件只有这里注册 onPluginEnter：宿主实现是
 * `onPluginEnter: (e) => { window.utools.__event__.onPluginEnter = e }`——**单槽赋值**，
 * 后注册的直接覆盖先注册的。preload 与页面各注册一次的话，两者只有一个会收到事件：
 * 要么 preload 拿不到 payload（授权失效，文件加不进来），要么页面拿不到（列表不更新）。
 * 所以由 preload 独占监听并转发，页面只能用 onEnterFiles 订阅，不要自己再调宿主接口。
 *
 * **信任边界**：同一个单槽实现意味着 `window.utools.__event__` 对页面可见，页面脚本
 * 能自己调一次派发器伪造「带文件进入」。插件侧无法证明调用者身份，所以这里给两重限制：
 * - 内容上只收 `isEnterGrantable` 放行的媒体文件（拒绝目录、拒绝非声明扩展名、拒绝符号链接绕过）；
 * - 权限上只 `{ write: false }` —— 进入事件只换来「这些文件能读」，
 *   **不**顺带放开它们的父目录。输出目录一律只由 chooseDir / showOpenDialog 授权，
 *   所以伪造事件最多让页面多读几个媒体文件，拿不到任何写权限，也枚举不了目录。
 * 真要根治得宿主提供不可从页面访问的派发通道。
 * @param {object} action 宿主事件
 * @returns {void}
 */
function handlePluginEnter(action) {
  const list = enterPathsOf(action)
  if (!list.length) return
  guard.grantPaths(list, { write: false })
  if (typeof enterListener === 'function') deliverEnter(list)
  else pendingEnter = list
}

/**
 * 页面订阅「带文件进入插件」。preload 是宿主事件的唯一监听者，这里只做转发。
 * @param {(paths: string[]) => void} cb 收到路径时的回调
 * @returns {() => void} 取消订阅
 */
function onEnterFiles(cb) {
  if (typeof cb !== 'function') return () => {}
  enterListener = cb
  if (pendingEnter.length) {
    const list = pendingEnter
    pendingEnter = []
    deliverEnter(list)
  }
  return () => {
    if (enterListener === cb) enterListener = null
  }
}

/**
 * 在文件管理器中定位。只允许已授权/已产出的路径。
 * @param {string} target 绝对路径
 * @returns {boolean} 是否真的打开了
 */
function openInFolder(target) {
  const res = guard.assertOpen(target)
  if (!res.ok) {
    console.warn('[utools-audio-toolbox] openInFolder 被拒绝：', res.message)
    return false
  }
  if (host.shellShowItemInFolder) host.shellShowItemInFolder(res.path)
  return true
}

/**
 * 用默认程序打开文件。只允许已授权/已产出的**文件**。
 * @param {string} target 绝对路径
 * @returns {boolean} 是否真的打开了
 */
function openPath(target) {
  const res = guard.assertOpen(target)
  if (!res.ok || res.kind !== 'file') {
    console.warn('[utools-audio-toolbox] openPath 被拒绝：', (res && res.message) || '不是文件')
    return false
  }
  // 只放行媒体：拖入过一个目录后，目录里的任意文件都能过 assertOpen，
  // 而「用默认程序打开」一个脚本等于执行它。扩展名白名单复用 shared/exts.json
  const ext = fileExtOf(res.path)
  if (!MEDIA_EXT_SET.has(ext)) {
    console.warn('[utools-audio-toolbox] openPath 被拒绝：只允许打开媒体文件（收到 .' + ext + '）')
    return false
  }
  if (!host.shellOpenPath) return false
  host.shellOpenPath(res.path)
  return true
}

/**
 * 打开外链。仅 https + 白名单主机（防止被用来触发任意协议）。
 * @param {string} url 待打开的链接
 * @returns {boolean} 是否真的打开了
 */
function openExternal(url) {
  const raw = String(url || '').trim()
  if (!raw || raw.length > 512) return false
  let u
  try {
    u = new URL(raw)
  } catch (_) {
    return false
  }
  if (u.protocol !== 'https:') return false
  if (u.username || u.password) return false
  if (u.port && u.port !== '443') return false
  const hostName = u.hostname.toLowerCase().replace(/\.$/, '')
  if (!EXTERNAL_HOSTS.has(hostName)) return false
  if (!host.shellOpenExternal) return false
  host.shellOpenExternal(u.href)
  return true
}

/**
 * 单个文件探测。未授权直接抛错（GUI 路径会 catch 显示）。
 * @param {string} file 绝对路径
 * @returns {Promise<object>} probe 结果
 * @throws {Error} 路径未授权时抛出
 */
async function probeOne(file) {
  const res = guard.assertReadFile(file)
  if (!res.ok) throw Object.assign(new Error(res.message), { code: res.code })
  return probe(res.path)
}

/** 批量探测的 jobId 格式：只允许安全字符，不含路径信息 */
const PROBE_JOB_RE = /^[A-Za-z0-9_-]{1,40}$/
/** 每批文件数：软上限，只给取消与进度留检查点，不截断结果 */
const PROBE_BATCH = 200
/** 探测并发：ffprobe / ffmpeg -i 都是外部进程，3 路足够且不会把机械盘打满 */
const PROBE_CONCURRENCY = 3

/** 进行中的批量探测：jobId -> { canceled, controller, procs } */
const probeJobs = new Map()

/**
 * @param {string} file 路径
 * @returns {object} 取消占位（与正常结果同形，渲染层可据此移除未完成行）
 */
function canceledInfo(file) {
  const p = String(file || '')
  return { ok: false, path: p, name: p.split(/[\\/]/).pop() || '', error: '已取消', canceled: true }
}

/**
 * 取消一批探测。已完成的保留在调用方数组里，未开始的补取消占位，
 * 正在跑的尽量中断（ffprobe 走 AbortSignal，ffmpeg 回退路径定点 kill）。
 * @param {string} jobId 渲染层调用 probeMany 时传入的 jobId
 * @returns {boolean} 命中了进行中的任务为 true
 */
function cancelProbe(jobId) {
  const id = String(jobId || '')
  if (!PROBE_JOB_RE.test(id)) return false
  const job = probeJobs.get(id)
  if (!job) return false
  job.canceled = true
  try {
    job.controller.abort()
  } catch (_) {}
  // 回退路径的 ffmpeg 不在 AbortSignal 管辖内，逐个按进程 id 终止
  for (const procId of job.procs) fpm.cancel(procId)
  return true
}

/**
 * 批量探测。逐项容错：未授权的文件返回带 denied 的结果，单文件失败不影响其它文件。
 *
 * 并发上限 3、按 200 一批滚动执行；`onOne` 对每个入参**恰好调用一次**（含取消占位），
 * 否则渲染层的「读取中 N」计数会永久挂住。
 * @param {string[]} files 绝对路径数组
 * @param {((info: object, index: number, total: number) => void)|object} [onOne] 每完成一个回调；
 *        传对象时视为 options（兼容 probeMany(files, { jobId })）
 * @param {{jobId?: string}} [options] jobId 用于 cancelProbe，缺省自动生成
 * @returns {Promise<object[]>} 与入参同序等长的探测结果
 */
async function probeManyGuarded(files, onOne, options) {
  const list = Array.isArray(files) ? files : []
  let cb = onOne
  let opts = options || {}
  if (cb && typeof cb !== 'function') {
    opts = cb
    cb = null
  }

  const asked = String((opts && opts.jobId) || '')
  const jobId = PROBE_JOB_RE.test(asked)
    ? asked
    : `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

  const controller = new AbortController()
  const job = { canceled: false, controller, procs: new Set() }
  probeJobs.set(jobId, job)

  const out = new Array(list.length)

  /**
   * 单个文件的探测：授权 → 探测 → 容错。
   * @param {string} file 路径
   * @param {number} index 全局下标（用于生成互不冲突的进程 id）
   * @returns {Promise<object>} 探测结果
   */
  const one = async (file, index) => {
    const res = guard.assertReadFile(file)
    if (!res.ok) {
      const name = String(file || '').split(/[\\/]/).pop() || ''
      return { ok: false, path: String(file || ''), name, error: res.message, denied: true }
    }
    // 进程 id 带 jobId 与序号：同路径并发时 procs 表不会互相覆盖
    const procId = `${jobId}:${index}`
    job.procs.add(procId)
    try {
      return await probe(res.path, { signal: controller.signal, procId })
    } catch (err) {
      if (controller.signal.aborted) return canceledInfo(res.path)
      return { ok: false, path: res.path, name: res.path.split(/[\\/]/).pop(), error: (err && err.message) || '探测失败' }
    } finally {
      job.procs.delete(procId)
    }
  }

  /**
   * @param {object} info 探测结果
   * @param {number} index 全局下标
   * @returns {void} 无返回值
   */
  const emit = (info, index) => {
    if (typeof cb !== 'function') return
    try {
      cb(info, index, list.length)
    } catch (_) {
      // 页面回调出错不能中断整批，否则剩下的文件永远停在「读取中」
    }
  }

  try {
    for (let start = 0; start < list.length; start += PROBE_BATCH) {
      if (job.canceled) break
      const slice = list.slice(start, start + PROBE_BATCH)
      const part = await runPool(slice, (file, i) => one(file, start + i), {
        limit: PROBE_CONCURRENCY,
        signal: controller.signal
      })
      for (let i = 0; i < part.length; i += 1) {
        const info = part[i] || canceledInfo(list[start + i])
        out[start + i] = info
        emit(info, start + i)
      }
    }

    // 取消后剩余未派发的位置：补占位并补回调，保证「同序等长 + onOne 调用 N 次」
    for (let i = 0; i < out.length; i += 1) {
      if (out[i]) continue
      out[i] = canceledInfo(list[i])
      emit(out[i], i)
    }
    return out
  } finally {
    probeJobs.delete(jobId)
  }
}

/**
 * 即时预览：读已授权文件，输出固定落在插件临时目录，尺寸做夹取。
 * @param {{input: string, kind?: string, width?: number, height?: number, seconds?: number, duration?: number, mode?: string, token?: string}} opts
 * @returns {Promise<object>} 预览结果
 * @throws {Error} 输入未授权时抛出
 */
async function renderPreviewGuarded(opts = {}) {
  const res = guard.assertReadFile(opts.input)
  if (!res.ok) throw new Error(res.message)
  const clamp = (v, min, max, fallback) => {
    const n = Math.round(Number(v))
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
  }
  // token 会拼进进程 id（`preview:<token>`），必须夹到 cancelTask 认识的字符集，
  // 否则含 / 之类的值时这个预览任务取消不掉
  const token = /^[A-Za-z0-9_-]{1,40}$/.test(String(opts.token || '')) ? String(opts.token) : ''
  return previewer.render({
    ...opts,
    token,
    input: res.path,
    kind: opts.kind === 'waveform' ? 'waveform' : 'spectrum',
    width: clamp(opts.width, 320, 4096, 1280),
    height: clamp(opts.height, 200, 2160, 640)
  })
}

/**
 * 通知（截断超长正文）。
 * @param {string} body 正文
 * @returns {void} 无返回值
 */
function notify(body) {
  if (host.showNotification) host.showNotification(String(body || '').slice(0, 500))
}

/**
 * 复制文本（截断 1MB）。
 * @param {string} text 文本
 * @returns {boolean} 是否成功
 */
function copyText(text) {
  const value = String(text || '')
  if (value.length > 1024 * 1024) return false
  return host.copyText ? Boolean(host.copyText(value)) : false
}

/**
 * 取系统目录。只接受 desktop / downloads 两个输出默认位置的名字，并登记为**只写**；
 * 其他系统目录（home / documents / userData / appData 等）一律返回空字符串，
 * 不返回路径也不授权——白名单只认用户选择 / 拖入 / 文件关联，渲染层无法借此扩权。
 * 只写不读：页面即便调了 getPath('desktop')，也列不出桌面里的文件（listMedia 会被拒）。
 * @param {string} name desktop 或 downloads
 * @returns {string} 绝对路径；名字不在白名单或不可用时返回空字符串
 */
function getPath(name) {
  const key = String(name || '')
  if (!PATH_NAMES.has(key)) return ''
  const dir = safeGetPath(key)
  if (dir) guard.grantWriteDir(dir)
  return dir
}

/** 仅返回本次生成的限长试听数据，绝不接受页面指定的读回路径。 */
async function renderAudition(token, args) {
  if (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(token)) throw new Error('试听标识无效')
  if (!Array.isArray(args) || args.length !== 19) throw new Error('试听参数无效')
  const command = [...args]
  const source = guard.assertReadFile(command[6])
  if (!source.ok) throw new Error(source.message)
  if (command[5] !== '-i' || command[7] !== '-t' || command[8] !== '60' ||
      command[13] !== 'pcm_s16le' || command[15] !== '24000' || command[17] !== '2') {
    throw new Error('试听参数不符合限制')
  }
  const output = path.join(fsx.tempDir(), `utools-audio-toolbox-listen-${require('node:crypto').randomUUID()}.wav`)
  command[6] = source.path
  command[18] = output
  try {
    await fpm.run(`listen:${token}`, command)
    const result = guard.assertReadFile(output)
    if (!result.ok || !guard.isTemp(result.path)) throw new Error('无法读取试听片段')
    const stat = await fs.promises.stat(result.path)
    if (!stat.size || stat.size > 6 * 1024 * 1024) throw new Error('试听片段大小异常')
    return Uint8Array.from(await fs.promises.readFile(result.path))
  } finally {
    fsx.removeFile(output)
  }
}

// 宿主函数在模块加载时已绑定，页面不能改写注册目标或重复注册同名工具。
const registeredTools = new Set()
function registerAudioTool(name, handler) {
  const checked = guard.assertTool(name, handler)
  if (!checked.ok) throw new Error(checked.message)
  if (registeredTools.has(name)) throw new Error('音频工具已注册')
  host.registerTool(name, handler)
  registeredTools.add(name)
}

window.audioServices = {
  registerAudioTool: host.registerTool ? registerAudioTool : null,
  version: VERSION,

  /** 前端能力探测：旧 preload 没有这个字段，前端据此降级 */
  caps: { guard: 1, asyncBinaries: 1, enterFiles: 1, probeCancel: 1 },

  // 探测
  probe: probeOne,
  probeMany: probeManyGuarded,
  /** 取消一批进行中的批量探测（只认 jobId，不接受路径） */
  cancelProbe,

  // 执行（参数白名单在 lib/ffmpeg.js 的 run/capture 入口统一校验）
  run: fpm.run,
  runCapture: fpm.capture,
  cancelTask: (id) => (/^[a-zA-Z0-9:_-]{1,64}$/.test(String(id || '')) ? fpm.cancel(String(id)) : false),
  isRunning: (id) => (/^[a-zA-Z0-9:_-]{1,64}$/.test(String(id || '')) ? fpm.isRunning(String(id)) : false),

  // 频谱/波形即时预览（临时文件，不落到素材目录）
  renderPreview: renderPreviewGuarded,
  renderAudition,

  // 扩展名常量（页面用它拼对话框过滤条件）
  // 输出命名规则不在这里：唯一实现是前端 src/core/paths.js，preload 不再留旧副本。
  AUDIO_EXTS: exts.AUDIO_EXTS,
  VIDEO_EXTS: exts.VIDEO_EXTS,
  MEDIA_EXTS: exts.MEDIA_EXTS,

  // 文件与目录
  exists: fsx.exists,
  isDir: fsx.isDir,
  removeFile: fsx.removeFile,
  renameFile: fsx.renameFile,
  makeConcatList: fsx.makeConcatList,
  cleanupTemp: fsx.cleanupTemp,
  tempDir: fsx.tempDir,
  listMedia: fsx.listMedia,
  coverDataUrl: fsx.coverDataUrl,

  // 白名单：**不提供任何「写白名单」的接口**。授权只发生在 preload 内部的用户手势里
  // （pathForFile / chooseFiles / chooseDir / getPath / 宿主 payload），页面无权发放通行证。
  // 其中宿主 payload 只给读（`{ write: false }`），写权限只来自选择框与 getPath。
  // checkDir 只读校验，用来在 MCP 里提前拒绝未授权的输出目录。
  checkDir: (dir) => guard.assertWriteDir(dir),
  /** 订阅「带文件进入插件」（文件关联 / 拖到主输入框），路径已由 preload 授权（只读） */
  onEnterFiles,

  // 配置
  getConfig,
  /** 桥接版 setConfig：outputDir 必须是本次会话已授权的目录（chooseDir 选过）才落地 */
  setConfigGuarded,

  // 二进制（优先系统 ffmpeg，其次 uTools 内置）
  // getBinaries 保持同步（读缓存快照），旧前端不会因为改成 Promise 而崩
  getBinaries: () => binaries.summary(),
  /** 异步版：确保探测缓存就绪后再返回（首次打开设置弹窗用） */
  getBinariesAsync: () => binaries.summaryAsync(),
  /** 强制重新探测，返回 Promise<summary> */
  refreshBinaries: () => binaries.refresh(),
  /** 设置弹窗：列出机器上所有可用的 ffmpeg（异步，结果缓存 5 分钟） */
  scanBinaries: (force) => binaries.scan(Boolean(force)),
  /** 设置弹窗：切换用哪个（custom 只接受 scan 候选或本次选过的路径，再校验版本） */
  setFfmpegPreference: (pref) => binaries.setPreference(pref || {}),
  /** 设置弹窗：弹选择框挑一个 ffmpeg 加入列表（路径只能来自对话框，页面不能直传） */
  pickFfmpeg,
  removeFfmpegPath: (target) => binaries.removeExtra(target),

  // 系统
  platform: () => process.platform,
  /** 宿主信息：uTools 版本 + 是否旧宿主（7.x / 无 webUtils），页面据此提示升级 */
  getHostInfo: () => ({ utools: UT_VERSION, legacy: UT_LEGACY }),
  pathForFile,
  chooseFiles,
  chooseDir,
  openInFolder,
  openPath,
  openExternal,
  notify,
  copyText,
  getPath,
  getDownloadsPath: () => safeGetPath('downloads')
}

/**
 * 桥接层的 setConfig：outputDir 只在可信时才写入。
 *
 * 审核意见：渲染层不能靠 setConfig({outputDir:'/任意路径'}) 给下个会话发写白名单通行证。
 * 可信只有两种：本次会话**通过选择框挑过**的目录（`pickedOutputDirs`），
 * 或与当前已存的值完全一致（页面把持久化配置原样回传，不构成新扩权）。
 *
 * 不要退回 `guard.assertWriteDir(dir).ok`：那个判据认所有写目录，其中还包括
 * 「被拖入文件的父目录」——页面只要让用户拖过一次某目录里的文件，就能把它写成
 * 永久的 outputDir，下个会话启动即获得写权限，等于零手势扩权。
 * 空串表示「清掉自定义目录」，放行。
 * 被丢弃的字段名记在返回值的 `rejected` 上（不入库），界面据此提示重新选择，
 * 而不是只拿到合并后的配置、看不出这次写入被丢掉。
 * @param {object} patch 配置增量
 * @returns {object} 更新后的完整配置；有字段被丢弃时附带 `rejected: string[]`
 */
function setConfigGuarded(patch) {
  const incoming = { ...(patch || {}) }
  const rejected = []
  if (incoming.outputDir !== undefined) {
    const dir = String(incoming.outputDir || '')
    const picked = Boolean(dir) && pickedOutputDirs.has(path.resolve(dir))
    const same = dir === (getConfig().outputDir || '')
    // 空串是「清掉自定义目录」：不构成扩权，必须放行。非空且既不是这次选的、也不是已存值，才丢掉。
    if (dir && !picked && !same) {
      console.warn('[utools-audio-toolbox] setConfigGuarded 丢弃未经选择框确认的 outputDir：', dir)
      rejected.push('outputDir')
      delete incoming.outputDir
    }
  }
  const saved = setConfig(incoming)
  if (!rejected.length) return saved
  return { ...saved, rejected }
}

// 启动时授权「输出默认位置」：临时目录 + 下载/桌面 + 配置里的自定义输出目录。
// 一律只写（grantWriteDir）：这些位置只用来落产物，不需要也不允许反查目录内容。
for (const dir of [fsx.tempDir(), safeGetPath('downloads'), safeGetPath('desktop')]) {
  if (dir) guard.grantWriteDir(dir)
}
try {
  const cfg = getConfig()
  // outputDir 的写入口已在 setConfigGuarded 收口：只有「本次会话已授权」或「与已存值一致」才落地。
  // 这里再挡两类脏值：① 目录已失效（被删/移动）；② 老版本残留值 ——
  // config 的 migrate() 不再搬 outputDir，v1 本机文件里的 outputDir 也会被丢弃，
  // 所以走到这里的值只可能来自经过手势校验的写入。
  if (cfg && cfg.outputDir && fsx.isRealDir(cfg.outputDir)) guard.grantWriteDir(cfg.outputDir)
} catch (_) {}

// 宿主 onPluginEnter 是单槽赋值，整个插件只在这里注册；页面通过 onEnterFiles 订阅。
// 必须在模块加载时就注册：preload 先于页面脚本执行，晚注册会被页面覆盖（或漏掉首次事件）。
if (host.onPluginEnter) host.onPluginEnter(handlePluginEnter)

console.log(`[utools-audio-toolbox] preload v${VERSION} ready`)
