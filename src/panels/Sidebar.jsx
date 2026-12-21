import { Fragment } from 'react'
import { visibleFeatures } from '../core/features.js'
import { FEATURE_ICON } from '../components/Icon.jsx'
import Icon from '../components/Icon.jsx'
import { setTheme, useStore } from '../core/store.js'

const THEME_OPTIONS = [
  { value: 'auto', icon: 'auto', label: '跟随系统' },
  { value: 'light', icon: 'sun', label: '白天' },
  { value: 'dark', icon: 'moon', label: '黑夜' }
]

/**
 * 按 GROUPS 顺序展示可见功能，每组之间画一条分隔线。
 * @param {{hiddenFeatures?: string[]}} props 在「应用设置」里被取消勾选的功能 id
 * @returns {JSX.Element}
 */
export default function Sidebar({ hiddenFeatures, onSelect }) {
  const featureId = useStore((s) => s.featureId)
  const theme = useStore((s) => s.config.theme || 'auto')
  const list = visibleFeatures(hiddenFeatures)
  let lastGroup = null

  return (
    <div className="sidebar">
      <div className="sidebar-nav">
        {list.map((f) => {
          const divider = lastGroup !== null && lastGroup !== f.group
          lastGroup = f.group
          return (
            <Fragment key={f.id}>
              {divider && <div className="nav-divider" />}
              <button
                className={`nav-item${featureId === f.id ? ' active' : ''}`}
                title={f.desc}
                onClick={() => onSelect(f.id)}
              >
                <Icon name={FEATURE_ICON[f.id] || 'sliders'} />
                <span>{f.name}</span>
              </button>
            </Fragment>
          )
        })}
      </div>

      <div className="sidebar-foot">
        <div className="theme-switch">
          {THEME_OPTIONS.map((o) => (
            <button
              key={o.value}
              className={theme === o.value ? 'active' : ''}
              title={o.label}
              aria-label={o.label}
              onClick={() => setTheme(o.value)}
            >
              <Icon name={o.icon} size={15} />
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
