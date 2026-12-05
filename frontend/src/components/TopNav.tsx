import { useEffect, useId, useRef, useState } from 'react'
import { NavLink, useLocation } from 'react-router-dom'
import { getHealth } from '../api/client'
import { useJobStore } from '../stores/jobStore'
import type { QueueDTO } from '../types/workbench'
import { hudSnapshot } from '../pages/Generate/workbench/workbenchProgress'
import { ThemeToggle } from './ThemeToggle'
import { PowerControl } from './PowerMenu'
import { IconChevronDown, IconGrid } from './ui/icons'
import { IconHome, IconQuote, IconSettings, IconSpark, StatusPill, type StatusTone } from './ui/ui3'

import { EngineControlPopover } from './EngineControlPopover'

const NAV_ITEMS = [
  { to: '/', label: '生产台', Icon: IconHome },
  { to: '/gallery', label: '图库', Icon: IconGrid },
]

const TOOL_ITEMS = [
  { to: '/generate', label: '手动出图', Icon: IconSpark },
  { to: '/prompts', label: '词库与历史', Icon: IconQuote },
  { to: '/assets', label: '素材', Icon: IconGrid },
  { to: '/settings', label: '设置', Icon: IconSettings },
]

export function NavigationRail() {
  const { queue, snapshotFailed } = useJobStore()
  const [toolsOpen, setToolsOpen] = useState(false)
  const toolsId = useId()
  const toggle = useRef<HTMLButtonElement>(null)

  function closeTools(restoreFocus = false) {
    setToolsOpen(false)
    if (restoreFocus) toggle.current?.focus()
  }
  const activeTasks = queue && !snapshotFailed
    ? Number(!!queue.running) + queue.queued.length + queue.paused.length
    : 0

  return (
    <nav className="nav-rail" aria-label="主导航">
      <NavLink to="/" className="nav-rail__brand"><IconSpark size={18} /> Studio</NavLink>
      {NAV_ITEMS.map(({ to, label, Icon }) => (
        <NavLink key={to} to={to} end={to === '/'} className="nav-rail__link">
          <Icon size={18} />
          <span>{label}</span>
          {to === '/' && activeTasks > 0 && (
            <span className="nav-rail__count" aria-label={activeTasks + ' 个运行、排队或暂停任务'}>
              {activeTasks > 99 ? '99+' : activeTasks}
            </span>
          )}
        </NavLink>
      ))}
      <div className="nav-rail__more" data-expanded={toolsOpen}
        onBlur={event => {
          if (toolsOpen && !event.currentTarget.contains(event.relatedTarget)) closeTools()
        }}
        onKeyDown={event => {
          if (toolsOpen && event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeTools(true)
          }
        }}>
        <button type="button" className="nav-rail__link nav-rail__more-toggle" ref={toggle}
          aria-controls={toolsId} aria-expanded={toolsOpen} onClick={() => setToolsOpen(open => !open)}>
          <IconChevronDown size={18} /><span>更多</span>
        </button>
        <div className="nav-rail__tools" id={toolsId}>
          {TOOL_ITEMS.map(({ to, label, Icon }) => (
            <NavLink key={to} className="nav-rail__link" to={to}
              onClick={() => { if (toolsOpen) closeTools(true) }}>
              <Icon size={18} /><span>{label}</span>
            </NavLink>
          ))}
          <details className="nav-rail__filter"><summary className="nav-rail__link"><IconSpark size={18} /><span>过滤口</span></summary><p>未接入</p></details>
        </div>
      </div>
    </nav>
  )
}

export interface QueueStatusSummary {
  label: string
  tone: StatusTone
  ariaLabel: string
}

/** 顶栏队列胶囊：只聚合已加载的队列快照；空闲返回 null（不占位、不额外轮询）。
 *  有运行中任务且可算出总进度时，把“生成中 1”替换为“生成中 N%”，跨页面也能看到实时进度。 */
