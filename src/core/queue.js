/**
 * 任务队列引擎：默认 2 个任务并行（可在「应用设置」里调 1–4，单个任务内部仍是 op 串行）。
 * 状态机：pending → running → done | failed | canceled | skipped
 */

import { getFeature } from './features.js'
import { segmentOps } from './features/cutting.js'
import { resolveParams } from './params.js'
import { parseSilence, parseLoudnorm, planSegments, errorTail } from './format.js'
import { getState, setState, toast } from './store.js'
import { basename, pathKey, reserveOutputs } from './paths.js'

const svc = () => window.audioServices

let counter = 0
const waiters = new Map()

/**
 * 生成任务 id：时间戳 + 自增序号，同一毫秒内也不会撞。
 * @returns {string} 形如 t1a2b3c-7
 */
function nextId() {
  counter += 1
  return `t${Date.now().toString(36)}-${counter}`
}

/**
 * 局部更新单个任务字段（进度回调 10Hz 走这里，避免整表重建）。
 * @param {string} id 任务 id
 * @param {object} patch 要覆盖的字段
 * @returns {object|undefined} 更新后的任务快照
 */
function patchTask(id, patch) {
  const tasks = getState().tasks
  const index = tasks.findIndex((t) => t.id === id)
  if (index < 0) return
  const task = tasks[index]
  if (Object.keys(patch).every((key) => task[key] === patch[key])) return task
  const next = tasks.slice()
  next[index] = { ...task, ...patch }
  setState(patch.status === 'running' ? { tasks: next, running: true } : { tasks: next })
  return next[index]
}

/**
 * 唤醒等待该任务结束的 waitFor（MCP 路径靠它拿到结果）。
 * @param {string} id 任务 id
 * @param {object} result 最终任务快照
 * @returns {void} 无返回值
 */
function settle(id, result) {
  const fn = waiters.get(id)
  if (fn) {
    waiters.delete(id)
    fn(result)
  }
}

/**
 * 为任务登记一个待兑现的 Promise。
 * @param {string} id 任务 id
 * @returns {Promise<object>} 任务结束时 resolve 成最终快照
 */
function deferred(id) {
  return new Promise((resolve) => waiters.set(id, resolve))
}

function reservedPaths(inputs = []) {
  const reserved = new Set(inputs.map(pathKey))
  for (const task of getState().tasks) {
    if (!['pending', 'running'].includes(task.status)) continue
    reserved.add(pathKey(task.input))
    for (const op of task.ops) if (op.output) reserved.add(pathKey(op.output))
  }
  return reserved
}

/* ------------------------------ 建任务 ------------------------------ */

/**
 * 把「功能 + 参数 + 文件」翻译成任务列表（只建不跑）。
 * 真正干活的是 features.build()，这里只补运行期字段（id、权重、快照）。
 * @param {{featureId: string, params: object, files: object[]}} options 入队参数
 * @returns {object[]} 任务快照数组
 * @throws {Error} preload 未就绪、功能不存在或没有可处理文件时抛出
 */
export function buildTasks({ featureId, params, files }) {
  const api = svc()
  if (!api) throw new Error('audioServices 未就绪')

  const feature = getFeature(featureId)
  if (!feature) throw new Error(`未知功能：${featureId}`)

  const usable = (files || []).filter((f) => f && f.info && f.info.ok)
  if (!usable.length) throw new Error('没有可处理的音频文件')

  if (feature.multi && (usable.length < 2 || usable.length !== files.length)) {
    throw new Error('合并需要至少两个文件，且所有所选文件均须读取成功')
  }
  params = resolveParams(feature, params, usable)
  const inputs = usable.map((f) => f.path)
  const infos = usable.map((f) => f.info)
  const blocks = feature.build(inputs, params, infos) || []

  const reserved = reservedPaths(inputs)
  const byPath = new Map(usable.map((f) => [f.path, f.info]))
  return blocks.map((block) => {
    const ops = (block.ops || []).map((op) => ({ ...op, args: op.args ? [...op.args] : op.args }))
    reserveOutputs(ops, reserved, params.overwrite)
    const outputs = ops.map((op) => op.output).filter(Boolean)
    return {
      id: nextId(),
      input: block.input || inputs[0],
      info: byPath.get(block.input) || infos[0] || {},
      inputCount: inputs.length,
      batchPaths: reserved,
      featureId,
      featureName: feature.name,
      ops,
      originOps: ops.map((op) => ({ ...op, args: op.args ? [...op.args] : op.args })),
      status: block.skip || !ops.length ? 'skipped' : 'pending',
      progress: 0,
      message: block.skip || (ops.length ? '' : '无可执行步骤'),
      output: outputs.at(-1) || '',
      outputs,
      error: '',
      canceled: false,
      speed: 0,
      eta: 0,
      startedAt: 0,
      plan: params
    }
  })
}

