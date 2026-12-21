import { useEffect } from 'react'
import MainPage from './pages/MainPage.jsx'
import Toast from './components/Toast.jsx'
import { addPaths } from './core/ingest.js'
import { applyTheme, setState, toast } from './core/store.js'
import { restoreFeature } from './core/features.js'

/**
 * 根组件：挂载时做一次性初始化 —— 读配置、应用主题、载入艺术家历史、
 * 清理上次运行留下的临时文件，并订阅宿主的「带文件进入插件」事件。
 * @returns {JSX.Element} 主界面 + 全局提示条
 */
export default function App() {
  useEffect(() => {
    const api = window.audioServices
    if (!api) return
    if (typeof api.onEnterFiles !== 'function' || typeof api.getBinariesAsync !== 'function' ||
        typeof api.registerAudioTool === 'undefined') {
      toast('插件桥接服务需要更新，请完全退出插件后重新进入', 'error')
    }
    const config = api.getConfig()
    applyTheme(config.theme)
    setState({ config, featureId: restoreFeature(config) })
    try {
      api.cleanupTemp(24 * 3600 * 1000)
    } catch (_) {}
    if (config._localDegraded) toast('本机配置目录不可写，本次设置仅在当前会话生效', 'error')

    // 宿主事件只由 preload 注册，页面接收已授权的文件。
    return api.onEnterFiles?.(addPaths)
  }, [])

  return (
    <>
      <MainPage />
      <Toast />
    </>
  )
}
