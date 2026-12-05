import { useEffect, useState, type MutableRefObject } from 'react'
import { Button, Select } from '../../../components/ui'
import { modelLabel, type ImageSort } from '../../../types/workbench'
import type {
  GalleryCategory,
  GalleryModel,
  GallerySeries,
  GallerySource,
  GallerySubmitSource,
} from '../hooks/useGalleryQuery'
import {
  DENSITY_OPTIONS,
  FIT_OPTIONS,
  LAYOUT_OPTIONS,
  type GalleryDensity,
  type GalleryFit,
  type GalleryLayout,
} from '../hooks/useGalleryPrefs'

/** 状态导航与审核入口由侧栏和页面标题栏承载；这里只保留视图、筛选和批量工具。 */

const SORT_OPTIONS: { value: ImageSort; label: string }[] = [
  { value: 'created_desc', label: '最新优先' },
  { value: 'created_asc', label: '最早优先' },
  { value: 'favorite', label: '收藏优先' },
  { value: 'size', label: '尺寸优先' },
]

const SOURCE_OPTIONS: { value: GallerySource; label: string }[] = [
  { value: '', label: '来源：全部' },
  { value: 'comfyui', label: '生成' },
  { value: 'import', label: 'V1 导入' },
]

/** 分类：动漫 = anime_generate 产物 + V1 导入的 Anima 输出；导入 = 全部外部导入。 */
const CATEGORY_OPTIONS: { value: GalleryCategory; label: string }[] = [
  { value: '', label: '分类：全部' },
  { value: 'anime', label: '动漫' },
  { value: 'imported', label: '导入' },
]

/** 提交来源四分类（固定顺序；none = 导入图/无 Job/未记录）。计数来自 /images/job-sources。 */
const SUBMIT_OPTIONS: { value: Exclude<GallerySubmitSource, ''>; label: string }[] = [
  { value: 'ai', label: 'AI 提交' },
  { value: 'web', label: '网页提交' },
  { value: 'resume', label: '续跑' },
  { value: 'none', label: '未记录' },
]

interface GalleryToolbarProps {
  view: 'flat' | 'group'
  onToggleView: () => void
  search: string
  onSearchChange: (value: string) => void
  searchInputRef: MutableRefObject<HTMLInputElement | null>
  source: GallerySource
  onSourceChange: (value: GallerySource) => void
  category: GalleryCategory
  onCategoryChange: (value: GalleryCategory) => void
  series: GallerySeries
  onSeriesChange: (value: GallerySeries) => void
  seriesOptions: { series: string; count: number }[]
  model: GalleryModel
  onModelChange: (value: GalleryModel) => void
  modelOptions: { model: string; count: number }[]
  submitSource: GallerySubmitSource
  onSubmitSourceChange: (value: GallerySubmitSource) => void
  submitSourceOptions: { value: string; count: number }[]
  sort: ImageSort
  onSortChange: (value: ImageSort) => void
  density: GalleryDensity
  onDensityChange: (value: GalleryDensity) => void
  layout: GalleryLayout
  onLayoutChange: (value: GalleryLayout) => void
  fit: GalleryFit
  onFitChange: (value: GalleryFit) => void
  selectMode: boolean
  onToggleSelect: () => void
  cleanupBusy: boolean
  onOpenCleanup: () => void
  reviewActions?: React.ReactNode
  importProgress: { done: number; total: number } | null
  importInputRef: MutableRefObject<HTMLInputElement | null>
  onImportChange: (event: React.ChangeEvent<HTMLInputElement>) => void
}

