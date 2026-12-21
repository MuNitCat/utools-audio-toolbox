import * as A from '../args.js'
import { parseTimeInput, clockTag, planEvenSegments } from '../format.js'
import { numberedOutput } from '../paths.js'
import { svc, out, safeFormatFor, formatField, bitrateField, effectiveBitrate, suffixField } from './shared.js'

// 固定切分和静音探测后的动态切分共用命名、编码和微淡入淡出。
export function segmentOps(input, p, segs) {
  const format = p.format || 'flac'
  return segs.map((seg, idx) => {
    const output = numberedOutput(input, idx + 1, {
      dir: p.outputDir || '',
      ext: A.outputExtOf(format),
      timeRange: `${clockTag(seg.start)}_${clockTag(seg.end)}`
    })
    return {
      type: 'ffmpeg',
      args: A.splitSegment({
        input,
        output,
        start: seg.start,
        duration: seg.end - seg.start,
        fadeIn: p.fadeIn,
        fadeOut: p.fadeOut,
        format,
        bitrate: p.bitrate,
        threadCount: p.threadCount
      }),
      output,
      weight: 1,
      label: `切分 #${idx + 1}`
    }
  })
}

export const split = {
  id: 'split',
  group: 'B',
  name: '自动切分',
  desc: '按静音/时长/份数把长音声切成多段',
  tool: 'audio_split',
  needsDuration: true,
  fields: [
    { key: 'mode', label: '切分方式', type: 'select', ui: 'segment', default: 'silence', options: [
      { value: 'silence', label: '按静音', title: '检测静音间隙自动切分（推荐）' },
      { value: 'duration', label: '按时长', title: '按固定时长，末段保留余量' },
      { value: 'count', label: '按份数', title: '切成指定份数' }
    ] },
    { key: 'noise', label: '静音阈值 (dB)', type: 'number', default: -35, min: -60, max: -10, step: 1, showIf: (p) => p.mode === 'silence' },
    { key: 'minSilence', label: '最短静音 (秒)', type: 'number', default: 0.8, min: 0.2, max: 10, step: 0.1, showIf: (p) => p.mode === 'silence' },
    { key: 'minSegment', label: '最短片段 (秒)', type: 'number', default: 3, min: 1, max: 600, step: 1, showIf: (p) => p.mode === 'silence' },
    { key: 'pad', label: '静音留边 (秒)', type: 'number', default: 0.15, min: 0, max: 3, step: 0.05, showIf: (p) => p.mode === 'silence' },
    { key: 'segmentSeconds', label: '每段时长 (秒)', type: 'number', default: 600, min: 10, max: 7200, step: 10, showIf: (p) => p.mode === 'duration' },
    { key: 'count', integer: true, label: '份数', type: 'number', default: 4, min: 2, max: 200, step: 1, showIf: (p) => p.mode === 'count' },
    formatField('flac'),
    { key: 'fadeIn', label: '段首微淡入 (秒)', type: 'number', default: 0.08, min: 0, max: 1, step: 0.01 },
    { key: 'fadeOut', label: '段尾微淡出 (秒)', type: 'number', default: 0.15, min: 0, max: 1, step: 0.01 }
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const duration = Number(info.duration) || 0

      if (params.mode === 'duration' || params.mode === 'count') {
        const segs = planEvenSegments(duration, params.mode === 'count'
          ? { count: params.count } : { segmentSeconds: params.segmentSeconds })
        if (!segs.length) return { input, ops: [], skip: '时长未知或切分参数无效' }
        const ops = segmentOps(input, params, segs)
        return { input, ops, outputs: ops.map((op) => op.output) }
      }

      // 静音模式：先探测（第一阶段），第二阶段的切点由运行时动态生成
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.silenceDetect({ input, noise: params.noise, minSilence: params.minSilence }),
            output: '',
            weight: 0.2,
            label: '检测静音',
            capture: true,
            parse: 'silence',
            dynamic: 'splitSegments',
            params
          }
        ]
      }
    })
  }
}

export const trimSilence = {
  id: 'trimSilence',
  group: 'B',
  name: '去首尾静音',
  desc: '掐掉开头结尾的空白',
  tool: 'audio_trim_silence',
  fields: [
    { key: 'threshold', label: '静音阈值 (dB)', type: 'number', default: -40, min: -60, max: -10, step: 1 },
    { key: 'keepEdge', label: '保留边缘静音 (秒)', type: 'number', default: 0.1, min: 0, max: 3, step: 0.05 },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format || safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format), { suffix: params.suffix || '_trimmed' })
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.trimSilence({
              input,
              output,
              threshold: params.threshold,
              keepEdge: params.keepEdge,
              format,
              bitrate: params.bitrate,
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: '去首尾静音'
          }
        ]
      }
    })
  }
}

