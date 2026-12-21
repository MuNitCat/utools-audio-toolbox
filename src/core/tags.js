/** 从探测结果里取常见标签，供单文件占位提示使用 */

const ALIASES = {
  title: ['title', 'TITLE', 'TIT2'],
  artist: ['artist', 'ARTIST', 'TPE1', 'album_artist_artist'],
  album: ['album', 'ALBUM', 'TALB'],
  albumArtist: ['albumartist', 'album_artist', 'ALBUMARTIST', 'ALBUM_ARTIST', 'TPE2'],
  genre: ['genre', 'GENRE', 'TCON'],
  date: ['date', 'year', 'DATE', 'YEAR', 'TDRC'],
  comment: ['comment', 'COMMENT', 'COMM']
}

const FIELDS = Object.keys(ALIASES)

/**
 * 按别名列表取第一个非空标签值：不同容器的键名不统一（id3 / vorbis / mp4）。
 * @param {Record<string, string>} tags probe 得到的标签表
 * @param {string} field 表单字段名（ALIASES 的键）
 * @returns {string} 去首尾空白后的值；没有则空字符串
 */
function readTag(tags, field) {
  if (!tags) return ''
  for (const key of ALIASES[field]) {
    const value = tags[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/**
 * 读取标签用于提示，避免把首个文件的标签写入整批文件。
 * @param {object} info probe 结果（只读 info.tags）
 * @returns {Record<string, string>} 原始标签
 */
export function tagsToParams(info) {
  const tags = (info && info.tags) || {}
  const out = {}
  for (const field of FIELDS) {
    const value = readTag(tags, field)
    if (value) out[field] = value
  }
  return out
}
