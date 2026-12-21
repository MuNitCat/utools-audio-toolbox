import * as A from '../args.js'
import { CONTAINERS } from '../args.js'
import { resolveOutput, stripExt, basename } from '../paths.js'
import { out, safeFormatFor, formatField, sourceFormat, bitrateField, effectiveBitrate, suffixField, bitrateAutoField } from './shared.js'

/** MP3 VBR 档位：V0 最高 → V9 最小，括号里是 LAME 的典型码率 */
const MP3_QUALITY_OPTIONS = [
  { value: '', label: '跟随码率' },
  { value: '0', label: 'V0 最高 ~245k' },
  { value: '1', label: 'V1 ~225k' },
  { value: '2', label: 'V2 推荐 ~190k' },
  { value: '3', label: 'V3 ~175k' },
  { value: '4', label: 'V4 ~165k' },
  { value: '5', label: 'V5 均衡 ~130k' },
  { value: '6', label: 'V6 ~115k' },
  { value: '7', label: 'V7 ~100k' },
  { value: '8', label: 'V8 ~85k' },
  { value: '9', label: 'V9 最小 ~65k' }
]

/**
 * MP3 质量字段：只在目标是 mp3 时出现，统一用下拉（选项超过 4 个，卡片网格放不下）。
 * 选了 V 档就走可变码率，上面的「码率」会被 codecArgs 忽略。
 */
const qualityField = {
  key: 'quality',
  label: 'MP3 质量 VBR',
  type: 'select',
  ui: 'dropdown',
  default: '',
  options: MP3_QUALITY_OPTIONS,
  showIf: (p, ctx) => p.format === 'mp3' || (p.format === 'source' && ctx.files.some((f) => f.info.ext === 'mp3')),
  hint: 'V0 质量最高，V9 文件最小；选 V 档会忽略上面的「码率」，「跟随码率」则按 -b:a 定码率'
}

/**
 * 「音轨处理」下方的提示：直接显示已载入文件的音轨数（probe 的 audioStreams）。
 * @param {object} _params 未使用，保留是为了与 hint(params, ctx) 的统一签名
 * @param {{files?: object[]}} [ctx] 已载入文件（含 probe 结果）
 * @returns {string} 一行提示文案
 */
function trackHint(_params, ctx) {
  const counts = ((ctx && ctx.files) || [])
    .map((f) => Number(f && f.info && f.info.audioStreams))
    .filter((n) => Number.isFinite(n) && n > 0)
  if (!counts.length) return '添加视频后这里会显示音轨数量'
  const min = Math.min(...counts)
  const max = Math.max(...counts)
  if (min !== max) return `音轨数量不一致：${min} ~ ${max} 条`
  if (min === 1) return '检测到 1 条音轨，只能导出这一条'
  return `检测到 ${min} 条音轨`
}

/**
 * 已载入文件是否「确定只有一条音轨」。
 *
 * 只有全部探测成功且 audioStreams 都是 1 才算确定：多轨文件混进来时不能锁，
 * 无法确认音轨数时保留所有选项。
 * @param {{files?: object[]}} [ctx] 已载入文件（带 probe 的 info）
 * @returns {boolean} true 表示「逐条导出 / 混合一条」没有意义
 */
function singleTrackOnly(ctx) {
  const counts = ((ctx && ctx.files) || [])
    .map((f) => (f && f.info && f.info.ok ? Number(f.info.audioStreams) : NaN))
    .filter((n) => Number.isFinite(n) && n > 0)
  return counts.length > 0 && counts.length === ctx.files.length && counts.every((n) => n === 1)
}

/**
 * 无损格式在界面上没有码率可显示，给个占位；有损给常用值。
 * @param {string} format CONTAINERS 的键
 * @returns {number|string} 建议码率，无损返回「—」
 */
function defaultBitrate(format) {
  const c = CONTAINERS[format]
  if (!c || !c.lossy) return '—'
  if (format === 'opus') return 96
  return 192
}

const sampleRateField = {
  key: 'sampleRate', label: '采样率', type: 'select', default: '',
  options: [
    { value: '', label: '原样', title: '保持原采样率' },
    ...[8000, 11025, 16000, 22050, 32000, 44100, 48000, 96000].map((hz) => ({
      value: String(hz), label: String(hz / 1000) + 'k'
    }))
  ]
}

const channelsField = {
  key: 'channels', label: '声道', type: 'select', default: '',
  options: [
    { value: '', label: '原样', title: '保持原声道' },
    { value: '1', label: '单声道' },
    { value: '2', label: '立体声' }
  ]
}

export const convert = {
  id: 'convert',
  group: 'A',
  name: '格式转换',
  desc: '格式互转、压缩、重采样与声道调整',
  tool: 'audio_convert',
  fields: [
    { ...sourceFormat, default: 'm4a', hint: '压缩或重采样时选「随源」，再调整下方参数。' },
    { key: 'compression', integer: true, label: 'FLAC 压缩等级', type: 'number', default: 5, min: 0, max: 12, step: 1,
      showIf: (p, ctx) => p.format === 'flac' || (p.format === 'source' && ctx.files.some((f) => f.info.ext === 'flac')) },
    // 默认「原样」：不指定码率就沿用源文件自己的码率，避免把 320k 的源默认压成 192k
    bitrateAutoField,
    qualityField,
    sampleRateField,
    channelsField,
    { key: 'copy', label: '同编码直转（不重编码，最快）', type: 'switch', default: false },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format && params.format !== 'source' ? params.format : safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format))
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.convert({
              input,
              output,
              format,
              bitrate: effectiveBitrate(params.bitrate, info),
              quality: params.quality,
              compression: params.compression,
              sampleRate: params.sampleRate,
              channels: params.channels,
              copy: Boolean(params.copy),
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: `转换 → ${format.toUpperCase()}`
          }
        ]
      }
    })
  }
}