export const clip = {
  id: 'clip',
  group: 'B',
  name: '时间裁剪',
  desc: '截取指定区间，可选淡入淡出',
  tool: 'audio_clip',
  needsDuration: true,
  fields: [
    { key: 'start', label: '起点', type: 'time', default: '00:00' },
    { key: 'endMode', label: '截止方式', type: 'select', default: 'duration', options: [
      { value: 'duration', label: '按时长' },
      { value: 'end', label: '按终点' },
      { value: 'eof', label: '到末尾' }
    ] },
    { key: 'duration', label: '时长', type: 'time', default: '00:30', showIf: (p) => p.endMode === 'duration' },
    { key: 'end', label: '终点', type: 'time', default: '', showIf: (p) => p.endMode === 'end' },
    { key: 'fadeIn', label: '淡入 (秒)', type: 'number', default: 0, min: 0, max: 30, step: 0.1 },
    { key: 'fadeOut', label: '淡出 (秒)', type: 'number', default: 0, min: 0, max: 30, step: 0.1 },
    { key: 'copy', label: '流复制（快，但切点不精确）', type: 'switch', default: false },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(params.format || format), { suffix: params.suffix || '_clip' })
      const start = parseTimeInput(params.start)
      const duration = params.endMode === 'duration' ? parseTimeInput(params.duration) : 0
      const end = params.endMode === 'end' ? parseTimeInput(params.end) : 0
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.clip({
              input,
              output,
              start,
              duration,
              end,
              sourceDuration: info.duration,
              fadeIn: params.fadeIn,
              fadeOut: params.fadeOut,
              format: params.format || format,
              copy: Boolean(params.copy),
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: '裁剪'
          }
        ]
      }
    })
  }
}

export const merge = {
  id: 'merge',
  group: 'B',
  name: '合并拼接',
  desc: '把多个文件按顺序合成一个',
  tool: 'audio_merge',
  multi: true,
  fields: [
    formatField('m4a'),
    bitrateField,
    { key: 'mode', label: '模式', type: 'select', default: 'auto', options: [
      { value: 'auto', label: '自动（能直连就直连）' },
      { value: 'reencode', label: '强制重编码' }
    ], hint: '自动模式仅在格式与编码参数兼容时直连，FLAC 始终重编码。' },
    { key: 'name', label: '输出文件名', type: 'text', default: '', placeholder: '留空用第一个文件名' }
  ],
  build(inputs, params, infos) {
    if (!inputs.length) return []
    const api = svc()
    const format = params.format || 'm4a'
    const first = inputs[0]
    const output = out(first, { ...params, suffix: params.suffix || '_merged' }, A.outputExtOf(format), {
      name: params.name || ''
    })

    const sameParams =
      inputs.every((_, i) => {
        const info = infos[i] || {}
        const ref = infos[0] || {}
        return (
          info.sampleRate === ref.sampleRate &&
          info.channels === ref.channels &&
          info.codec === ref.codec
        )
      }) && inputs.every((_, i) => ((infos[i] || {}).ext || '') === ((infos[0] || {}).ext || ''))

    // FLAC 的 concat + copy 会写出错误的 STREAMINFO 总采样数（只有第一段），
    // 播放器会把时长当成分段长度 —— 所以 flac 一律重编码（无损，代价可控）。
    const compatible = sameParams && infos.every((info) => info.ext === format && safeFormatFor(info) === format && !info.hasVideo)
    const useCopy = format !== 'flac' && compatible && params.mode !== 'reencode'

    let args
    if (useCopy) {
      // concat 列表由 preload 从已授权路径拼装（makeConcatList 逐条过白名单），
      // 渲染层不再有「任意文本写临时目录」的接口
      const listFile = api.makeConcatList(inputs)
      args = A.mergeCopy({ listFile, output, format, threadCount: params.threadCount })
    } else {
      args = A.mergeReencode({
        inputs,
        output,
        format,
        bitrate: effectiveBitrate(params.bitrate, infos[0]),
        threadCount: params.threadCount
      })
    }

    return [
      {
        input: first,
        ops: [
          {
            type: 'ffmpeg',
            args,
            output,
            weight: 1,
            label: useCopy ? '合并（流复制）' : '合并（重编码）'
          }
        ]
      }
    ]
  }
}
