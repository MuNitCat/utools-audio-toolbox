'use strict'

/**
 * 宿主 API 的冻结快照 —— preload 内唯一允许碰 `window.utools` 的地方。
 *
 * 为什么不能每次现读：preload 与页面共享同一个 window（`window.audioServices` 就挂在那里），
 * 页面同样改得到 `window.utools.showOpenDialog`。只要 preload 在调用时才读属性，
 * 页面把 showOpenDialog 换成「返回任意路径」的假实现之后，chooseFiles / chooseDir /
 * pickFfmpeg 拿到的全是页面指定的路径 —— 白名单又回到「页面可自行扩权」。
 *
 * 所以这里在**模块加载时**（preload 先于页面脚本执行）把函数值本身取出来并绑定：
 * 缓存对象没有意义（页面改的是同一个对象的属性），必须冻结函数引用。
 * 页面之后再怎么写 `window.utools.*`，preload 用的还是这里存下的真货。
 */

const UT = (typeof window !== 'undefined' ? window.utools : globalThis.utools) || {}

/**
 * @param {string} name 宿主方法名
 * @returns {Function|null} 绑定到宿主对象的函数副本；宿主没提供该方法时为 null
 */
function grab(name) {
  const fn = UT[name]
  if (typeof fn !== 'function') return null
  try {
    return fn.bind(UT)
  } catch (_) {
    return null
  }
}

/**
 * 同步库同样按方法冻结：页面替换 `utools.dbStorage`、或改写它的方法，
 * 都影响不到这里存下的三个引用。
 * @returns {{getItem: Function, setItem: Function, removeItem: Function}|null}
 */
function grabStorage() {
  const s = UT.dbStorage
  if (!s || typeof s.getItem !== 'function' || typeof s.setItem !== 'function') return null
  return {
    getItem: s.getItem.bind(s),
    setItem: s.setItem.bind(s),
    removeItem: typeof s.removeItem === 'function' ? s.removeItem.bind(s) : () => {}
  }
}

module.exports = {
  registerTool: grab('registerTool'),
  /** uTools 版本号：页面据此提示 7.x 旧版升级（不直接暴露给页面） */
  getAppVersion: grab('getAppVersion'),
  /** 系统目录（只认 desktop / downloads，见 index.js 的 PATH_NAMES） */
  getPath: grab('getPath'),
  /** 文件 / 目录选择框：所有「用户手势带来的路径」都从它来 */
  showOpenDialog: grab('showOpenDialog'),
  /** 插件临时目录：guard.isTemp 的判定基准 */
  getPluginTempPath: grab('getPluginTempPath'),
  /** 宿主内置 ffmpeg */
  runFFmpeg: grab('runFFmpeg'),
  /** 「带文件进入插件」事件：preload 独占注册 */
  onPluginEnter: grab('onPluginEnter'),
  shellOpenPath: grab('shellOpenPath'),
  shellShowItemInFolder: grab('shellShowItemInFolder'),
  shellOpenExternal: grab('shellOpenExternal'),
  showNotification: grab('showNotification'),
  copyText: grab('copyText'),
  /** 同步库（跨设备偏好） */
  dbStorage: grabStorage()
}