export function queueStatusSummary(
  queue: QueueDTO | null,
  progressPercent: number | null = null,
): QueueStatusSummary | null {
  if (!queue) return null
  const running = queue.running ? 1 : 0
  const queued = queue.queued.length
  const paused = queue.paused.length
  if (!running && !queued && !paused) return null
  const images = queue.queued.reduce(
    (sum, job) => sum + Math.max(0, job.requested_count || 0), 0,
  )
  const percent = progressPercent != null && Number.isFinite(progressPercent)
    ? Math.max(0, Math.min(100, Math.round(progressPercent)))
    : null
  const parts: string[] = []
  if (queue.worker.queue_paused) parts.push('队列暂停')
  if (running) parts.push(percent != null ? `生成中 ${percent}%` : `生成中 ${running}`)
  if (queued) parts.push(`排队 ${queued}`)
  if (paused) parts.push(`暂停 ${paused}`)
  if (images > 0) parts.push(`${images} 张`)
  return {
    label: parts.join(' · '),
    tone: queue.worker.queue_paused || paused ? 'conflict' : running ? 'online' : 'starting',
    ariaLabel: `创作队列：${parts.join('，')}`,
  }
}

export function QueueStatusPill({
  queue,
  progressPercent = null,
}: {
  queue: QueueDTO | null
  progressPercent?: number | null
}) {
  const summary = queueStatusSummary(queue, progressPercent)
  if (!summary) return null
  return (
    <NavLink
      to="/#production-queue"
      className="topnav__queue"
      aria-label={summary.ariaLabel}
      title={summary.ariaLabel}
    >
      <StatusPill tone={summary.tone}>{summary.label}</StatusPill>
    </NavLink>
  )
}

export function TopNav() {
  const { pathname } = useLocation()
  const { engine, engineLoaded, snapshotFailed, queue, liveProgressByStageItem } = useJobStore()
  const [studioOnline, setStudioOnline] = useState<boolean | null>(null)
  const [engineOpen, setEngineOpen] = useState(false)
  const page = [...NAV_ITEMS, ...TOOL_ITEMS].find(({ to }) => pathname === to)?.label
  // 运行中任务的总进度：复用工作台 HUD 的跨 Stage 加权口径，跨页面展示同一数字。
  const runningPercent = queue?.running
    ? hudSnapshot(queue.running, liveProgressByStageItem).overall
    : null

  useEffect(() => {
    let active = true
    let checking = false

    const check = async () => {
      if (!active || checking || document.hidden) return
      checking = true
      try {
        const health = await getHealth()
        if (active) setStudioOnline(health.status === 'ok')
      } catch {
        if (active) setStudioOnline(false)
      } finally {
        checking = false
      }
    }

    void check()
    const timer = window.setInterval(check, 15000)
    document.addEventListener('visibilitychange', check)
    return () => {
      active = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [])

  return (
    <header className="topnav">
      {pathname === '/' ? (
        <h1 className="topnav__brand">生产台</h1>
      ) : (
        <span className="topnav__brand">{page ?? 'NSFW Studio'}</span>
      )}
      <div className="topnav__right">
        <QueueStatusPill queue={snapshotFailed ? null : queue} progressPercent={runningPercent} />
        <StatusPill tone={studioOnline ? 'online' : 'offline'} pulse={studioOnline === null}>
          Studio {studioOnline === null ? '检测中' : studioOnline ? '在线' : '离线'}
        </StatusPill>
        <span className="engine-status-wrap" data-engine-trigger>
          <button type="button" className="engine-status--trigger" onClick={() => setEngineOpen(open => !open)}
            aria-expanded={engineOpen} aria-haspopup="dialog" aria-label="生图引擎控制">
            <span className="topnav__engine-status"><StatusPill tone={engine?.online && !snapshotFailed ? 'online' : 'offline'}>
              ComfyUI {snapshotFailed || (engineLoaded && !engine) ? '状态未知' : !engineLoaded ? '检测中' : engine?.online ? '在线' : '离线'}
            </StatusPill></span>
            <span className="topnav__engine-label">引擎控制</span>
          </button>
          {engineOpen && <EngineControlPopover onClose={() => setEngineOpen(false)} />}
        </span>
        <ThemeToggle />
        <PowerControl />
      </div>
    </header>
  )
}
