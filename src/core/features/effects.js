import * as A from '../args.js'
import { out, safeFormatFor, sourceFormat, effectiveBitrate, suffixField, bitrateAutoField } from './shared.js'

/** LUFS 档位：按钮与「下方提示」共用同一份说明，点哪档就显示哪档 */
const LUFS_PRESETS = [
  { value: -14, label: '-14', desc: '流媒体（Spotify / YouTube）常用，整体偏响' },
  { value: -16, label: '-16', desc: '播客常用档，Apple Podcasts 按 -16 归一' },
  { value: -18, label: '-18', desc: '推荐：音声 / ASMR，还留一点动态' },
  { value: -20, label: '-20', desc: '留更多动态，适合音乐 / 环境音' },
  { value: -23, label: '-23', desc: '广播标准 EBU R128，动态最大' }
]

/**
 * 提示行跟随当前数值：选到预设就显示该档说明，手输非预设值时给一句兜底。
 * @param {object} params 当前参数（读 targetLufs）
 * @returns {string} 一行提示文案
 */
function lufsHint(params) {
  const hit = LUFS_PRESETS.find((o) => o.value === Number(params.targetLufs))
  return hit ? hit.desc : '数值越大越响，没把握就用 -18'
}

const loudnessField = {
  key: 'targetLufs',
  label: '目标响度 (LUFS)',
  type: 'number',
  default: -18,
  min: -70,
  max: -5,
  step: 1,
  stepper: true,
  presets: LUFS_PRESETS.map((o) => ({ value: o.value, label: o.label, title: o.desc })),
  hint: lufsHint
}

export const edit = {
  id: 'edit',
  group: 'C',
  name: '综合处理',
  desc: '组合降噪、变速、增益、淡入淡出与响度处理，自定义顺序',
  tool: 'audio_edit',
  needsDuration: true,
  fields: [
    { key: 'steps', label: '处理顺序', type: 'steps', default: ['speed', 'gain', 'fade'], options: A.EDIT_STEPS,
      hint: '勾选步骤，用箭头调整先后顺序，最后统一编码。' },
    { key: 'strength', label: '降噪强度', type: 'select', default: 'medium', options: [
      { value: 'light', label: '轻' }, { value: 'medium', label: '中' }, { value: 'strong', label: '强' }
    ], showIf: (p) => p.steps?.includes('denoise') },
    { key: 'speed', label: '速度倍率', type: 'number', default: 1, min: 0.25, max: 4, step: 0.05, stepper: true,
      presets: [0.5, 0.75, 1, 1.25, 1.5, 2], showIf: (p) => p.steps?.includes('speed') },
    { key: 'gainDb', label: '增益 (dB)', type: 'number', default: 0, min: -30, max: 30, step: 0.5, stepper: true, showIf: (p) => p.steps?.includes('gain') },
    { key: 'fadeIn', label: '淡入 (秒)', type: 'number', default: 0, min: 0, max: 60, step: 0.5, showIf: (p) => p.steps?.includes('fade') },
    { key: 'fadeOut', label: '淡出 (秒)', type: 'number', default: 0, min: 0, max: 60, step: 0.5, showIf: (p) => p.steps?.includes('fade') },
    { ...loudnessField, showIf: (p) => p.steps?.includes('normalize') },
    sourceFormat,
    bitrateAutoField,
    { key: 'artist', label: '艺术家', type: 'text', default: '', placeholder: '留空不改' },
    { key: 'album', label: '专辑', type: 'text', default: '', placeholder: '留空不改' },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format && params.format !== 'source' ? params.format : safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format), { suffix: params.suffix || '_edit' })
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.edit({
              input,
              output,
              speed: Number(params.speed) || 1,
              gainDb: Number(params.gainDb) || 0,
              fadeIn: Number(params.fadeIn) || 0,
              fadeOut: Number(params.fadeOut) || 0,
              duration: Number(info.duration) || 0,
              format,
              steps: params.steps,
              strength: params.strength,
              targetLufs: params.targetLufs,
              tags: { artist: params.artist, album: params.album },
              bitrate: effectiveBitrate(params.bitrate, info),
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: '综合处理'
          }
        ]
      }
    })
  }
}

