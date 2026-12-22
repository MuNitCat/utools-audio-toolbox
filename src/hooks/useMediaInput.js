import { useState } from 'react'
import { addPaths, pickFiles } from '../core/ingest.js'
import { toast } from '../core/store.js'

/**
 * 只接收外部文件拖放，避免把列表内部的文本排序操作当成导入。
 * @param {DataTransfer} transfer 拖放数据
 * @returns {boolean} 是否含文件或文件类型标记
 */
function hasFiles(transfer) {
  return Boolean(transfer?.files?.length || Array.from(transfer?.types || []).includes('Files') ||
    Array.from(transfer?.items || []).some((item) => item.kind === 'file'))
}

/**
 * 拖放处理。Electron 32+ 拿不到 File.path，必须走 preload 的 pathForFile。
 * @returns {{over: boolean, setOver: (v: boolean) => void, handleDrop: Function, handleOver: Function, onPick: Function}}
 */
export function useMediaInput() {
  const [over, setOver] = useState(false)
  const handleDrop = async (e) => {
    e.preventDefault()
    setOver(false)
    const transfer = e.dataTransfer
    if (!hasFiles(transfer) && transfer?.types?.length) return
    // 在 drop 回调内同步读取 File。文件列表为空时从文件项获取，路径仍只由 preload 确认。
    const files = Array.from(transfer?.files || [])
    if (!files.length) {
      for (const item of Array.from(transfer?.items || [])) {
        if (item.kind === 'file') files.push(item.getAsFile())
      }
    }
    const api = window.audioServices
    const paths = []
    for (const file of files) {
      const p = file && api?.pathForFile?.(file)
      if (p) paths.push(p)
    }
    if (!paths.length) {
      const host = api?.getHostInfo?.()
      if (host?.legacy) {
        const ver = host.utools ? ` ${host.utools}` : ''
        toast(`当前 uTools${ver} 版本过旧，无法拖入文件，请升级到 8.x 及以上版本`, 'error')
      } else {
        toast('无法获取拖入文件的路径，请用文件选择框添加', 'error')
      }
      return
    }
    if (paths.length < files.length) toast(`有 ${files.length - paths.length} 项无法获取路径，请手动添加`, 'error')
    await addPaths(paths)
  }
  const handleOver = (e) => {
    if (!hasFiles(e.dataTransfer)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setOver(true)
  }
  const onPick = async () => {
    const picked = pickFiles()
    if (picked && picked.length) await addPaths(picked)
  }

  return { over, setOver, handleDrop, handleOver, onPick }
}
