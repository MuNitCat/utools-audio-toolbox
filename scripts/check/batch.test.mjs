/** 用模拟桥接验证批次状态、路径预留、预设和实际生成的参数。 */
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { useMediaInput } from '../../src/hooks/useMediaInput.js'
import { getState, reset } from '../../src/core/store.js'
import { addPaths, cancelProbing } from '../../src/core/ingest.js'
import { registerAllTools } from '../../src/core/mcp.js'
import { TOOL_DEFS } from '../../src/core/tool-schemas.js'
import { FEATURES, getFeature, restoreFeature, defaultParams, DEFAULT_HIDDEN_FEATURES } from '../../src/core/features.js'
import { buildTasks, cancelAll, enqueue, retryAll, waitFor, setConcurrency } from '../../src/core/queue.js'
import { checkedOutputDir } from '../../src/core/output.js'
import { sortByName } from '../../src/core/paths.js'
import { decodePresets, presetParams } from '../../src/core/presets.js'
import { validateParams } from '../../src/core/params.js'

const api = {
  exists: () => false,
  isDir: () => false,
  cancelTask: () => true,
  removeFile: () => ({ ok: true }),
  notify: () => {}
}
global.window = { audioServices: api, setTimeout: () => {} }
const files = ['/a/track.flac', '/b/track.flac', '/c/track.flac'].map((path) => ({
  path, info: { ok: true, duration: 75, ext: 'flac', codec: 'flac', hasCover: true, tags: { title: path } }
}))
const job = (featureId, patch, items = files) => ({
  featureId, files: items, params: { ...defaultParams(getFeature(featureId)), outputDir: '/out', ...patch }
})
const ops = (...args) => buildTasks(job(...args)).flatMap((t) => t.ops)
const value = (args, flag) => args[args.indexOf(flag) + 1]

// 取得真实拖放回调，模拟资源管理器给出的文件列表和仅有文件项的情况。
let media
renderToString(React.createElement(function MediaInput() {
  media = useMediaInput()
  return null
}))
const dragged = new File(['a'], '音轨.mp4')
const original = 'e:\\Telegram Desktop\\音轨.mp4'
const canonical = 'E:\\Telegram Desktop\\音轨.mp4'
api.pathForFile = (file) => file === dragged ? original : ''
api.probeMany = async (paths, emit) => {
  assert.deepEqual(paths, [original])
  emit({ path: canonical, ok: true }, 0, 1)
}
const dragEvent = (data) => ({ dataTransfer: { types: ['Files'], ...data }, preventDefault() {} })
const over = dragEvent({})
media.handleOver(over)
assert.equal(over.dataTransfer.dropEffect, 'copy')
await media.handleDrop(dragEvent({ files: [dragged] }))
assert.equal(getState().files[0].path, original)
assert.equal(getState().files[0].info.path, canonical)
assert.equal(getState().probing, 0)
await media.handleDrop(dragEvent({ files: [dragged] }))
assert.match(getState().toast.message, /已在列表/)
reset()
await media.handleDrop(dragEvent({ files: [], items: [{ kind: 'file', getAsFile: () => dragged }] }))
assert.equal(getState().files[0].info.ok, true)
reset()
await media.handleDrop(dragEvent({ types: ['text/plain'] }))
assert.equal(getState().toast, null)
await media.handleDrop(dragEvent({ files: [{ path: original }] }))
assert.equal(getState().files.length, 0)
assert.match(getState().toast.message, /文件选择框/)
reset()

let finish
api.probeMany = async (paths, emit) => {
  emit({ path: paths[0], ok: true })
  await new Promise((resolve) => { finish = resolve })
  emit({ path: paths[1], canceled: true })
}
api.cancelProbe = () => finish()
const reading = addPaths(['/a', '/b'])
assert.equal(getState().scanning, 1)
cancelProbing()
await reading
assert.equal(getState().probing, 0)
assert.equal(getState().scanning, 0)
assert.deepEqual(getState().files.map((f) => f.path), ['/a'])
assert.throws(() => checkedOutputDir({ mode: 'custom' }), /目录/)
assert.deepEqual(sortByName([{ path: 'a10' }, { path: 'a2' }]).map((f) => f.path), ['a2', 'a10'])
assert.equal(FEATURES.filter((f) => !f.hidden && !DEFAULT_HIDDEN_FEATURES.includes(f.id)).length, 10)

assert.equal(restoreFeature({ lastFeature: 'clip' }), 'clip')
assert.equal(restoreFeature({ lastFeature: 'visualize', hiddenFeatures: [] }), 'visualize')
assert.equal(restoreFeature({ lastFeature: 'extract', hiddenFeatures: ['extract'] }), 'extract')
for (const lastFeature of ['unknown', 'visualize', 'gain', 'split']) {
  assert.equal(restoreFeature({ lastFeature, hiddenFeatures: ['split', 'visualize'] }), 'convert')
}
for (const feature of FEATURES) {
  validateParams(feature, defaultParams(feature), files)
  if (feature.hidden) continue
  for (const field of feature.fields.filter((f) => f.type === 'number')) {
    const schema = TOOL_DEFS[feature.tool].inputSchema.properties[field.key]
    if (!schema) continue
    assert.deepEqual([schema.minimum, schema.maximum], [field.min, field.max])
  }
}
assert.throws(() => ops('clip', { start: '1:60' }), /起点/)
assert.throws(() => ops('clip', { start: '75' }), /起点/)
assert.throws(() => ops('clip', { duration: '' }), /时长/)
assert.ok(!ops('clip', { endMode: 'eof' })[0].args.includes('-t'))
assert.match(value(ops('clip', { endMode: 'eof', start: '2', fadeOut: 3 })[0].args, '-af'), /st=70.000:d=3/)
assert.throws(() => ops('convert', { bitrate: 999 }), /码率/)
assert.throws(() => ops('convert', { format: 'bad' }), /格式/)
assert.throws(() => ops('split', { mode: 'count', count: 2.5 }), /整数/)
assert.throws(() => ops('edit', { steps: ['speed', 'speed'] }), /处理顺序/)
assert.throws(() => ops('edit', { speed: 'auto' }), /速度/)
assert.equal(value(ops('convert', { sampleRate: 22050, channels: 1 })[0].args, '-ar'), '22050')
assert.equal(presetParams(getFeature('convert'), { bitrate: 999 }).bitrate, 'auto')
assert.equal(presetParams(getFeature('clip'), { start: '1:90' }).start, '00:00')

