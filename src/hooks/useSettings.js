import { useEffect, useMemo, useState } from 'react'
import { DEFAULT_HIDDEN_FEATURES, isPinnedFeature, restoreFeature } from '../core/features.js'
import { setConcurrency } from '../core/queue.js'
import { saveConfig, setState, useStore } from '../core/store.js'

const keys = { mode: 'outputMode', dir: 'outputDir', parallel: 'concurrency' }

/** 配置只保存一份，始终以桥接层实际接受的值回显。 */
export function useSettings() {
  const config = useStore((s) => s.config)
  const featureId = useStore((s) => s.featureId)
  const settings = useMemo(() => ({
    mode: config.outputMode || 'sibling',
    dir: config.outputDir || '',
    overwrite: Boolean(config.overwrite),
    parallel: config.concurrency ?? 2,
    hiddenFeatures: (config.hiddenFeatures ?? DEFAULT_HIDDEN_FEATURES).filter((id) => !isPinnedFeature(id))
  }), [config])

  useEffect(() => {
    setConcurrency(settings.parallel)
  }, [settings.parallel])

  const selectFeature = (id) => {
    if (featureId === id) return
    setState({ featureId: id })
    saveConfig({ lastFeature: id })
  }

  const updateSettings = (patch) => {
    const updates = Object.fromEntries(Object.entries(patch).map(([key, value]) => [keys[key] || key, value]))
    if (patch.hiddenFeatures) {
      updates.lastFeature = restoreFeature({ lastFeature: featureId, hiddenFeatures: patch.hiddenFeatures })
      setState({ featureId: updates.lastFeature })
    }
    saveConfig(updates)
  }
  return { settings, updateSettings, selectFeature }
}

/** 先展示同步快照，探测结束后再更新。手动切换优先于较早发起的探测。 */
export function useBinaries() {
  const [binInfo, setBinInfo] = useState(null)
  useEffect(() => {
    const api = window.audioServices
    if (!api) return
    let active = true
    if (typeof api.getBinariesAsync !== 'function') return
    const snapshot = api.getBinaries()
    setBinInfo(snapshot)
    api.getBinariesAsync().then((info) => {
      if (active) setBinInfo((prev) => prev === snapshot ? info : prev)
    }).catch(() => {})
    return () => { active = false }
  }, [])
  return [binInfo, setBinInfo]
}