/**
 * 入队并开始执行（默认 2 个任务并行）。
 * @param {{featureId: string, params: object, files: object[]}} options 入队参数
 * @returns {object[]} 刚创建的任务快照
 * @throws {Error} 建任务失败时抛出（例如没有可处理的文件）
 */
export function enqueue(options) {
  const tasks = buildTasks(options)
  for (const task of tasks) {
    if (task.status === 'pending') task.waitPromise = deferred(task.id)
  }
  setState({ tasks: [...getState().tasks, ...tasks] })
  waitFor(tasks).then(summarize)
  run()
  return tasks
}

/**
 * 返回本批次任务的最终快照，独立于界面历史与重试记录。
 * @param {object[]} tasks enqueue 返回的任务
 * @returns {Promise<object[]>} 全部结束后 resolve 成任务数组
 */
export function waitFor(tasks) {
  return Promise.all(tasks.map((task) => task.waitPromise || task))
}

/* ------------------------------ 执行 ------------------------------ */

/** 同时运行的任务数：默认 2，由「应用设置 → 任务并行数」通过 setConcurrency 调整 */
let concurrency = 2

/**
 * 设置并行上限。调大时如果还有排队任务，立刻唤醒调度补槽。
 * @param {number} value 期望并行数，夹在 1–4 之间
 * @returns {number} 实际生效的并行数
 */
export function setConcurrency(value) {
  const n = Math.min(4, Math.max(1, Math.round(Number(value) || 1)))
  concurrency = n
  if (getState().tasks.some((t) => t.status === 'pending')) run()
  return n
}

/** taskId -> 取消信号。取消时立刻 reject，不等进程真的被杀掉 */
const aborters = new Map()

/**
 * 建一个取消信号：cancel() 调用 fire() 后，所有 race 到它的 await 立即以
 * 「已取消」失败，不再依赖杀进程是否成功（宿主的 runFFmpeg 未必支持 kill）。
 * @param {string} taskId 任务 id
 * @returns {{signal: Promise<never>, fire: () => void}} signal 只 reject 不 resolve
 */
function createAborter(taskId) {
  let fire = () => {}
  const signal = new Promise((_, reject) => {
    fire = () => reject(Object.assign(new Error('已取消'), { canceled: true }))
  })
  // 没人 race 它的时候别变成 unhandledrejection
  signal.catch(() => {})
  const entry = { signal, fire }
  aborters.set(taskId, entry)
  return entry
}

/**
 * 入队、调整并行数和任务结束时补槽。runTask 第一次等待前就会登记取消信号，
 * 因此同一任务不会重复启动。调低上限时让已经开始的任务自然结束。
 */
function run() {
  while (aborters.size < concurrency) {
    const next = getState().tasks.find((t) => t.status === 'pending')
    if (!next) break
    runTask(next).then(run)
  }
  if (!aborters.size && getState().running) setState({ running: false })
}

/**
 * 本批结束后给一次汇总提示；多文件时再发一条系统通知（窗口可能已被关掉）。
 * @returns {void} 无返回值
 */
function summarize(tasks) {
  const done = tasks.filter((t) => t.status === 'done').length
  const failed = tasks.filter((t) => t.status === 'failed').length
  const canceled = tasks.filter((t) => t.status === 'canceled').length
  const skipped = tasks.filter((t) => t.status === 'skipped').length
  if (!tasks.length) return
  const parts = []
  if (done) parts.push(`完成 ${done}`)
  if (failed) parts.push(`失败 ${failed}`)
  if (canceled) parts.push(`取消 ${canceled}`)
  if (skipped) parts.push(`跳过 ${skipped}`)
  toast(parts.join(' · '), failed || skipped ? 'error' : 'success')
  const api = svc()
  if (api && tasks.length > 1) {
    try {
      api.notify(`音频批量处理：${parts.join(' · ')}`)
    } catch (_) {}
  }
}

/**
 * 静音探测完成后，按探测到的切点动态展开成多个导出 op。
 * 之所以放在运行期：切点数量只有跑完第一遍才知道，build 阶段无法预知。
 * @param {object} task 当前任务（读 task.info.duration 与 task.plan）
 * @param {string} text silencedetect 的 stderr
 * @returns {object[]} 每个片段一个 ffmpeg op
 * @throws {Error} 没检测到静音、时长未知或切不出足够长的片段时抛出
 */
