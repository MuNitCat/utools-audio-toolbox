/**
 * 记一笔（去重 + 最新在前 + 最多 5 个），同时写回配置。
 * @param {string} raw 用户输入的艺术家名，空值直接忽略
 * @returns {string[]} 更新后的列表
 */
export function rememberArtist(raw) {
  const name = String(raw || '').trim()
  if (!name) return getState().config.artistHistory

  const prev = getState().config.artistHistory || []
  const rest = prev.filter((x) => x.toLowerCase() !== name.toLowerCase())
  const next = [name, ...rest].slice(0, LIMIT)

  saveConfig({ artistHistory: next })
  return next
}
