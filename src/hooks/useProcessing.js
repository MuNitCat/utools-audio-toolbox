import { useMemo } from 'react'
import { checkedOutputDir, resolveOutputDir } from '../core/output.js'
import { rememberArtist } from '../core/history.js'
import { enqueue, waitFor } from '../core/queue.js'
import { toast, useStore } from '../core/store.js'

/** 队列只订阅忙闲切换，逐帧进度由任务面板消费。 */
export function useProcessing(featureId, files, params, settings) {
  const busy = useStore((s) => s.running)
  const scanning = useStore((s) => s.scanning)
  const probing = useStore((s) => s.probing)
  const selected = useMemo(() => files.filter((f) => f.selected !== false), [files])
  const usable = useMemo(() => selected.filter((f) => f.info?.ok), [selected])

  const totalDuration = useMemo(() => usable.reduce((sum, f) => sum + (f.info.duration || 0), 0), [usable])

  const openOutputDir = () => {
    const api = window.audioServices
    if (!api) return
    const dir = resolveOutputDir(settings) || (usable[0] ? usable[0].path : '')
    if (dir) api.openInFolder(dir)
    else toast('还没有可打开的位置', 'error')
  }

  const run = () => {
    if (scanning || probing || busy) return
    try {
      const tasks = enqueue({
        featureId,
        files: selected,
        params: { ...params, outputDir: checkedOutputDir(settings), overwrite: settings.overwrite }
      })
      // 执行成功才记，避免误触也写进历史
      if (featureId === 'metadata' && params.artist) {
        waitFor(tasks).then((done) => {
          if (done.some((t) => t.status === 'done')) rememberArtist(params.artist)
        })
      }
    } catch (err) {
      toast(err.message || '启动失败', 'error')
    }
  }

  return { usable, totalDuration, busy, scanning, probing, run, openOutputDir }
}