function buildSplitOps(task, text) {
  const p = task.plan || {}
  const duration = Number(task.info && task.info.duration) || 0
  const silences = parseSilence(text)
  if (!silences.length) {
    throw new Error('没检测到静音段：把「静音阈值」调高（如 -30dB）或缩短「最短静音」')
  }
  if (duration <= 0) throw new Error('时长未知，无法切分（可改用「按时长均分」）')

  const segs = planSegments(duration, silences, {
    minSegment: p.minSegment,
    pad: p.pad
  })
  if (!segs.length) throw new Error('切分后没有足够长的片段，试试调小「最短片段」或放宽阈值')

  return segmentOps(task.input, p, segs)
}

/**
 * 执行单个任务：逐个 op 串行跑，按 weight 折算总进度。
 * 失败时会把本任务已经产出的文件删掉，不留半成品。
 * @param {object} task 任务快照
 * @returns {Promise<void>} 任务进入终态后 resolve（失败也 resolve，状态写在 store 里）
 */
async function runTask(task) {
  const api = svc()
  const ops = task.ops
  const outputs = []
  let totalWeight = ops.reduce((sum, op) => sum + (op.weight || 1), 0)
  let doneWeight = 0
  let measured = null
  let currentOp = null
  // 取消信号：与每个 await 赛跑，取消后不必等进程自己结束
  const { signal } = createAborter(task.id)

  patchTask(task.id, {
    status: 'running',
    startedAt: Date.now(),
    progress: 0,
    error: '',
    message: (ops[0] && ops[0].label) || '处理中'
  })

  const fail = (err) => {
    const cur = getState().tasks.find((t) => t.id === task.id)
    const canceled = Boolean((err && err.canceled) || (cur && cur.canceled))
    // 只删本任务自己产出的文件；preload 白名单会拒绝其它路径，失败只记日志不影响收尾
    const drop = (file) => {
      if (!file) return
      try {
        const res = api.removeFile(file)
        if (res && res.ok === false) console.warn('[utools-audio-toolbox] 清理未完成：', res.message)
      } catch (cleanupErr) {
        console.warn('[utools-audio-toolbox] 清理异常：', cleanupErr && cleanupErr.message)
      }
    }
    if (err?.stage !== 'validate' && !err?.preserveOutput) drop(currentOp && currentOp.output)
    for (const out of outputs) drop(out)
    const patch = canceled
      ? { status: 'canceled', message: '已取消', progress: 0 }
      : { status: 'failed', error: errorTail(err) || String((err && err.message) || err), message: '失败' }
    settle(task.id, patchTask(task.id, { ...patch, output: '', outputs: [] }))
  }

  try {
    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i]
      currentOp = op
      if (getState().tasks.find((t) => t.id === task.id)?.canceled) {
        throw Object.assign(new Error('已取消'), { canceled: true })
      }

      patchTask(task.id, { message: op.label || '处理中' })

      if (op.capture) {
        // 静音和响度分析必须正常结束，不能用半段日志进行导出。
        const res = await Promise.race([api.runCapture(task.id, op.args), signal])
        const text = res.text || ''
        if (!res.ok || !text.trim()) {
          throw res.error instanceof Error ? res.error : new Error('探测失败')
        }
        if (op.dynamic === 'splitSegments') {
          const extra = buildSplitOps(task, text)
          // 同批次早先已完成的分段也要避让，开启覆盖时尤其如此。
          const reserved = reservedPaths()
          for (const key of task.batchPaths) reserved.add(key)
          reserveOutputs(extra, reserved, task.plan.overwrite)
          for (const op of extra) task.batchPaths.add(pathKey(op.output))
          ops.push(...extra)
          totalWeight += extra.reduce((sum, e) => sum + (e.weight || 1), 0)
        } else if (op.parse === 'loudnorm') {
          const values = parseLoudnorm(text)
          measured = values && Object.values(values).every(Number.isFinite) ? values : {}
        }
        doneWeight += op.weight || 1
        patchTask(task.id, { progress: Math.min(99, (doneWeight / totalWeight) * 100) })
        continue
      }

      // 两遍法第二遍：把第一遍测到的值注入
      if (op.rebuild && measured) {
        op.args = op.rebuild(measured)
        op.args[op.args.length - 1] = op.output
      }

      const startedAt = Date.now()
      await Promise.race([
        api.run(task.id, op.args, {
          onProgress: (p) => {
            if (currentOp !== op || !aborters.has(task.id)) return
            const frac = typeof p.percent === 'number' ? p.percent / 100 : 0
            const pct = Math.min(99.5, ((doneWeight + (op.weight || 1) * frac) / totalWeight) * 100)
            const speed = Number(String(p.speed || '').replace('x', '')) || 0
            const elapsed = (Date.now() - startedAt) / 1000
            const eta = pct > 1 ? Math.max(0, (elapsed / pct) * (100 - pct)) : 0
            patchTask(task.id, { progress: pct, speed, eta })
          }
        }),
        signal
      ])

      doneWeight += op.weight || 1
      if (op.output) {
        outputs.push(op.output)
      }
      patchTask(task.id, { progress: Math.min(99.5, (doneWeight / totalWeight) * 100) })
    }

    if (!outputs.length) throw new Error('任务没有生成输出文件')
    const finalOutput = outputs.at(-1)
    const result = patchTask(task.id, {
      status: 'done',
      progress: 100,
      message: '完成',
      output: finalOutput,
      outputs,
      eta: 0
    })
    settle(task.id, result)

    // 频谱图/波形图：生成完直接在界面里显示，省得去目录里找
    if (task.featureId === 'visualize' && finalOutput) {
      try {
        const dataUrl = api.coverDataUrl(finalOutput)
        if (dataUrl) {
          setState({
            preview: {
              path: finalOutput,
              dataUrl,
              name: basename(finalOutput),
              file: task.input,
              kind: (task.plan && task.plan.kind) || 'spectrum',
              source: 'full'
            }
          })
        }
      } catch (_) {}
    }
  } catch (err) {
    fail(err)
  } finally {
    aborters.delete(task.id)
  }
}

