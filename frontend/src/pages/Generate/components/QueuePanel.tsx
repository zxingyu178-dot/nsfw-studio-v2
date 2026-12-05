import { Link } from 'react-router-dom'
import { useState, type DragEvent, type ReactNode } from 'react'
import { ApiRequestError } from '../../../api/client'
import { Badge, ConfirmModal, StatusBadge } from '../../../components/ui'
import { ActionButton, IconButton, IconCancel, IconPause, IconPrev, IconResume } from '../../../components/ui/ui3'
import {
  cancelJob,
  clearStaleJobs,
  pauseJob,
  pauseQueue,
  reorderQueue,
  resumeInterruptedJobs,
  resumeJob,
  resumeQueue,
  useJobStore,
} from '../../../stores/jobStore'
import { MODULE_LABEL, modelLabel, shortJobId, type QueueJobSummaryDTO, type ResumeInterruptedResult } from '../../../types/workbench'
import { JobPromptSource } from './JobPromptSource'

/** 队列自动暂停原因 → 中文说明（reason 形如 CODE 或 CODE: detail）。 */
const PAUSE_REASON_LABEL: Record<string, string> = {
  USER_REQUEST: '用户手动暂停',
  JOB_ORPHANED: '任务与执行器失去联系，已自动中断',
  WORKER_INTERNAL_ERROR: '后台执行器异常',
  ENGINE_OFFLINE: '无法连接生图引擎',
  ENGINE_TIMEOUT: '引擎执行超时',
  ENGINE_STALLED: '引擎采样卡死',
  DISK_SPACE_CRITICAL: '磁盘空间严重不足',
}

function describePauseReason(reason: string | null | undefined): string {
  if (!reason) return '未知原因'
  const [code, detail] = reason.split(/[:：]\s*/, 2)
  const label = PAUSE_REASON_LABEL[code]
  if (!label) return reason
  return detail ? `${label}：${detail}` : label
}

function describeRecovery(result: ResumeInterruptedResult): string {
  const recovered = result.requeued_count + result.resumed_count
  const changed = result.skipped.filter(({ reason }) => reason === 'WORKFLOW_CHANGED').length
  const other = result.skipped.filter(({ reason }) => reason !== 'WORKFLOW_CHANGED')
  const messages: string[] = []
  if (recovered) messages.push(`已恢复 ${recovered} 个中断任务`)
  if (changed) messages.push(`${changed} 个旧任务因工作流改版已跳过，可清理后重新生成`)
  if (other.length) {
    const reasons = [...new Set(other.map(({ reason }) => reason))]
    messages.push(`另有 ${other.length} 个任务已跳过（${reasons.join('、')}）`)
  }
  if (result.errors.length) messages.push(`${result.errors.length} 个任务恢复失败`)
  return messages.join('；') || '没有可恢复的中断任务'
}

/**
 * 队列面板（规范 §五十四）：队列标题 + 全局暂停/继续 + 自动暂停提示 + 固定高度内部滚动列表。
 * 拖拽排序（draggable + DnD handlers）、优先/暂停/取消与队列暂停/继续全部保留。
 * v0.13.2：新增"清理陈旧任务"（跨重启遗留 QUEUED/RUNNING/PAUSED/INTERRUPTED → CANCELLED，不删图）。
 */