const converted = ops('convert')
assert.deepEqual(converted.map((op) => op.output), ['/out/track.m4a', '/out/track (1).m4a', '/out/track (2).m4a'])
assert.ok(converted.every((op) => op.args.at(-1) === op.output))
assert.ok(ops('convert', { format: 'source', overwrite: true, outputDir: '' }).every((op, i) => op.output !== files[i].path))
assert.ok(ops('merge', { format: 'flac', mode: 'copy' })[0].args.includes('-filter_complex'))
assert.throws(() => ops('merge', {}, files.slice(0, 1)), /合并/)
const parts = ops('split', { mode: 'duration', segmentSeconds: 30 })
assert.deepEqual(parts.slice(0, 3).map((op) => Number(value(op.args, '-t'))), [30, 30, 15])
assert.equal(new Set(parts.map((op) => op.output)).size, 9)
assert.equal(buildTasks(job('split', { mode: 'count' }, [{ path: '/a.wav', info: { ok: true } }]))[0].status, 'skipped')
for (const op of ops('metadata', { artist: '新歌手' })) {
  assert.ok(op.args.includes('artist=新歌手'))
  assert.ok(!op.args.some((arg) => arg.startsWith('title=')))
  assert.ok(op.args.includes('attached_pic'))
}
const steps = ['gain', 'speed', 'normalize']
const edit = getFeature('edit')
const saved = presetParams(edit, { steps, gainDb: 3, speed: 1.5, overwrite: true, outputDir: '/private' })
assert.equal(saved.overwrite, false)
assert.equal(saved.outputDir, '')
assert.equal(presetParams(getFeature('metadata'), { coverPath: '/a.jpg' }).coverPath, '')
const [loaded] = decodePresets(['bad', JSON.stringify({ id: 'edit', name: '播客', values: saved })])
assert.deepEqual(loaded.values.steps, steps)
const chain = value(ops('edit', loaded.values)[0].args, '-af')
assert.match(chain, /^volume=3dB,atempo=1.5000,loudnorm=/)
assert.throws(() => validateParams(getFeature('clip'), job('clip', { start: '3', endMode: 'end', end: '2' }).params, files), /终点/)

reset()
setConcurrency(1)
api.run = () => new Promise(() => {})
const canceled = enqueue(job('convert'))
cancelAll()
assert.ok((await waitFor(canceled)).every((t) => t.status === 'canceled'))
api.run = async () => { throw new Error('测试失败') }
retryAll('canceled')
assert.ok((await waitFor(getState().tasks)).every((t) => t.status === 'failed'))
api.run = async () => {}
retryAll('failed')
assert.ok((await waitFor(getState().tasks)).every((t) => t.status === 'done'))
assert.equal(getState().toast.message, '完成 3')
const one = enqueue(job('convert', {}, files.slice(0, 1)))
await waitFor(one)
assert.equal(getState().toast.message, '完成 1')
// 同一目录内两个同名输入，等待测量完成后也必须沿用预留的名称。
api.runCapture = async () => ({ ok: true, text: 'silence_start: 15\nsilence_end: 20' })
const dynamic = await waitFor(enqueue(job('split', { mode: 'silence', overwrite: true })))
const segmentPaths = dynamic.flatMap((t) => t.outputs)
assert.equal(new Set(segmentPaths).size, 6)
api.runCapture = async () => ({ ok: true, text: '{}' })
const written = []
api.run = async (id, args) => written.push(args.at(-1))
const normalized = await waitFor(enqueue(job('normalize')))
assert.equal(new Set(written).size, 3)
assert.deepEqual(written, normalized.map((t) => t.output))
// 从工具入口传入数字型采样率、未设置的可选参数和非法参数。
const tools = new Map()
registerAllTools((name, handler) => tools.set(name, handler))
api.probeMany = async (paths) => paths.map((path) => ({ ...files[0].info, path }))
const inputPaths = [files[0].path]
const convertedByTool = await tools.get('audio_convert')({ inputPaths, sampleRate: 44100, format: 'mp3' })
assert.equal(convertedByTool.succeeded, 1)
assert.equal(getState().tasks.at(-1).plan.sampleRate, '44100')
assert.equal(getState().tasks.at(-1).plan.bitrate, 'auto')
await assert.rejects(tools.get('audio_normalize')({ inputPaths, targetLufs: -2 }), /目标响度/)
await tools.get('audio_clip')({ inputPaths, start: '1' })
assert.equal(getState().tasks.at(-1).plan.endMode, 'eof')
console.log('✓ 取消读取、输出预留、切分、合并、标签、组合预设和批量重试通过')
