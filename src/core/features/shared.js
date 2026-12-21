import { FORMAT_KEYS, CONTAINERS } from '../args.js'
import { resolveOutput } from '../paths.js'

/** preload 桥接对象；SSR / 单测环境没有 window，返回 null 由调用方处理 */
export const svc = () => (typeof window !== 'undefined' ? window.audioServices : null)

/**
 * 解析输出路径。规则在 src/core/paths.js（原 preload/lib/paths.js，审核要求下沉），
 * 重名冲突的 `(1)(2)` 后缀仍要通过 preload 的 exists 判断。
 * @param {string} input 输入文件绝对路径
 * @param {object} params 当前参数（读 outputDir / suffix / overwrite）
 * @param {string} ext 输出扩展名，不带点
 * @param {{name?: string}} [opts] name 为完整的输出主名（给了就忽略 suffix）
 * @returns {string} 输出文件绝对路径
 * @throws {Error} preload 未就绪时抛出
 */
export function out(input, params, ext, opts = {}) {
  if (!svc()) throw new Error('audioServices 未就绪')
  return resolveOutput(input, {
    dir: params.outputDir || '',
    suffix: params.suffix || '',
    ext,
    overwrite: Boolean(params.overwrite),
    ...opts
  })
}

/**
 * 输入格式 -> 可安全写入标签/封面的容器。
 * .aac 是 ADTS 裸流，存不了标签，统一映射到 m4a。
 * @param {object} info probe 结果
 * @returns {string} CONTAINERS 的键
 */
export function safeFormatFor(info) {
  const ext = (info && info.ext) || ''
  if (ext === 'm4a' && info.codec === 'alac') return 'alac'
  if (ext === 'aac') return 'm4a'
  if (CONTAINERS[ext]) return ext
  return 'm4a'
}

/** 各输出格式的一句话说明：卡片悬停/聚焦时作为气泡显示 */
const FORMAT_TIPS = {
  mp3: '兼容性最好，老设备都认；同码率下音质不如 aac',
  m4a: 'AAC 装进 MP4 容器，同码率比 mp3 好，苹果设备首选',
  aac: '裸 AAC 流，体积与 m4a 相近，但元数据和封面存不了',
  flac: '无损压缩，体积约为 wav 的 60%，音质不打折',
  wav: '无压缩 PCM，体积最大，剪辑软件兼容性最好',
  ogg: 'Vorbis 编码，开源格式，网页与游戏里常见',
  opus: '低码率下音质最好，适合语音与播客',
  alac: '苹果无损，需装进 m4a 容器，体积比 flac 大'
}

/** 输出格式字段：选项来自 CONTAINERS，界面用卡片网格 */
export const formatField = (def = 'm4a') => ({
  key: 'format',
  label: '输出格式',
  type: 'select',
  ui: 'grid',
  default: def,
  options: FORMAT_KEYS.map((k) => ({ value: k, label: k.toUpperCase(), tip: FORMAT_TIPS[k] }))
})

export const sourceFormat = {
  ...formatField('source'),
  options: [{ value: 'source', label: '随源', tip: '按每个源文件选择格式，裸 AAC 和未支持的格式转为 M4A' }, ...formatField().options]
}

export const bitrateField = {
  key: 'bitrate',
  allowAuto: true,
  integer: true,
  label: '码率 (kbps)',
  type: 'number',
  default: 192,
  min: 32,
  max: 512,
  step: 32,
  stepper: true,
  presets: [{ value: 'auto', label: '原样' }, 64, 96, 128, 192, 256, 320],
  hint: (p) =>
    p.bitrate === 'auto'
      ? '按每个源文件自己的码率，限制在 64–320 之间；无损源文件（flac/wav）按 320'
      : '',
  showIf: (p) => !CONTAINERS[p.format] || CONTAINERS[p.format].lossy
}

/**
 * 'auto' 取源文件码率（夹在 64–320、按 8 取整），其他值原样返回。
 * @param {number|'auto'} value 用户选择
 * @param {object} info probe 结果
 * @returns {number} 实际使用的 kbps
 */
export function effectiveBitrate(value, info) {
  if (value !== 'auto') return value
  const src = Number((info && (info.streamBitrate || info.bitrate)) || 0)
  if (!src) return 192
  return Math.min(320, Math.max(64, Math.round(src / 8) * 8))
}

export const suffixField = { key: 'suffix', label: '文件名后缀', type: 'text', default: '', placeholder: '例如 _compressed' }

/** 提取音轨用的码率字段：默认「原样」，避免把 320k 的源压成 192 */
export const bitrateAutoField = { ...bitrateField, default: 'auto' }
