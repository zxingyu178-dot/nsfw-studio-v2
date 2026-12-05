import { describe, expect, it } from 'vitest'

import { promptLinkLabel, resolveImageTime } from './imageMeta'

describe('图片时间口径', () => {
  it('生成图优先任务完成时间', () => {
    expect(resolveImageTime(
      { job_id: 'job_1', created_at: '2026-01-01T00:00:00Z' },
      { finished_at: '2026-01-01T00:10:00Z' },
    )).toEqual({ label: '生成时间', value: '2026-01-01T00:10:00Z' })
  })

  it('任务未完成或缺失时回退入库时间', () => {
    expect(resolveImageTime(
      { job_id: 'job_1', created_at: '2026-01-01T00:00:00Z' },
      { finished_at: null },
    )).toEqual({ label: '生成时间', value: '2026-01-01T00:00:00Z' })
    expect(resolveImageTime(
      { job_id: 'job_1', created_at: '2026-01-01T00:00:00Z' },
      null,
    )).toEqual({ label: '生成时间', value: '2026-01-01T00:00:00Z' })
  })

  it('导入图显示入库时间，不用入库时间冒充生成时间', () => {
    expect(resolveImageTime(
      { job_id: null, created_at: '2026-01-01T00:00:00Z' },
      { finished_at: '2026-01-01T00:10:00Z' },
    )).toEqual({ label: '入库时间', value: '2026-01-01T00:00:00Z' })
  })
})

describe('提示词可读标签', () => {
  it('名称与版本拼接', () => {
    expect(promptLinkLabel({ promptId: 'prm_1', versionId: 'pv_3', name: '赛博少女', versionNo: 3 }))
      .toBe('赛博少女 · 第 3 版')
  })

  it('版本未知只显示名称', () => {
    expect(promptLinkLabel({ promptId: 'prm_1', versionId: null, name: '赛博少女', versionNo: null }))
      .toBe('赛博少女')
    expect(promptLinkLabel({ promptId: 'prm_1', versionId: 'pv_3', name: '赛博少女', versionNo: 0 }))
      .toBe('赛博少女')
  })

  it('无关联返回 null', () => {
    expect(promptLinkLabel(null)).toBeNull()
  })
})
