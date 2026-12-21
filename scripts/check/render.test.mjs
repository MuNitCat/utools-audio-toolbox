/** 服务端渲染检查页面、功能表单和查看器的模块连接，不代替宿主交互验证。 */
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { createServer } from 'vite'

const server = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true, include: [] },
  appType: 'custom'
})
try {
  const { default: MainPage } = await server.ssrLoadModule('/src/pages/MainPage.jsx')
  const { setState } = await server.ssrLoadModule('/src/core/store.js')
  const { FEATURES } = await server.ssrLoadModule('/src/core/features.js')
  const render = () => renderToString(React.createElement(MainPage))
  assert.ok(render().includes('未添加文件'))
  const files = [{ path: '/a/track.flac', info: { ok: true, name: 'track.flac', ext: 'flac', duration: 90 } }]
  const tasks = [{ id: '1', input: files[0].path, status: 'failed', error: '测试失败' }]
  for (const feature of FEATURES.filter((f) => !f.hidden)) {
    const viewer = feature.id === 'visualize'
    setState({ featureId: feature.id, files, tasks, config: viewer ? { hiddenFeatures: [] } : {} })
    const html = render()
    assert.equal(html.match(/class="nav-item/g).length, viewer ? 11 : 10)
    assert.ok(html.includes('nav-item active'))
    if (feature.id === 'edit') assert.ok(html.includes('处理顺序'))
    if (feature.id === 'clip') assert.ok(html.includes('试听选区'))
    assert.ok(html.includes(viewer ? '生成完整图' : '重试失败'))
  }
  console.log('✓ 空状态、默认侧栏、各功能表单与查看器渲染通过')
} finally {
  await server.close()
}