export function QueuePanel({ showScheduleControls = true, compactMaintenance = false }: { showScheduleControls?: boolean; compactMaintenance?: boolean } = {}) {
  const store = useJobStore()
  const [dragJobId, setDragJobId] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearNotice, setClearNotice] = useState<string | null>(null)
  const [recoverNotice, setRecoverNotice] = useState<{ message: string; failed: boolean } | null>(null)
  const [recovering, setRecovering] = useState(false)

  const [tab, setTab] = useState<'queued' | 'paused' | 'history'>('queued')
  const [expanded, setExpanded] = useState<string | null>(null)
  const queued = store.queue?.queued ?? []
  const paused = store.queue?.paused ?? []
  const queueHasActivity = Boolean(store.queue?.running) || queued.length > 0

  async function handleClearStale(): Promise<void> {
    setConfirmClear(false)
    const n = await clearStaleJobs()
    setClearNotice(n > 0 ? `已清理 ${n} 个陈旧任务` : '没有需要清理的陈旧任务')
  }

  async function handleResumeInterrupted(): Promise<void> {
    setRecovering(true)
    setRecoverNotice(null)
    try {
      const result = await resumeInterruptedJobs()
      setRecoverNotice({ message: describeRecovery(result), failed: result.errors.length > 0 })
    } catch (error) {
      setRecoverNotice({
        message: error instanceof ApiRequestError ? `恢复中断任务失败：${error.message}` : '恢复中断任务失败',
        failed: true,
      })
    } finally {
      setRecovering(false)
    }
  }

  function moveBefore(sourceId: string, targetId: string): void {
    const ids = (store.queue?.queued ?? []).map((item) => item.id)
    const from = ids.indexOf(sourceId)
    const to = ids.indexOf(targetId)
    if (from < 0 || to < 0 || from === to) return
    const [moved] = ids.splice(from, 1)
    ids.splice(to, 0, moved)
    void reorderQueue(ids)
  }

  function moveToFront(jobId: string): void {
    const ids = (store.queue?.queued ?? []).map((item) => item.id)
    if (ids.indexOf(jobId) <= 0) return
    void reorderQueue([jobId, ...ids.filter((id) => id !== jobId)])
  }

  return (
    <section className="wb-queue">
      <div className="wb-queue__head">
        <div className="wb-queue__head-left">
          <h3 className="wb-queue__title">队列</h3>
          <span className="wb-queue__count" aria-label={`等待任务 ${queued.length + paused.length} 个`}>
            · {queued.length + paused.length}
          </span>
        </div>
        <div className="wb-queue__head-right">
          {!compactMaintenance && <ActionButton onClick={() => setConfirmClear(true)}>清理陈旧任务</ActionButton>}
          {showScheduleControls && queueHasActivity && (
            store.queue?.worker.queue_paused ? (
              <ActionButton onClick={() => void resumeQueue()}>继续队列</ActionButton>
            ) : (
              <ActionButton onClick={() => void pauseQueue()}>暂停队列</ActionButton>
            )
          )}
        </div>
      </div>
      {showScheduleControls && queueHasActivity && (
        <p className="wb-queue__note">队列只调度后续任务；释放/停止后台引擎请用顶部 Power。</p>
      )}
      {clearNotice && (
        <p className="muted" role="status" data-testid="clear-stale-notice" onClick={() => setClearNotice(null)}>
          {clearNotice}
        </p>
      )}
      {recoverNotice && (
        <p className={recoverNotice.failed ? 'ds-notice ds-notice--warning' : 'muted'}
          role={recoverNotice.failed ? 'alert' : 'status'} onClick={() => setRecoverNotice(null)}>
          {recoverNotice.message}
        </p>
      )}
      {store.queue?.worker.queue_paused && (
        <div className="ds-notice ds-notice--warning" role="alert">
          <p>队列已暂停：{describePauseReason(store.queue.worker.queue_paused_reason)}</p>
          {showScheduleControls && <ActionButton onClick={() => void resumeQueue()}>恢复队列</ActionButton>}
          <ActionButton loading={recovering} onClick={() => void handleResumeInterrupted()}>恢复中断任务</ActionButton>
        </div>
      )}
      {compactMaintenance && <div className="production-queue-tabs">
        {(['queued', 'paused', 'history'] as const).map((key, index) => <button key={key} type="button" className={'ds-btn ds-btn--sm ds-btn--' + (tab === key ? 'primary' : 'ghost')}
          aria-pressed={tab === key} onClick={() => { setTab(key); setExpanded(null) }}>{['等待 ('+queued.length+')','暂停 ('+paused.length+')','历史'][index]}</button>)}
      </div>}
      {compactMaintenance && tab === 'history' && <Link className="ds-btn ds-btn--secondary ds-btn--sm" to="/prompts?view=history">查看任务历史</Link>}
      {(!compactMaintenance ? queued.length + paused.length === 0 : tab === 'queued' ? !queued.length : tab === 'paused' && !paused.length) &&
        <p className="muted">暂无任务</p>}
      {/* 紧凑队列：列表固定高度 + 内部滚动，20+ 任务不再撑高右栏；标题/暂停按钮/自动暂停提示固定在滚动区外。 */}
      <ul
        className="wb-queue-list wb-queue-list--scroll"
        style={{ maxHeight: '300px', overflowY: 'auto' }}
      >
        {(!compactMaintenance || tab === 'queued') && queued.map((item, index) => (
          <QueueRow
            key={item.id}
            job={item}
            accordion={compactMaintenance ? { open: expanded === item.id, toggle: () => setExpanded(expanded === item.id ? null : item.id) } : undefined}
            draggable
            dragging={dragJobId === item.id}
            onDragStart={() => setDragJobId(item.id)}
            onDragOver={(event) => event.preventDefault()}
            onDrop={() => {
              if (dragJobId) moveBefore(dragJobId, item.id)
              setDragJobId(null)
            }}
            onDragEnd={() => setDragJobId(null)}
            actions={
              <>
                {index > 0 && (
                  <IconButton icon={<IconPrev size={14} />} label="优先" tooltip="置顶优先" onClick={() => moveToFront(item.id)} />
                )}
                <IconButton icon={<IconPause size={14} />} label="暂停" onClick={() => void pauseJob(item.id)} />
                <IconButton icon={<IconCancel size={14} />} label="取消" onClick={() => void cancelJob(item.id)} />
              </>
            }
          />
        ))}
        {(!compactMaintenance || tab === 'paused') && paused.map((item) => (
          <QueueRow
            key={item.id}
            job={item}
            accordion={compactMaintenance ? { open: expanded === item.id, toggle: () => setExpanded(expanded === item.id ? null : item.id) } : undefined}
            actions={
              <>
                <IconButton icon={<IconResume size={14} />} label="继续" onClick={() => void resumeJob(item.id)} />
                <IconButton icon={<IconCancel size={14} />} label="取消" onClick={() => void cancelJob(item.id)} />
              </>
            }
          />
        ))}
      </ul>
      {compactMaintenance && <details className="production__maintenance">
        <summary>队列维护</summary>
        <ActionButton onClick={() => setConfirmClear(true)}>清理陈旧任务</ActionButton>
      </details>}
      <ConfirmModal
        open={confirmClear}
        title="清理陈旧任务？"
        message="会把上次未正常结束的排队中 / 运行中 / 已暂停任务标记为已中断，不会删除已生成的图片。"
        confirmText="清理"
        cancelText="取消"
        onConfirm={() => void handleClearStale()}
        onCancel={() => setConfirmClear(false)}
      />
    </section>
  )
}