/* ------------------------------ 控制 ------------------------------ */

/**
 * 取消任务：pending 直接标记已取消；running 立即发取消信号（任务马上收尾），
 * 同时请 preload 杀进程，双保险——宿主的 runFFmpeg 未必支持 kill。
 * @param {string} taskId 任务 id
 * @returns {boolean} 是否真的发起了取消
 */
export function cancel(taskId) {
  const task = getState().tasks.find((t) => t.id === taskId)
  if (!task) return false
  if (task.status === 'pending') {
    settle(taskId, patchTask(taskId, { status: 'canceled', message: '已取消', output: '', outputs: [] }))
    return true
  }
  if (task.status === 'running') {
    if (task.canceled) return false
    patchTask(taskId, { canceled: true, message: '正在取消…' })
    const entry = aborters.get(taskId)
    if (entry) entry.fire()
    const api = svc()
    if (api) {
      try {
        api.cancelTask(taskId)
      } catch (_) {}
    }
    return true
  }
  return false
}

// 一次性重建所选任务。使用新的进程标识，旧进程迟到的退出通知不影响重试。
function retryMatching(matches) {
  const tasks = getState().tasks
  const targets = tasks.filter((t) => matches(t) && ['failed', 'canceled'].includes(t.status))
  if (!targets.length) return false
  const reserved = reservedPaths(targets.map((t) => t.input))
  const replacements = new Map()
  try {
    for (const task of targets) {
      const ops = task.originOps.map((op) => ({ ...op, args: [...op.args] }))
      reserveOutputs(ops, reserved, task.plan.overwrite)
      const outputs = ops.map((op) => op.output).filter(Boolean)
      replacements.set(task.id, {
        ...task, id: nextId(), ops, batchPaths: reserved, outputs, output: outputs.at(-1) || '',
        status: 'pending', progress: 0, speed: 0, error: '', canceled: false, message: '', eta: 0
      })
    }
  } catch (err) {
    toast(err.message, 'error')
    return false
  }
  const retried = [...replacements.values()]
  for (const task of retried) task.waitPromise = deferred(task.id)
  setState({ tasks: tasks.map((t) => replacements.get(t.id) || t) })
  waitFor(retried).then(summarize)
  run()
  return true
}

export function retry(taskId) {
  return retryMatching((t) => t.id === taskId)
}

export function retryAll(status) {
  return retryMatching((t) => t.status === status)
}

export function cancelAll() {
  const tasks = getState().tasks
  // 一次撤掉所有排队项，空出的并行槽不会再启动新任务。
  setState({ tasks: tasks.map((task) => {
    if (task.status !== 'pending') return task
    const next = { ...task, status: 'canceled', output: '', outputs: [], message: '已取消' }
    settle(task.id, next)
    return next
  }) })
  for (const task of tasks) if (task.status === 'running') cancel(task.id)
}

/**
 * 清掉已完成/失败/取消的任务记录，正在跑的不动。
 * @returns {void} 无返回值
 */
export function clearFinished() {
  setState({ tasks: getState().tasks.filter((t) => t.status === 'pending' || t.status === 'running') })
}
