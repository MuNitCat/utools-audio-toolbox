import { parseTimeInput } from './format.js'
import { bitrateField, formatField } from './features/shared.js'

/**
 * 生成功能默认参数（notice/hint 这类纯展示字段不进参数表）。
 * @param {object} feature 功能定义
 * @returns {object} 形如 { outputDir, overwrite, threadCount, ...fields.default }
 */
export function defaultParams(feature) {
  const params = { outputDir: '', overwrite: false, threadCount: 0 }
  for (const field of feature.fields) {
    if (field.default === undefined) continue
    params[field.key] = Array.isArray(field.default) ? [...field.default] : field.default
  }
  return params
}

export function visibleField(field, params, files) {
  if (params.copy && params.trackMode !== 'mix' &&
      ['quality', 'bitrate', 'compression', 'sampleRate', 'channels', 'fadeIn', 'fadeOut'].includes(field.key)) return false
  if (field.key === 'title' && params.titleFromName) return false
  if (field.key === 'bitrate' && params.format === 'mp3' && params.quality) return false
  return !field.showIf || field.showIf(params, { files })
}

// 数字字段允许的特殊值也由字段定义声明，避免把「原样」用于时长等参数。
export function validValue(field, value) {
  switch (field.type) {
    case 'number':
      if (field.allowAuto && value === 'auto') return true
      return Number.isFinite(value) && value >= field.min && value <= field.max &&
        (!field.integer || Number.isInteger(value))
    case 'select':
      return field.options.some((o) => o.value === value)
    case 'steps':
      return Array.isArray(value) && new Set(value).size === value.length &&
        value.every((key) => field.options.some((o) => o.key === key))
    case 'time':
      return typeof value === 'string' && /^\d+(?::[0-5]?\d){0,2}(?:\.\d{1,3})?$/.test(value.trim()) &&
        Number.isFinite(parseTimeInput(value))
    case 'switch':
      return typeof value === 'boolean'
    case 'file':
    case 'text':
      return typeof value === 'string'
    default:
      return false
  }
}

const outputFormat = formatField()

// 部分 MCP 工具支持指定编码，界面上这些功能默认随源。
export function parameterFields(feature) {
  const fields = new Map(feature.fields.map((f) => [f.key, f]))
  if (!fields.has('format')) fields.set('format', outputFormat)
  if (!fields.has('bitrate')) fields.set('bitrate', bitrateField)
  return fields
}

export function validateParams(feature, params, files = []) {
  for (const field of parameterFields(feature).values()) {
    if (field.default === undefined || !(field.key in params)) continue
    const value = params[field.key]
    if (validValue(field, value)) continue
    if (!visibleField(field, params, files) && feature.fields.includes(field)) continue
    if (field.type === 'number') {
      throw new Error(`${field.label} 应在 ${field.min} 到 ${field.max} 之间${field.integer ? '，且为整数' : ''}`)
    }
    if (field.type === 'time') throw new Error(`请检查${field.label}，输入秒数或 时:分:秒`)
    throw new Error(`请检查${field.label}`)
  }
  if (feature.id === 'clip') {
    const start = parseTimeInput(params.start)
    const end = params.endMode === 'end' ? parseTimeInput(params.end) : start + parseTimeInput(params.duration)
    if (params.endMode !== 'eof' && end <= start) throw new Error('裁剪终点必须晚于起点')
    if (files.some((f) => f.info.duration > 0 && start >= f.info.duration)) {
      throw new Error('裁剪起点超出所选文件时长，请调整范围或取消勾选较短的文件')
    }
  }
}

/** 界面、查看器和 MCP 共用的入队入口，未提供的可选参数沿用功能定义。 */
export function resolveParams(feature, supplied, files) {
  const params = defaultParams(feature)
  for (const [key, value] of Object.entries(supplied || {})) {
    if (value !== undefined) params[key] = value
  }
  for (const key of ['sampleRate', 'channels', 'quality']) {
    if (typeof params[key] === 'number') params[key] = String(params[key])
  }
  // 自动模式已经优先尝试直连，保留 MCP 的 copy 写法。
  if (feature.id === 'merge' && params.mode === 'copy') params.mode = 'auto'
  validateParams(feature, params, files)
  return params
}
