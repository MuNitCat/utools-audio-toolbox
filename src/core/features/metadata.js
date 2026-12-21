import * as A from '../args.js'
import { resolveOutput, stripExt, basename } from '../paths.js'
import { out, safeFormatFor, suffixField } from './shared.js'

export const metadata = {
  id: 'metadata',
  group: 'A',
  name: '标签与封面',
  desc: '批量写 title/artist/album，嵌入或导出封面',
  tool: 'audio_metadata',
  fields: [
    { key: 'autoFillNote', type: 'hint', text: '只修改填写的字段，留空保留各文件原值和封面。' },
    { key: 'title', label: '标题', type: 'text', default: '', placeholder: '留空则不改' },
    { key: 'artist', label: '艺术家', type: 'text', default: '', placeholder: '留空则不改', suggestions: 'artists' },
    { key: 'album', label: '专辑', type: 'text', default: '', placeholder: '留空则不改' },
    { key: 'albumArtist', label: '专辑艺术家', type: 'text', default: '', placeholder: '留空则不改' },
    { key: 'genre', label: '流派', type: 'text', default: '', placeholder: '留空则不改' },
    { key: 'date', label: '年份', type: 'text', default: '', placeholder: '留空则不改' },
    { key: 'comment', label: '备注', type: 'text', default: '', placeholder: '留空则不改' },
    { key: 'coverPath', label: '封面图片', type: 'file', default: '', accept: 'image' },
    { key: 'extractCover', label: '同时导出原封面', type: 'switch', default: false },
    { key: 'coverFormat', label: '导出格式', type: 'select', default: 'jpg', options: [
      { value: 'jpg', label: 'JPG' },
      { value: 'png', label: 'PNG' }
    ], showIf: (p) => Boolean(p.extractCover) },
    { key: 'titleFromName', label: '用文件名当标题', type: 'switch', default: false },
    suffixField,
    { key: 'notice', type: 'notice', text: '只改标签也会重写整个文件（2 小时 flac 大约几秒）。' }
  ],
  build(inputs, params, infos) {
    // 不支持附加封面的格式要向用户说明原因，避免只改了部分字段。
    const COVER_OK = new Set(['mp3', 'm4a', 'alac', 'flac', 'ogg'])
    return inputs.map((input, i) => {
      const info = infos[i] || {}
      const format = safeFormatFor(info)
      const output = out(input, params, A.outputExtOf(format), { suffix: params.suffix || '_tagged' })
      if (info.hasVideo) return { input, ops: [], skip: '请先提取视频音频，再修改标签' }
      if (params.coverPath && !COVER_OK.has(format)) return { input, ops: [], skip: '此格式不支持嵌入封面' }
      const tags = {}
      for (const key of ['title', 'artist', 'album', 'albumArtist', 'genre', 'date', 'comment']) {
        const v = params[key]
        if (v !== undefined && v !== null && String(v).trim() !== '') tags[key] = String(v).trim()
      }
      if (params.titleFromName) tags.title = stripExt(info.name || basename(input))

      const ops = []
      // 导出原封面放在前面，让任务结束时 task.output 仍指向音频文件
      if (params.extractCover && info.hasCover) {
        const coverOut = resolveOutput(input, {
          dir: params.outputDir || '',
          suffix: params.suffix ? `${params.suffix}_cover` : '_cover',
          ext: params.coverFormat || 'jpg',
          overwrite: Boolean(params.overwrite)
        })
        ops.push({
          type: 'ffmpeg',
          args: A.extractCover({ input, output: coverOut }),
          output: coverOut,
          weight: 0.3,
          label: '导出封面'
        })
      }

      ops.push({
        type: 'ffmpeg',
        args: A.writeMetadata({
          input,
          output,
          tags,
          keepCover: Boolean(info.hasCover && !info.hasVideo),
          coverPath: COVER_OK.has(format) ? params.coverPath || '' : '',
          format,
          threadCount: params.threadCount
        }),
        output,
        weight: 1,
        label: Object.keys(tags).length || params.coverPath ? '写标签' : '复制'
      })

      return { input, ops }
    })
  }
}

export const cover = {
  id: 'cover',
  group: 'A',
  hidden: true,
  name: '提取封面',
  desc: '把内嵌封面导成图片',
  tool: 'audio_cover',
  fields: [
    { key: 'notice', type: 'notice', text: '只处理带内嵌封面的文件；没有封面会直接跳过。' },
    { key: 'format', label: '图片格式', type: 'select', default: 'jpg', options: [
      { value: 'jpg', label: 'JPG' },
      { value: 'png', label: 'PNG' }
    ] }
  ],
  build(inputs, params, infos) {
    const result = []
    inputs.forEach((input, i) => {
      const info = infos[i] || {}
      if (!info.hasCover) {
        result.push({ input, ops: [], skip: '没有内嵌封面' })
        return
      }
      const output = out(input, params, params.format || 'jpg', { suffix: params.suffix || '_cover' })
      result.push({
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.extractCover({ input, output }),
            output,
            weight: 1,
            label: '提取封面'
          }
        ]
      })
    })
    return result
  }
}
