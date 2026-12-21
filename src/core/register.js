/**
 * MCP 工具注册入口。
 * 关键：必须在模块加载时就注册，不能等 React 挂载 ——
 * MCP 调用会在插件未打开时静默拉起插件，只等 registerTool 完成。
 */

import { registerAllTools } from './mcp.js'

const register = typeof window !== 'undefined' && window.audioServices?.registerAudioTool
if (typeof register === 'function') {
  try {
    const count = registerAllTools(register)
    console.log(`[utools-audio-toolbox] 已注册 ${count} 个 MCP 工具`)
  } catch (err) {
    console.error('[utools-audio-toolbox] 注册 MCP 工具失败：', err)
  }
} else {
  console.warn('[utools-audio-toolbox] 当前环境没有可用的 MCP 注册接口')
}