export function GalleryToolbar({
  view, onToggleView,
  search, onSearchChange, searchInputRef,
  source, onSourceChange, sort, onSortChange,
  category, onCategoryChange,
  series, onSeriesChange, seriesOptions,
  model, onModelChange, modelOptions,
  submitSource, onSubmitSourceChange, submitSourceOptions,
  density, onDensityChange, layout, onLayoutChange, fit, onFitChange,
  selectMode, onToggleSelect,
  reviewActions, cleanupBusy, onOpenCleanup, importProgress, importInputRef, onImportChange,
}: GalleryToolbarProps) {
  const [searchDraft, setSearchDraft] = useState(search)
  useEffect(() => setSearchDraft(search), [search])
  return (
    <div className="gal-toolbar gal-toolbar--filters">
      <div className="gal-segmented" role="group" aria-label="视图切换">
        <Button
          size="sm" variant={view === 'flat' ? 'primary' : 'secondary'}
          onClick={() => view !== 'flat' && onToggleView()}
        >
          网格
        </Button>
        <Button
          size="sm" variant={view === 'group' ? 'primary' : 'secondary'}
          onClick={() => view !== 'group' && onToggleView()}
        >
          按任务查看
        </Button>
      </div>
      <form
        className="gal-search"
        role="search"
        onSubmit={(event) => {
          event.preventDefault()
          onSearchChange(searchDraft.trim())
        }}
      >
        <input
          ref={searchInputRef}
          className="ds-input gal-search__input"
          aria-label="搜索图库"
          aria-keyshortcuts="/"
          title="按 / 快速聚焦搜索"
          placeholder="搜索提示词 / 文件名（回车）"
          value={searchDraft}
          onChange={(event) => setSearchDraft(event.target.value)}
          onKeyDown={(event) => {
            // 输入框内 Escape 只清空搜索，不冒泡到图库其它快捷键。
            if (event.key !== 'Escape' || (!searchDraft && !search)) return
            event.preventDefault()
            event.stopPropagation()
            setSearchDraft('')
            onSearchChange('')
          }}
        />
        <Button size="sm" variant="secondary" type="submit">搜索</Button>
        {search && (
          <Button
            size="sm" variant="ghost" type="button"
            onClick={() => { setSearchDraft(''); onSearchChange('') }}
          >
            清除
          </Button>
        )}
      </form>
      <Select
          aria-label="排序"
          value={sort}
          onChange={(event) => onSortChange(event.target.value as ImageSort)}
          options={SORT_OPTIONS.map(({ value, label }) => ({ value, label }))}
      />
      <details className="gal-toolbar__advanced">
        <summary className="ds-btn ds-btn--secondary ds-btn--sm">高级</summary>
        <div className="gal-toolbar__advanced-panel">
      <Select
          aria-label="分类"
          value={category}
          onChange={(event) => onCategoryChange(event.target.value as GalleryCategory)}
          options={CATEGORY_OPTIONS.map(({ value, label }) => ({ value, label }))}
      />
      {/* 0024：系列（如「末世后宫」）；候选项由 /api/v1/images/series 动态提供 */}
      <Select
          aria-label="系列"
          value={series}
          onChange={(event) => onSeriesChange(event.target.value)}
          options={[
            { value: '', label: '系列：全部' },
            ...seriesOptions.map(({ series: name, count }) => ({
              value: name,
              label: `${name}（${count}）`,
            })),
            ...(series && !seriesOptions.some((option) => option.series === series)
              ? [{ value: series, label: series }]
              : []),
          ]}
      />
      {/* 底模：来自任务快照（/api/v1/images/models）；未记录旧图可单独筛选 */}
      <Select
          aria-label="底模"
          value={model}
          onChange={(event) => onModelChange(event.target.value)}
          options={[
            { value: '', label: '底模：全部' },
            ...modelOptions.map(({ model: name, count }) => ({
              value: name,
              label: `${modelLabel(name) ?? name}（${count}）`,
            })),
            { value: '__none__', label: '底模：未记录' },
            ...(model && model !== '__none__' && !modelOptions.some((option) => option.model === model)
              ? [{ value: model, label: modelLabel(model) ?? model }]
              : []),
          ]}
      />
      {/* 提交来源：AI 直提/网页/续跑/未记录；候选计数来自 /api/v1/images/job-sources */}
      <Select
          aria-label="提交"
          value={submitSource}
          onChange={(event) => onSubmitSourceChange(event.target.value as GallerySubmitSource)}
          options={[
            { value: '', label: '提交：全部' },
            ...SUBMIT_OPTIONS.map(({ value, label }) => {
              const option = submitSourceOptions.find((item) => item.value === value)
              return { value, label: option ? `${label}（${option.count}）` : label }
            }),
          ]}
      />
      <Select
          aria-label="来源"
          value={source}
          onChange={(event) => onSourceChange(event.target.value as GallerySource)}
          options={SOURCE_OPTIONS.map(({ value, label }) => ({ value, label }))}
      />
      <Select
          aria-label="网格密度"
          value={density}
          onChange={(event) => onDensityChange(event.target.value as GalleryDensity)}
          options={DENSITY_OPTIONS.map(({ value, label }) => ({ value, label }))}
      />
      <Select
          aria-label="图库布局"
          value={layout}
          onChange={(event) => onLayoutChange(event.target.value as GalleryLayout)}
          options={LAYOUT_OPTIONS.map(({ value, label }) => ({ value, label }))}
      />
      <Select
          aria-label="图片适应"
          value={fit}
          onChange={(event) => onFitChange(event.target.value as GalleryFit)}
          options={FIT_OPTIONS.map(({ value, label }) => ({ value, label }))}
      />

        </div>
      </details>
      <span className="gal-toolbar__spacer" />
      {reviewActions}

      <Button
        size="sm" variant={selectMode ? 'primary' : 'secondary'}
        onClick={onToggleSelect}
      >
        {selectMode ? '退出选择' : '选择'}
      </Button>
      <Button
        size="sm" variant="secondary"
        disabled={importProgress !== null}
        onClick={() => importInputRef.current?.click()}
      >
        {importProgress ? `导入中 ${importProgress.done} / ${importProgress.total}` : '导入'}
      </Button>
      <Button size="sm" variant="danger" disabled={cleanupBusy} onClick={onOpenCleanup}>
        {cleanupBusy ? '准备中…' : '清理废片'}
      </Button>

      <input
        ref={importInputRef}
        type="file"
        accept=".jpg,.jpeg,.png,.webp"
        multiple
        hidden
        onChange={(event) => onImportChange(event)}
      />
    </div>
  )
}
