import { useRef, useState } from 'react'
import { clearFiles, removeFile, setState, updateFile, useStore } from '../core/store.js'
import { cancelProbing } from '../core/ingest.js'
import { useMediaInput } from '../hooks/useMediaInput.js'
import Audition from './Audition.jsx'
import { formatBytes, formatClock, formatShort } from '../core/format.js'
import Icon from '../components/Icon.jsx'
import { sortByName } from '../core/paths.js'

/**
 * 文件区：空态是拖放区，有文件时列出名称/格式/时长/码率/采样率。
 * 视频文件的码率显示音轨码率，容器总码率放进悬停提示。
 * @returns {JSX.Element}
 */
export default function Stage({ params, onRange }) {
  const files = useStore((s) => s.files)
  const [listening, setListening] = useState(null)
  const dragging = useRef('')
  const selected = files.filter((f) => f.selected !== false && f.info?.ok)
  const featureId = useStore((s) => s.featureId)
  const clip = featureId === 'clip'
  const current = files.find((f) => f.path === listening && f.info?.ok)
    || (clip && listening !== '' ? selected[0] : null)
  const select = (all) => setState({ files: files.map((f) => ({ ...f, selected: all ?? (f.selected === false) })) })
  const move = (from, to) => {
    if (from < 0 || to < 0 || from === to || to >= files.length) return
    const next = [...files]
    next.splice(to, 0, ...next.splice(from, 1))
    setState({ files: next })
  }
  const { over, setOver, handleDrop, handleOver, onPick } = useMediaInput()
  const isExtract = featureId === 'extract'

  const totalDuration = files.reduce((sum, f) => sum + ((f.info && f.info.duration) || 0), 0)
  const totalSize = files.reduce((sum, f) => sum + ((f.info && f.info.size) || 0), 0)

  if (!files.length) {
    return (
      <div className="stage-empty">
        <div
          className={`dropzone${over ? ' over' : ''}`}
          onDragOver={handleOver}
          onDragLeave={() => setOver(false)}
          onDrop={handleDrop}
          onClick={onPick}
        >
          <div>拖放{isExtract ? '视频' : '音频'}到这里</div>
          <div className="hint">
            {isExtract ? 'mp4 / mkv / mov / webm / avi / flv' : 'mp3 / m4a / aac / flac / wav / ogg / opus'}
          </div>
          <span className="pick" onClick={(e) => { e.stopPropagation(); onPick() }}>
            <Icon name="folder" />
            选择文件
          </span>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="stage-head" onDragOver={handleOver} onDrop={handleDrop}>
        <span title={`${formatShort(totalDuration)} · ${formatBytes(totalSize)}`}>已选 {selected.length}/{files.length}</span>
        <button className="link-btn" onClick={() => select(files.some((f) => f.selected === false))}>
          {files.some((f) => f.selected === false) ? '全选' : '全不选'}
        </button>
        <button className="link-btn" onClick={() => select()}>反选</button>
        <span className="spacer" />
        <button className="link-btn" onClick={onPick}>添加</button>
        <button className="link-btn" onClick={() => { cancelProbing(); clearFiles(); setListening(null) }}>清空</button>
      </div>
      <div className="file-tools">
        <button className="link-btn" onClick={() => setState({ files: sortByName(files) })}>按名称</button>
        <button className="link-btn" onClick={() => setState({ files: [...files].reverse() })}>倒序</button>
        <span className="spacer" />
        <span>{featureId === 'merge' ? '按列表顺序合并已选文件' : formatBytes(totalSize)}</span>
        {files.some((f) => f.error) && <span className="danger">{files.filter((f) => f.error).length} 读取失败</span>}
      </div>
      {current && <Audition key={current.path} file={current} params={clip ? params : null}
        onRange={onRange} onClose={() => setListening('')} />}
      <div className={`stage-list${over ? ' over' : ''}`} onDragOver={handleOver} onDragLeave={() => setOver(false)} onDrop={handleDrop}>
        {files.map((f, index) => {
          const info = f.info || {}
          // 视频的总码率含画面，列表里给音轨码率；容器码率放进悬停提示
          const isVideo = Boolean(info.hasVideo)
          const bitrate = isVideo ? info.streamBitrate || info.bitrate : info.bitrate
          // 列表里只留时长与码率，采样率等细节挪进悬停提示，避免窄面板挤压文件名
          const sub = info.ok
            ? [formatClock(info.duration, false), bitrate ? `${bitrate}kbps` : ''].filter(Boolean).join(' · ')
            : f.error || '读取中…'
          // 悬停提示带上完整元信息：前面的 sub 保证被截断时也能看全
          const subTitle = info.ok
            ? [
                sub,
                isVideo ? `视频容器总码率 ${info.bitrate || '?'}kbps` : '',
                info.codec ? `编码 ${info.codec}` : '',
                info.sampleRate ? `${info.sampleRate}Hz` : '',
                info.channels ? `${info.channels} 声道` : '',
                info.bitsPerSample ? `${info.bitsPerSample}bit` : ''
              ]
                .filter(Boolean)
                .join(' · ')
            : ''
          return (
            <div className={`file-item${current?.path === f.path ? ' listening' : ''}`} key={f.path}
              onDragOver={(e) => { if (dragging.current) { e.preventDefault(); e.stopPropagation() } }}
              onDrop={(e) => {
                if (!dragging.current) return
                e.stopPropagation()
                e.preventDefault()
                move(files.findIndex((item) => item.path === dragging.current), index)
                dragging.current = ''
                setOver(false)
              }}>
              <button className="grip" draggable title="拖动排序，也可用上下方向键"
                aria-label={`调整第 ${index + 1} 行顺序`}
                onDragStart={(e) => {
                  dragging.current = f.path
                  e.dataTransfer.setData('text/plain', String(index))
                  e.dataTransfer.effectAllowed = 'move'
                }}
                onDragEnd={() => { dragging.current = ''; setOver(false) }}
                onKeyDown={(e) => {
                  if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return
                  e.preventDefault()
                  move(index, index + (e.key === 'ArrowUp' ? -1 : 1))
                }}>⠿</button>
              <input type="checkbox" aria-label={`选择 ${info.name || f.path}`} checked={f.selected !== false}
                onChange={(e) => updateFile(f.path, { selected: e.target.checked })} />
              {info.ok && <button className="audition-btn" title="试听与波形" aria-label={`试听 ${info.name}`}
                onClick={() => {
                  setListening(f.path)
                }}>▶</button>}
              <span className="name" title={f.path}>
                {info.name || f.path.split(/[\\/]/).pop()}
              </span>
              {info.ok && <span className="pill">{info.ext || '?'}</span>}
              {!info.ok && f.error && <span className="pill bad">!</span>}
              <span className="sub" title={subTitle}>
                {sub}
              </span>
              <button className="remove" title="移除" onClick={() => removeFile(f.path)}>
                <Icon name="close" size={13} />
              </button>
            </div>
          )
        })}
      </div>
    </>
  )
}
