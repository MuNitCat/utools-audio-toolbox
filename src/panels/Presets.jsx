import { useMemo, useState } from 'react'
import { defaultParams } from '../core/features.js'
import { decodePresets, presetParams } from '../core/presets.js'
import { validateParams } from '../core/params.js'
import { saveConfig, toast, useStore } from '../core/store.js'
import Select from '../components/Select.jsx'

export default function Presets({ feature, params, files, onApply }) {
  const rows = useStore((s) => s.config.presets)
  const presets = useMemo(() => decodePresets(rows), [rows])
  const mine = presets.filter((p) => p.id === feature.id)
  const [name, setName] = useState('')
  const [editing, setEditing] = useState(false)
  const current = mine.find((p) => p.name === name.trim())

  const save = (remove = false) => {
    try {
      const list = presets.filter((p) => p !== current)
      if (!remove) {
        validateParams(feature, params, files)
        list.unshift({ id: feature.id, name: name.trim(), values: presetParams(feature, params) })
      }
      const next = list.map((item) => JSON.stringify(item))
      if (next.length > 60) throw new Error('最多保存 60 个预设，请先删除旧预设')
      if (next.some((row) => row.length > 4096)) throw new Error('预设内容过长')
      const config = saveConfig({ presets: next })
      if (JSON.stringify(config?.presets) !== JSON.stringify(next)) throw new Error('预设保存失败，请重新进入插件')
      if (remove) setName('')
      setEditing(false)
      toast(remove ? '已删除预设' : config._localDegraded ? '本次会话有效，无法写入本机' : '已保存到本机', 'success')
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  return (
    <div className="preset-tools">
      <div className="inline">
        <Select value={current?.name} placeholder={mine.length ? '应用预设' : '暂无预设'} disabled={!mine.length}
          options={mine.map((p) => ({ value: p.name, label: p.name }))}
          onChange={(value) => {
            setName(value)
            onApply(mine.find((p) => p.name === value).values)
          }} />
        <button className="link-btn" onClick={() => setEditing(!editing)}>{editing ? '收起' : '保存预设'}</button>
        <button className="link-btn" onClick={() => { setName(''); onApply(defaultParams(feature)) }}>重置</button>
      </div>
      {editing && <>
        <div className="inline">
          <input className="input" maxLength={32} placeholder="本机预设名称" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="link-btn" disabled={!name.trim()} onClick={() => save()}>{current ? '更新' : '保存'}</button>
          {current && <button className="link-btn danger" onClick={() => save(true)}>删除</button>}
        </div>
        <div className="field-hint">仅保存本功能参数，不含路径和覆盖设置。</div>
      </>}
    </div>
  )
}
