import { Button } from '../../../components/ui'

export interface GalleryFilterChip {
  key: string
  label: string
  onRemove: () => void
}

/**
 * 图库当前筛选一览：所有生效条件在同一行可见、可单独移除，并提供清除全部。
 * 仅负责展示与回调；筛选事实源仍是 URL 参数。
 */
export function GalleryActiveFilters({
  chips, onClearAll,
}: {
  chips: GalleryFilterChip[]
  onClearAll: () => void
}) {
  if (chips.length === 0) return null
  return (
    <div className="gal-active-filters" role="group" aria-label="当前筛选">
      <span className="gal-active-filters__label">筛选</span>
      {chips.map((chip) => (
        <span key={chip.key} className="gal-active-filter">
          {chip.label}
          <button
            type="button"
            className="gal-active-filter__remove"
            aria-label={`移除筛选：${chip.label}`}
            title="移除该筛选"
            onClick={chip.onRemove}
          >
            ×
          </button>
        </span>
      ))}
      <Button size="xs" variant="ghost" onClick={onClearAll}>
        清除全部
      </Button>
    </div>
  )
}