export const extract = {
  id: 'extract',
  group: 'A',
  name: '视频提取音频',
  desc: '把视频里的音轨单独导出成音频',
  tool: 'audio_extract',
  fields: [
    {
      key: 'trackMode',
      label: '音轨处理',
      type: 'select',
      ui: 'segment',
      default: 'first',
      options: [
        { value: 'first', label: '仅第一条', title: '只导出第一条音轨' },
        {
          value: 'all',
          label: '逐条导出',
          title: '每条音轨各导出一个文件，命名 原名_1/2…',
          disabledTitle: '已载入的视频都只有 1 条音轨'
        },
        {
          value: 'mix',
          label: '混合一条',
          title: '把所有音轨混成一条（需要重编码）',
          disabledTitle: '已载入的视频都只有 1 条音轨'
        }
      ],
      // 只有一个音轨时后两项没有意义：禁用掉，值也会被 Params 自动拨回「仅第一条」
      optionDisabled: (option, _params, ctx) => singleTrackOnly(ctx) && option.value !== 'first',
      hint: trackHint
    },
    {
      key: 'copy',
      label: '直接复制音轨（不重编码，最快）',
      type: 'switch',
      default: false,
      showIf: (p) => p.trackMode !== 'mix',
      hint: '要求源编码与目标容器兼容,不兼容会直接报错, mp4→m4a、mkv(opus)→opus'
    },
    formatField('m4a'),
    bitrateAutoField,
    qualityField,
    sampleRateField,
    channelsField,
    suffixField
  ],
  build(inputs, params, infos) {
    const mode = params.trackMode || 'first'
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format || 'm4a'
      const ext = A.outputExtOf(format)
      // 未探测到音轨数时按单音轨处理
      const tracks = Math.max(1, Number(info.audioStreams) || 1)
      const common = {
        input,
        format,
        bitrate: effectiveBitrate(params.bitrate, info),
        quality: params.quality,
        sampleRate: params.sampleRate,
        channels: params.channels,
        copy: Boolean(params.copy),
        threadCount: params.threadCount
      }

      // 逐条导出：每条音轨一个文件，命名 原名{suffix}_1 / _2 …
      if (mode === 'all' && tracks > 1) {
        const base = stripExt(info.name || basename(input))
        const stem = `${base}${params.suffix || ''}`
        const ops = []
        for (let track = 0; track < tracks; track += 1) {
          const output = resolveOutput(input, {
            dir: params.outputDir || '',
            name: `${stem}_${track + 1}`,
            ext,
            overwrite: Boolean(params.overwrite)
          })
          ops.push({
            type: 'ffmpeg',
            args: A.extractAudio({ ...common, output, track }),
            output,
            weight: 1,
            label: `提取音轨 ${track + 1}`
          })
        }
        return { input, ops, outputs: ops.map((op) => op.output) }
      }

      const output = out(input, params, ext)
      const mixing = mode === 'mix' && tracks > 1
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.extractAudio({ ...common, output, mix: mixing, trackCount: tracks }),
            output,
            weight: 1,
            label: mixing ? `混合 ${tracks} 条音轨 → ${format.toUpperCase()}` : `提取音频 → ${format.toUpperCase()}`
          }
        ]
      }
    })
  }
}

export const compress = {
  id: 'compress',
  hidden: true,
  group: 'A',
  name: '码率压缩',
  desc: '保持原格式，降低码率或调整压缩等级',
  tool: 'audio_convert',
  fields: [
    bitrateField,
    qualityField,
    { key: 'compression', integer: true, label: 'FLAC 压缩等级', type: 'number', default: 5, min: 0, max: 12, step: 1, showIf: (p) => p.format === 'flac' },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format))
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.convert({
              input,
              output,
              format,
              bitrate: effectiveBitrate(params.bitrate, info),
              quality: params.quality,
              compression: params.compression,
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: `压缩 → ${effectiveBitrate(params.bitrate, info) || defaultBitrate(format)}k`
          }
        ]
      }
    })
  }
}

export const resample = {
  id: 'resample',
  hidden: true,
  group: 'C',
  name: '重采样 / 声道',
  desc: '统一采样率与声道数，便于合并与入库',
  tool: 'audio_convert',
  fields: [
    { ...sampleRateField, default: '48000' },
    { ...channelsField, default: '2' },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format || safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format), { suffix: params.suffix || '_resampled' })
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.convert({
              input,
              output,
              format,
              sampleRate: params.sampleRate,
              channels: params.channels,
              bitrate: params.bitrate,
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: `重采样 ${params.sampleRate || '原样'}Hz / ${params.channels || '原'}ch`
          }
        ]
      }
    })
  }
}