export const normalize = {
  id: 'normalize',
  group: 'C',
  name: '响度标准化',
  desc: '按 LUFS 统一响度，两遍法更准',
  tool: 'audio_normalize',
  needsDuration: true,
  fields: [
    loudnessField,
    { key: 'truePeak', label: '真峰值 (dBTP)', type: 'number', default: -3, min: -9, max: 0, step: 0.5 },
    { key: 'lra', label: '响度范围 LRA', type: 'number', default: 11, min: 1, max: 50, step: 1 },
    { key: 'twoPass', label: '两遍法（多跑一次但更准）', type: 'switch', default: true },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format || safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format), { suffix: params.suffix || '_norm' })
      const common = {
        input,
        output,
        targetLufs: Number(params.targetLufs) || -18,
        truePeak: Number(params.truePeak),
        lra: Number(params.lra),
        format,
        bitrate: params.bitrate,
        threadCount: params.threadCount
      }
      const ops = []
      if (params.twoPass) {
        ops.push({
          type: 'ffmpeg',
          args: A.loudnormAnalyze(common),
          output: '',
          weight: 0.25,
          label: '测量响度',
          capture: true,
          parse: 'loudnorm'
        })
      }
      ops.push({
        type: 'ffmpeg',
        args: A.loudnormApply({ ...common, measured: {} }),
        rebuild: (m) => A.loudnormApply({ ...common, measured: m || {} }),
        output,
        weight: params.twoPass ? 0.75 : 1,
        label: '标准化'
      })
      return { input, ops }
    })
  }
}

export const denoise = {
  id: 'denoise',
  group: 'C',
  name: 'FFT 降噪',
  desc: '滤掉底噪与低频轰鸣',
  tool: 'audio_denoise',
  fields: [
    { key: 'strength', label: '强度', type: 'select', default: 'medium', options: [
      { value: 'light', label: '轻（保留细节）' },
      { value: 'medium', label: '中（推荐）' },
      { value: 'strong', label: '重（可能发闷）' }
    ] },
    { key: 'highpass', label: '高通 (Hz)', type: 'number', default: 70, min: 0, max: 500, step: 10 },
    { key: 'lowpass', label: '低通 (Hz)', type: 'number', default: 16000, min: 2000, max: 22000, step: 500 },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format || safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format), { suffix: params.suffix || '_dn' })
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.denoise({
              input,
              output,
              strength: params.strength,
              highpass: params.highpass,
              lowpass: params.lowpass,
              format,
              bitrate: params.bitrate,
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: '降噪'
          }
        ]
      }
    })
  }
}

export const fade = {
  id: 'fade',
  hidden: true,
  group: 'B',
  name: '淡入淡出',
  desc: '给首尾加淡入淡出包边',
  tool: 'audio_edit',
  needsDuration: true,
  fields: [
    { key: 'fadeIn', label: '淡入 (秒)', type: 'number', default: 2, min: 0, max: 60, step: 0.5 },
    { key: 'fadeOut', label: '淡出 (秒)', type: 'number', default: 3, min: 0, max: 60, step: 0.5 },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format || safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format), { suffix: params.suffix || '_fade' })
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.edit({
              input,
              output,
              fadeIn: params.fadeIn,
              fadeOut: params.fadeOut,
              duration: Number(info.duration) || 0,
              format,
              bitrate: params.bitrate,
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: '淡入淡出'
          }
        ]
      }
    })
  }
}

export const speed = {
  id: 'speed',
  hidden: true,
  group: 'C',
  name: '变速不变调',
  desc: '改变播放速度，音高保持不变',
  tool: 'audio_edit',
  needsDuration: true,
  fields: [
    {
      key: 'speed',
      label: '速度倍率',
      type: 'number',
      default: 1.25,
      min: 0.5,
      max: 2,
      step: 0.05,
      stepper: true,
      presets: [
        { value: 0.5, label: '0.5x' },
        { value: 0.75, label: '0.75x' },
        { value: 1, label: '1x' },
        { value: 1.25, label: '1.25x' },
        { value: 1.5, label: '1.5x' },
        { value: 2, label: '2x' }
      ],
      hint: '1 为原速；0.5x 放慢一半，2x 快一倍，音高始终不变。可手动输入（步长 0.05）或点下面的常用倍率'
    },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format || safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format), { suffix: params.suffix || `_${params.speed}x` })
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.edit({
              input,
              output,
              speed: Number(params.speed) || 1,
              format,
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: `变速 ${params.speed}x`
          }
        ]
      }
    })
  }
}

export const gain = {
  id: 'gain',
  hidden: true,
  group: 'C',
  name: '音量增益',
  desc: '整体加减 dB，超过 +6dB 自动限幅',
  tool: 'audio_edit',
  fields: [
    { key: 'gainDb', label: '增益 (dB)', type: 'number', default: 3, min: -30, max: 30, step: 0.5 },
    suffixField
  ],
  build(inputs, params, infos) {
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = params.format || safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format), { suffix: params.suffix || `_${params.gainDb}dB` })
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.edit({
              input,
              output,
              gainDb: Number(params.gainDb) || 0,
              format,
              threadCount: params.threadCount
            }),
            output,
            weight: 1,
            label: `增益 ${params.gainDb}dB`
          }
        ]
      }
    })
  }
}
