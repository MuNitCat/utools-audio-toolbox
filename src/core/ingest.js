import { addFiles, getState, setState, toast } from './store.js'
import { AUDIO_EXTS, VIDEO_EXTS } from './paths.js'

/**
 * 进行中的探测任务：jobId -> 取消状态。
 * 放在模块级而不是 store 里：jobId 只在「取消」这一瞬间有用，写进 store 只会制造过期状态。
 */
const activeJobs = new Map()

/**
 * @returns {string} 短 jobId（只用于 preload 的 cancelProbe 定位，不含路径信息）
 */
function newJobId() {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 取消所有进行中的读取。preload 会把未开始项标 canceled，正在跑的尽量中断。
 * 目录扫描结束后同样检查标记，避免取消后又开始探测。
 * @returns {void} 无返回值
 */
export function cancelProbing() {
  const api = typeof window !== 'undefined' ? window.audioServices : null
  for (const [jobId, job] of activeJobs) {
    job.canceled = true
    try {
      api?.cancelProbe?.(jobId)
    } catch (_) {}
  }
}

/**
 * 把路径（文件或目录）加入列表并探测。
 * 拖入目录时递归展开；已存在的路径去重；探测是并发的（preload 侧 3 路），每完成一个就刷一次界面。
 *
 * 前置条件：路径必须已经由 preload 授权（拖入走 pathForFile、选择框走 chooseFiles、
 * 文件关联走 preload 自己监听的 onPluginEnter）。页面拿不到写白名单的接口，
 * 这里也不要再尝试授权——给了就是「页面自己发通行证」，属于审核点名的情形。
 * @param {string[]} rawPaths 用户拖入的路径，目录与文件可混排
 * @returns {Promise<number>} 实际新增的文件数量（全部重复时为 0）
 */
export async function addPaths(rawPaths) {
  const api = typeof window !== 'undefined' ? window.audioServices : null
  if (!api) return 0

  const jobId = newJobId()
  const job = { canceled: false }
  activeJobs.set(jobId, job)
  // 展开目录期间也要锁住开始按钮，避免只处理旧列表。
  setState((s) => ({ scanning: s.scanning + 1 }))
  let pending = 0
  const results = new Map()
  const flush = () => {
    if (!results.size) return
    setState((s) => ({
      files: s.files.map((f) => {
        const info = f.jobId === jobId && results.get(f.path)
        return info ? { ...f, info, error: info.ok ? '' : info.error || '读取失败' } : f
      }),
      probing: s.probing - results.size
    }))
    pending -= results.size
    results.clear()
  }

  try {
    const collected = []
    for (const p of rawPaths || []) {
      if (job.canceled) return 0
      if (!p) continue
      try {
        if (api.isDir(p)) {
          // listMedia 是异步的：大目录分批让出事件循环，这里必须等它结束再探测
          const found = await api.listMedia(p, { recursive: true })
          for (const file of found) collected.push(file)
        } else {
          collected.push(p)
        }
      } catch (_) {}
    }
    if (job.canceled) return 0
    const existing = new Set(getState().files.map((f) => f.path))
    const fresh = [...new Set(collected)].filter((p) => !existing.has(p))
    if (!fresh.length) {
      if (collected.length) toast('文件已在列表中')
      else if (rawPaths?.length) toast('未找到可读取的音频或视频文件', 'error')
      return 0
    }
    pending = fresh.length
    addFiles(fresh.map((path) => ({ path, info: null, error: '', jobId, selected: true })))
    setState((s) => ({ probing: s.probing + pending }))
    const remaining = new Set(fresh)
    await api.probeMany(fresh, (info, index) => {
      // 探测返回真实路径，盘符大小写、分隔符等可能变化。按批次序号找回原始列表项。
      const original = fresh[index] ?? info.path
      if (job.canceled || info.canceled || !activeJobs.has(jobId) || !remaining.delete(original)) return
      if (!results.size) queueMicrotask(flush)
      results.set(original, info)
    }, { jobId })
    return fresh.length
  } catch (err) {
    toast(err.message || '读取失败', 'error')
    return 0
  } finally {
    activeJobs.delete(jobId)
    flush()
    // 按任务标识清理，避免旧批次误删用户刚重新添加的同路径文件。
    setState((s) => ({
      scanning: s.scanning - 1,
      probing: s.probing - pending,
      files: pending ? s.files.filter((f) => f.jobId !== jobId || f.info) : s.files
    }))
  }
}

/**
 * 打开系统文件选择框。
 * 默认把「音频 + 视频」合成第一项：原生对话框只会启用第一个过滤器，
 * 只给「音频」的话视频文件是灰的，只能手动拖进来。
 * @param {{title?: string, filters?: Array<{name: string, extensions: string[]}>}} [opts]
 * @returns {string[]} 选中的绝对路径；取消时为空数组
 */
export function pickFiles(opts = {}) {
  const api = typeof window !== 'undefined' ? window.audioServices : null
  if (!api) return []
  const media = [...AUDIO_EXTS, ...VIDEO_EXTS]
  const filters =
    opts.filters ||
    [
      { name: media.length ? '音频和视频' : '全部文件', extensions: media.length ? media : ['*'] },
      { name: '全部文件', extensions: ['*'] }
    ]
  return api.chooseFiles({ title: opts.title || '选择音频 / 视频文件', filters })
}
