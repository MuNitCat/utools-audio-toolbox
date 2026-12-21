/** 用手动完成的模拟进程控制先后次序，不依赖计时器碰运气。 */
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { getState, removeFile, reset, subscribe } from '../../src/core/store.js'
import { addPaths, cancelProbing } from '../../src/core/ingest.js'
import { cancel, enqueue, retry, setConcurrency, waitFor } from '../../src/core/queue.js'

const files = Array.from({ length: 6 }, (_, i) => ({
  path: '/in/' + i + '.wav', info: { ok: true, ext: 'wav', duration: 30 }
}))
const processes = []
const removed = []
const killed = []
const api = {
  exists: () => false,
  run: (id, args, { onProgress }) => new Promise((resolve, reject) => {
    processes.push({ id, args, onProgress, resolve, reject })
  }),
  removeFile: (file) => removed.push(file),
  cancelTask: (id) => killed.push(id),
  notify: () => {},
  isDir: (dir) => dir === '/dir'
}
global.window = { audioServices: api, setTimeout: () => {} }

const transitions = []
let running = false
const off = subscribe(() => {
  if (running !== getState().running) transitions.push(running = getState().running)
})
assert.equal(setConcurrency(0), 1)
const batch = enqueue({ featureId: 'convert', files })
assert.equal(processes.length, 1)
assert.equal(setConcurrency(10), 4)
assert.equal(processes.length, 4)
const unaffected = getState().tasks[1]
processes[0].onProgress({ percent: 60 })
assert.equal(getState().tasks[1], unaffected)
assert.equal(getState().tasks[0].progress, 60)
setConcurrency(1)
assert.ok(cancel(batch[5].id))
assert.ok(cancel(batch[0].id))
assert.equal(cancel(batch[0].id), false)
assert.deepEqual(killed, [batch[0].id])
await tick()
processes[0].onProgress({ percent: 90 })
processes[0].resolve()
assert.equal(getState().tasks[0].progress, 0)
for (let i = 1; i <= 3; i++) {
  processes[i].resolve()
  await tick()
  assert.equal(processes.length, i < 3 ? 4 : 5)
}
processes[4].resolve()
const final = await waitFor(batch)
assert.deepEqual(final.map((t) => t.status), ['canceled', 'done', 'done', 'done', 'done', 'canceled'])
assert.deepEqual(final[0].outputs, [])
assert.equal(final[4].progress, 100)
assert.deepEqual(transitions, [true, false])
off()

// 后端报告目标文件没有变化时，失败清理必须保留已有结果。
const kept = removed.length
const unchanged = enqueue({ featureId: 'convert', files: files.slice(0, 1), params: { overwrite: true } })
processes.at(-1).reject(Object.assign(new Error('未更新'), { preserveOutput: true }))
assert.equal((await waitFor(unchanged))[0].status, 'failed')
assert.equal(removed.length, kept)
processes.length = 0

// 多段任务在第二段失败。重试应重新执行第一段，原批次快照不跟着改变。
const parts = enqueue({ featureId: 'split', files: files.slice(0, 1), params: { mode: 'count', count: 3 } })
processes[0].resolve()
await tick()
processes[1].reject(new Error('输出校验失败'))
const [failed] = await waitFor(parts)
assert.equal(failed.status, 'failed')
assert.match(failed.error, /输出校验失败/)
assert.deepEqual(removed.slice(-2).sort(), parts[0].outputs.slice(0, 2).sort())
assert.ok(retry(failed.id))
assert.equal(retry(failed.id), false)
const restarted = getState().tasks.at(-1)
assert.notEqual(restarted.id, failed.id)
assert.deepEqual(processes[2].args, processes[0].args)
for (let i = 2; i < 5; i++) {
  processes[i].resolve()
  await tick()
}
assert.equal((await waitFor([restarted]))[0].outputs.length, 3)
assert.equal((await waitFor(parts))[0].status, 'failed')

reset()
const scans = []
api.probeMany = (paths, emit) => new Promise((resolve, reject) => scans.push({ paths, emit, resolve, reject }))
api.listMedia = async () => ['/a', '/a', '/b']
const old = addPaths(['/dir', '/a'])
await tick()
assert.deepEqual(scans[0].paths, ['/a', '/b'])
removeFile('/a')
const next = addPaths(['/a', '/b'])
assert.equal(getState().scanning, 2)
assert.deepEqual(scans[1].paths, ['/a'])
scans[1].emit({ path: '/a', ok: true, name: '新文件' })
scans[1].resolve()
await next
scans[0].emit({ path: '/a', ok: true, name: '旧文件' })
scans[0].emit({ path: '/b', ok: false, error: '损坏' })
await tick()
scans[0].emit({ path: '/b', ok: true })
scans[0].resolve()
await old
assert.equal(getState().files.find((f) => f.path === '/a').info.name, '新文件')
assert.equal(getState().files.find((f) => f.path === '/b').error, '损坏')
assert.equal(await addPaths(['/a']), 0)

const failedScan = addPaths(['/c', '/d'])
scans[2].emit({ path: '/c', ok: true })
scans[2].reject(new Error('读取中断'))
await failedScan
scans[2].emit({ path: '/d', ok: true })
await tick()
assert.deepEqual(getState().files.map((f) => f.path).sort(), ['/a', '/b', '/c'])
const listing = addPaths(['/dir'])
cancelProbing()
assert.equal(await listing, 0)
assert.equal(getState().probing, 0)
assert.equal(getState().scanning, 0)
console.log('✓ 动态并行、单项取消、迟到回调、多段失败清理与重试、交错导入通过')
