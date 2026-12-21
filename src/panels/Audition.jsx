import { useEffect, useRef, useState } from 'react'
import { loadAudition } from '../core/audition.js'
import { formatClock, parseTimeInput } from '../core/format.js'
import { basename } from '../core/paths.js'
import Icon from '../components/Icon.jsx'

let serial = 0
const limit = (n, max) => Math.max(0, Math.min(n, max))
const round = (n) => Number(n.toFixed(3))

/** 一次只解码一分钟。界面的时间和导出参数始终用源文件的绝对时间。 */
export default function Audition({ file, params, onRange, onClose }) {
  const audio = useRef(null)
  const anchor = useRef(null)
  const stopAt = useRef(null)
  const [start, setStart] = useState(0)
  const [chunk, setChunk] = useState(null)
  const [error, setError] = useState('')
  const [cursor, setCursor] = useState(0)
  const [drag, setDrag] = useState(null)
  const [playing, setPlaying] = useState(false)
  const total = file.info.duration || 0
  const length = chunk?.duration || 60
  const from = parseTimeInput(params?.start)
  const to = params?.endMode === 'eof' ? start + length : params?.endMode === 'end' ? parseTimeInput(params.end) : from + parseTimeInput(params?.duration)
  const left = limit(from - start, length)
  const right = limit(to - start, length)
  const time = round(start + cursor)
  const range = drag || (params && right > left ? [left, right] : null)
  const percent = (time) => `${limit(time / length, 1) * 100}%`

  useEffect(() => {
    let disposed = false
    let url
    const token = `a${++serial}`
    const player = audio.current
    setChunk(null)
    setCursor(0)
    setError('')
    setPlaying(false)
    stopAt.current = null
    // 滑动定位期间不连续发起转码。
    const timer = setTimeout(async () => {
      try {
        const next = await loadAudition(file.path, start, token)
        if (disposed) return
        url = URL.createObjectURL(next.blob)
        setChunk({ ...next, url })
      } catch (err) {
        if (!disposed) setError(err.message || '试听失败')
      }
    }, 160)
    return () => {
      disposed = true
      clearTimeout(timer)
      player?.pause()
      if (url) URL.revokeObjectURL(url)
      else window.audioServices?.cancelTask?.(`listen:${token}`)
    }
  }, [start, file.path])

  useEffect(() => {
    if (!playing) return
    let frame
    const tick = () => {
      const player = audio.current
      if (!player) return
      if (stopAt.current !== null && player.currentTime >= stopAt.current) {
        player.pause()
        player.currentTime = stopAt.current
      }
      setCursor(player.currentTime)
      if (!player.paused) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing])

  const play = (selection) => {
    const player = audio.current
    if (!selection && !player.paused) return player.pause()
    stopAt.current = selection ? right : null
    if (selection) player.currentTime = left
    player.play().catch(() => setError('播放失败，请重新打开试听'))
  }
  const position = (e) => {
    const rect = e.currentTarget.getBoundingClientRect()
    return limit((e.clientX - rect.left) / rect.width, 1) * length
  }
  const select = (e, done) => {
    if (anchor.current === null) return
    const time = position(e)
    const bounds = [Math.min(time, anchor.current), Math.max(time, anchor.current)]
    if (!done) {
      if (params) setDrag(bounds)
      return
    }
    if (params && bounds[1] - bounds[0] > 0.01) {
      onRange(round(start + bounds[0]), round(start + bounds[1]))
    }
    audio.current.currentTime = params ? bounds[0] : time
    setCursor(audio.current.currentTime)
    anchor.current = null
    setDrag(null)
  }

  return (
    <section className="audition">
      <div className="inline">
        <strong title={file.path}>{basename(file.path)}</strong>
        <span>{formatClock(start + cursor, false)} / {formatClock(total || length, false)}</span>
        <button className="icon-btn" onClick={onClose} aria-label="关闭试听"><Icon name="close" size={13} /></button>
      </div>
      <audio ref={audio} src={chunk?.url} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setCursor(length) }} />
      {chunk ? (
        <div className="wave-editor" title={params ? '点击定位，拖动选择裁剪区间' : '点击定位'}
          onPointerDown={(e) => {
            if (e.button !== 0) return
            audio.current.pause()
            anchor.current = position(e)
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => select(e, false)} onPointerUp={(e) => select(e, true)}
          onPointerCancel={() => { anchor.current = null; setDrag(null) }}>
          <svg viewBox="0 0 480 100" preserveAspectRatio="none"><path d={chunk.path} /></svg>
          {range && <i style={{ left: percent(range[0]), width: percent(range[1] - range[0]) }} />}
          <b style={{ left: percent(cursor) }} />
        </div>
      ) : !error && <div className="field-hint">正在生成试听波形…</div>}
      {error && <div className="field-hint danger">{error}</div>}
      {total > 60 && <div className="inline">
        <button className="link-btn" disabled={!start} onClick={() => setStart(Math.max(0, start - 60))}>前段</button>
        <input type="range" aria-label="选择试听位置" min="0" max={Math.ceil(total - 60)} value={start}
          onChange={(e) => setStart(Number(e.target.value))} />
        <button className="link-btn" disabled={start + 60 >= total} onClick={() => setStart(Math.min(Math.ceil(total - 60), start + 60))}>后段</button>
      </div>}
      <div className="inline listen-controls">
        <button className="link-btn" disabled={!chunk} onClick={() => play(false)}>{playing ? '暂停' : '播放'}</button>
        {params && <>
          <button className="link-btn" disabled={!chunk || !range} onClick={() => play(true)}>试听选区</button>
          {total > 60 && <>
            <button className="link-btn" disabled={!chunk || time >= total} title="将当前位置设为起点"
              onClick={() => onRange(time, to > time ? round(to) : round(total))}>设起点</button>
            <button className="link-btn" disabled={!chunk || time <= from} title="将当前位置设为终点"
              onClick={() => onRange(round(from), time)}>设终点</button>
          </>}
        </>}
        <span className="spacer" />
        <input type="range" aria-label="试听音量" min="0" max="1" step="0.01" defaultValue="1"
          onChange={(e) => { audio.current.volume = Number(e.target.value) }} />
      </div>
      {params && <div className="field-hint">
        {drag ? `${round(start + drag[0])} – ${round(start + drag[1])} 秒` : '拖动波形裁剪 · 应用到所有勾选文件'}
        {total > 60 && ' · 试听限当前片段'}
      </div>}
    </section>
  )
}
