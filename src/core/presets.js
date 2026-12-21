import { defaultParams, getFeature } from './features.js'
import { validValue } from './params.js'

// 只恢复该功能公开的字段。预设不含目录、封面路径、覆盖策略和并行设置。
export function presetParams(feature, values) {
  const params = defaultParams(feature)
  for (const f of feature.fields) {
    const v = values?.[f.key]
    if (f.type === 'file' || !validValue(f, v)) continue
    params[f.key] = Array.isArray(v) ? [...v] : v
  }
  return params
}

export function decodePresets(rows = []) {
  return rows.flatMap((row) => {
    try {
      const { id, name, values } = JSON.parse(row)
      const feature = getFeature(id)
      if (!feature?.fields || typeof name !== 'string' || !name.trim()) return []
      return [{ id, name, values: presetParams(feature, values) }]
    } catch {
      return []
    }
  })
}
