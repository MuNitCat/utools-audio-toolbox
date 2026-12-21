import { memo, useState } from 'react'
import { basename } from '../core/paths.js'
import { cancel, cancelAll, clearFinished, retry, retryAll } from '../core/queue.js'
import { useStore } from '../core/store.js'
import { formatClock } from '../core/format.js'
import Icon from '../components/Icon.jsx'

const STATE_TEXT = {
  pending: '等待中',
  running: '处理中',
  done: '完成',
  failed: '失败',
  canceled: '已取消',
  skipped: '跳过'
}

/**
 * 单条任务：跑动中显示百分比、速度、剩余时间；结束后显示产出文件名。
 * 「打开」按钮只对已完成的输出生效，避免指向半成品。
 * @param {{task: object}} props 任务快照
 * @returns {JSX.Element}
 */
const TaskRow = memo(function TaskRow({ task }) {
  const api = typeof window !== 'undefined' ? window.audioServices : null
  const name = basename(task.input)
  const stateText = task.status === 'running' && task.message ? task.message : STATE_TEXT[task.status] || task.status
  const pct = Math.max(0, Math.min(100, task.progress || 0))

  return (
    <div className="task">
      <div className="task-head">
        <span className="name" title={task.input}>
          {name}
        </span>
        {(task.status === 'running' || task.status === 'pending') && (
          <button className="link-btn" onClick={() => cancel(task.id)}>
            取消
          </button>
        )}
        {(task.status === 'failed' || task.status === 'canceled') && (
          <button className="link-btn" onClick={() => retry(task.id)}>
            重试
          </button>
        )}
        {task.status === 'done' && task.output && (
          <button
            className="icon-btn task-open"
            title="打开所在文件夹"
            aria-label="打开所在文件夹"
            onClick={() => api && api.openInFolder(task.output)}
          >
            <Icon name="folder" size={18} />
          </button>
        )}
        <span className={`state ${task.status}`}>
          {task.status === 'running' ? `${stateText} ${pct.toFixed(0)}%` : stateText}
        </span>
      </div>

      {(task.status === 'running' || task.status === 'pending') && (
        <div className="bar">
          <i style={{ width: `${pct}%` }} />
        </div>
      )}

      <div className="task-foot">
        <span>{task.featureName}</span>
        {task.status === 'running' && task.speed > 0 && <span>{task.speed.toFixed(1)}x</span>}
        {task.status === 'running' && task.eta > 0 && <span>剩 {formatClock(task.eta, false)}</span>}
        {task.status === 'done' && task.outputs && task.outputs.length > 1 && <span>{task.outputs.length} 个输出</span>}
        {task.status === 'done' && task.output && <span>{basename(task.output)}</span>}
      </div>

      {task.status === 'skipped' && <div className="field-hint">{task.message}</div>}
      {task.error && <div className="task-error">{task.error}</div>}
    </div>
  )
})

/** 活动任务置顶，大批次分页展示，仍可查看所有历史记录。 */
export default function Tasks() {
  const tasks = useStore((s) => s.tasks)
  const [page, setPage] = useState(0)
  if (!tasks.length) return null
  const running = []
  const pending = []
  const finished = []
  let failed = 0
  let canceled = 0
  for (const task of tasks) {
    if (task.status === 'running') running.push(task)
    else if (task.status === 'pending') pending.push(task)
    else finished.push(task)
    if (task.status === 'failed') failed++
    if (task.status === 'canceled') canceled++
  }
  const active = running.length + pending.length
  const pages = Math.ceil(tasks.length / 30)
  const index = Math.min(page, pages - 1)
  const ordered = [...running, ...pending, ...finished.reverse()]
  return (
    <div className="tasks">
      <div className="tasks-head">
        <span>{active ? `${active} 进行中` : `${tasks.length} 条任务`}</span>
        <span className="spacer" />
        {active > 0 && <button className="link-btn" onClick={cancelAll}>全部取消</button>}
        {!active && failed > 0 && <button className="link-btn" onClick={() => retryAll('failed')}>重试失败 ({failed})</button>}
        {!active && canceled > 0 && <button className="link-btn" onClick={() => retryAll('canceled')}>重试取消 ({canceled})</button>}
        {!active && <button className="link-btn" onClick={() => { clearFinished(); setPage(0) }}>清除</button>}
        {pages > 1 && <div className="inline">
          <button disabled={!index} onClick={() => setPage(index - 1)}>上一页</button>
          {index + 1}/{pages}
          <button disabled={index === pages - 1} onClick={() => setPage(index + 1)}>下一页</button>
        </div>}
      </div>
      {ordered.slice(index * 30, (index + 1) * 30).map((task) => <TaskRow key={task.id} task={task} />)}
    </div>
  )
}
