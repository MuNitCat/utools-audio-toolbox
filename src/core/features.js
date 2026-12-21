import { convert, extract, compress, resample } from './features/transcode.js'
import { metadata, cover } from './features/metadata.js'
import { split, trimSilence, clip, merge } from './features/cutting.js'
import { edit, normalize, denoise, fade, speed, gain } from './features/effects.js'
import { visualize } from './features/visualize.js'

/**
 * 功能注册表。各模块的 build(inputs, params, infos) 只负责把意图转成任务块，
 * 每块包含 input、ops 和可选的 skip，具体命令统一由 args.js 构造。
 */
export const FEATURES = [
  convert, extract, compress, edit, metadata, cover, split, trimSilence, fade,
  clip, merge, normalize, resample, denoise, speed, gain, visualize
]

/** 常驻功能：侧栏里不允许取消勾选（插件的主入口，不能把自己藏没了） */
export const PINNED_FEATURE_IDS = ['convert', 'extract']

/**
 * @param {string} id 功能 id
 * @returns {boolean} 是否为常驻功能（侧栏不可取消）
 */
export function isPinnedFeature(id) {
  return PINNED_FEATURE_IDS.includes(id)
}

/** 默认收起的功能：首次使用时侧栏不显示（用户可在「应用设置」里勾回来） */
export const DEFAULT_HIDDEN_FEATURES = ['visualize']

const byId = new Map(FEATURES.map((feature) => [feature.id, feature]))

/**
 * @param {string} id 功能标识
 * @returns {object|null} 未知功能返回 null
 */
export function getFeature(id) {
  return byId.get(id) || null
}

/**
 * @param {string[]} hidden 用户隐藏的功能
 * @returns {object[]} 依照侧栏分组排列的可见功能
 */
export function visibleFeatures(hidden = DEFAULT_HIDDEN_FEATURES) {
  const excluded = new Set(hidden)
  return GROUPS.flatMap((g) => FEATURES.filter((f) =>
    f.group === g.id && !f.hidden && (isPinnedFeature(f.id) || !excluded.has(f.id))
  ))
}

/**
 * @param {object} config 可能来自旧版本或其他设备的偏好
 * @returns {string} 上次使用且仍然可见的功能，缺省使用格式转换
 */
export function restoreFeature(config) {
  const visible = visibleFeatures(config.hiddenFeatures)
  return visible.some((f) => f.id === config.lastFeature) ? config.lastFeature : 'convert'
}

export { defaultParams } from './params.js'

export const GROUPS = [
  { id: 'A', name: '格式处理', desc: '转换/视频提取/标签' },
  { id: 'B', name: '剪辑处理', desc: '切分/去静音/裁剪/合并' },
  { id: 'C', name: '音效处理', desc: '综合处理/响度/降噪' },
  { id: 'D', name: '辅助', desc: '频谱/波形' }
]
