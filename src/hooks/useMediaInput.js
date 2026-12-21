import { useState } from 'react'
import { addPaths, pickFiles } from '../core/ingest.js'

/**
 * 拖放处理。Electron 32+ 拿不到 File.path，必须走 preload 的 pathForFile。
 * @returns {{over: boolean, setOver: (v: boolean) => void, handleDrop: Function, handleOver: Function, onPick: Function}}
 */
export function useMediaInput() {
  const [over, setOver] = useState(false)
  const handleDrop = async (e) => {
    e.preventDefault()
    setOver(false)
    const api = window.audioServices
    const paths = []
    for (const file of Array.from((e.dataTransfer && e.dataTransfer.files) || [])) {
      const p = api ? api.pathForFile(file) : ''
      if (p) paths.push(p)
    }
    if (paths.length) await addPaths(paths)
  }
  const handleOver = (e) => {
    e.preventDefault()
    setOver(true)
  }
  const onPick = async () => {
    const picked = pickFiles()
    if (picked && picked.length) await addPaths(picked)
  }

  return { over, setOver, handleDrop, handleOver, onPick }
}
