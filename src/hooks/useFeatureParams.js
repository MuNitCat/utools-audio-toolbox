import { useEffect, useMemo, useState } from 'react'
import { defaultParams } from '../core/features.js'

/** 切换功能保留会话草稿。清空文件时同时清掉这一批的标签和封面。 */
export function useFeatureParams(feature, empty) {
  const [drafts, setDrafts] = useState({})
  const id = feature.id
  const defaults = useMemo(() => defaultParams(feature), [feature])
  const params = drafts[id] || defaults
  const applyParams = (next) => setDrafts((prev) => ({ ...prev, [id]: next }))
  const patch = (values) => setDrafts((prev) => ({
    ...prev, [id]: { ...(prev[id] || defaults), ...values }
  }))

  useEffect(() => {
    if (empty) setDrafts((prev) => prev.metadata ? { ...prev, metadata: undefined } : prev)
  }, [empty])

  return {
    params, applyParams,
    updateParam: (key, value) => patch({ [key]: value }),
    onRange: (start, end) => patch({ start: String(start), end: String(end), endMode: 'end' })
  }
}