// ===== 队列行 =====

interface QueueRowProps {
  job: QueueJobSummaryDTO
  actions: ReactNode
  accordion?: { open: boolean; toggle: () => void }
  draggable?: boolean
  dragging?: boolean
  onDragStart?: () => void
  onDragOver?: (event: DragEvent) => void
  onDrop?: () => void
  onDragEnd?: () => void
}

function QueueRow({ job, actions, accordion, draggable, dragging, onDragStart, onDragOver, onDrop, onDragEnd }: QueueRowProps) {
  const excerpt = job.positive_prompt_snapshot.trim() || '（无 Prompt）'
  const model = modelLabel(job.model)
  return (
    <li
      className={`wb-queue-item${dragging ? ' wb-queue-item--dragging' : ''}`}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
    >
      <div className="wb-queue-item__body">
        <div className="wb-queue-item__title">
          {draggable && <span className="wb-queue-item__handle" title="拖拽排序" aria-hidden="true">⋮⋮</span>}
          {job.status === 'PAUSED' && <StatusBadge status="PAUSED" />}
          {/* AI/Agent 直接提交的任务在队列里单独标识，避免与页面提交混淆。 */}
          {job.source === 'agent' && <Badge tone="info">AI 提交</Badge>}
          {accordion && <button type="button" className="ds-btn ds-btn--ghost ds-btn--sm" aria-expanded={accordion.open} onClick={accordion.toggle}>{accordion.open ? "▾" : "▸"} <span title={excerpt}>{excerpt.slice(0,18)}</span></button>}
          {!accordion && <span title={excerpt}>{excerpt.length > 18 ? `${excerpt.slice(0, 18)}…` : excerpt}</span>}
        </div>
        {/* 引用提示词库版本提交的任务显示可读溯源；精确有效时可直接跳到该版本图库。 */}
        {(!accordion || accordion.open) && <><JobPromptSource job={job} />
        <div className="wb-queue-item__meta muted">
          {shortJobId(job.id)} · {model ? `${model} · ` : ''}{job.requested_count} 张 ·{' '}
          {job.stages && job.stages.length > 1
            ? job.stages.map((stage) => MODULE_LABEL[stage.module_id] ?? stage.module_id).join(' + ')
            : MODULE_LABEL[job.module_id ?? ''] ?? '基础生成'}
        </div></>}
      </div>
      {(!accordion || accordion.open) && <div className="wb-queue-item__actions">{actions}</div>}
    </li>
  )
}
