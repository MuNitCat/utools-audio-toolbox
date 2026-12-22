import { useState } from 'react'
import Sidebar from '../panels/Sidebar.jsx'
import Params from '../panels/Params.jsx'
import Stage from '../panels/Stage.jsx'
import Tasks from '../panels/Tasks.jsx'
import OutputModal from '../panels/OutputModal.jsx'
import Viewer from '../panels/Viewer.jsx'
import FfmpegModal from '../panels/FfmpegModal.jsx'
import Icon from '../components/Icon.jsx'
import Presets from '../panels/Presets.jsx'
import { describeOutput } from '../core/output.js'
import { getFeature } from '../core/features.js'
import { useStore } from '../core/store.js'
import { useSettings, useBinaries } from '../hooks/useSettings.js'
import { useFeatureParams } from '../hooks/useFeatureParams.js'
import { useProcessing } from '../hooks/useProcessing.js'
import { cancelProbing } from '../core/ingest.js'
import { formatShort } from '../core/format.js'

/**
 * 主界面：三栏骨架 + 底部工具栏。
 * 参数状态放在这一层（而不是每个功能里），切换功能时保存本次会话的草稿；
 * visualize 是例外，整块交给 Viewer 渲染。
 * @returns {JSX.Element}
 */
export default function MainPage() {
  const featureId = useStore((s) => s.featureId)
  const files = useStore((s) => s.files)
  const feature = getFeature(featureId)
  const { settings, updateSettings, selectFeature } = useSettings()
  const { params, applyParams, updateParam, onRange } = useFeatureParams(feature, !files.length)
  const { usable, totalDuration, busy, scanning, probing, run, openOutputDir } =
    useProcessing(featureId, files, params, settings)
  const [binInfo, setBinInfo] = useBinaries()
  const [showOutput, setShowOutput] = useState(false)
  const [showFfmpeg, setShowFfmpeg] = useState(false)
  const [hideHostNotice, setHideHostNotice] = useState(false)
  const hostInfo = typeof window !== 'undefined' && window.audioServices?.getHostInfo
    ? window.audioServices.getHostInfo()
    : null
  const isViewer = featureId === 'visualize'
  const outputLabel = describeOutput(settings)

  return (
    <div className="app">
      <div className="titlebar">
        <img src="./logo.png" alt="" />
        <h1>音频批量处理</h1>
        <div className="right">
          {scanning > 0 ? (
            <>
              {probing ? `读取中 ${probing}` : '扫描目录中'}
              <button className="link-btn" onClick={cancelProbing} aria-label="取消读取">
                取消
              </button>
            </>
          ) : usable.length ? (
            `已选 ${usable.length} 个 · ${formatShort(totalDuration)}`
          ) : (
            files.length ? '未选择可用文件' : '未添加文件'
          )}
        </div>
      </div>

      {hostInfo?.legacy && !hideHostNotice && (
        <div className="host-notice" role="status">
          <span>
            {hostInfo.utools ? `当前 uTools ${hostInfo.utools} 版本过旧` : '当前 uTools 版本过旧'}
            ，拖入文件需要 uTools 8.x 及以上版本，请升级 uTools
          </span>
          <button className="link-btn" onClick={() => setHideHostNotice(true)}>知道了</button>
        </div>
      )}

      <div className="content">
        <Sidebar onSelect={selectFeature} hiddenFeatures={settings.hiddenFeatures} />

        <div className="right">
          {isViewer ? (
            <Viewer settings={settings} />
          ) : (
            <>
              <div className="work">
                <div className="panel">
                  <div className="section-title">{feature.name}</div>
                  <Presets key={featureId} feature={feature} params={params} files={usable} onApply={applyParams} />
                  <Params feature={feature} params={params} onChange={updateParam} files={usable} />
                </div>

                <div className="stage">
                  <Stage params={params} onRange={onRange} />
                  <Tasks />
                </div>
              </div>

              <div className="footer">
                <button
                  className={`icon-btn tip-host tip-left${showOutput ? ' on' : ''}`}
                  data-tip="应用设置"
                  aria-label="应用设置"
                  onClick={() => setShowOutput(true)}
                >
                  <Icon name="gear" />
                </button>
                <button className="icon-btn tip-host" data-tip="打开输出目录" aria-label="打开输出目录" onClick={openOutputDir}>
                  <Icon name="folder" />
                </button>
                <button className="output-label" title={outputLabel} onClick={() => setShowOutput(true)}>{outputLabel}</button>
                <span className="spacer" />
                <button
                  className="ver-btn tip-host"
                  data-tip="查看 / 切换 FFmpeg（点击打开设置）"
                  aria-label="FFmpeg 设置"
                  onClick={() => setShowFfmpeg(true)}
                >
                  FFmpeg {binInfo ? binInfo.ffmpeg.version : '—'}
                </button>
                <button className="btn-primary" onClick={run} disabled={!usable.length || busy || Boolean(scanning) || (feature.multi && usable.length < 2)}>
                  {busy ? '处理中' : scanning ? '读取中' : usable.length ? `处理 ${usable.length} 个` : '开始处理'}
                  <Icon name="arrow" size={14} />
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      <FfmpegModal open={showFfmpeg} onClose={() => setShowFfmpeg(false)} onChange={setBinInfo} />
      <OutputModal
        open={showOutput}
        onClose={() => setShowOutput(false)}
        settings={settings}
        onChange={updateSettings}
      />
    </div>
  )
}
