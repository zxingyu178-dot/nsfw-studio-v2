import { beforeEach, describe, expect, it } from 'vitest'
import { emptyWorkbenchSnapshot, getWorkbenchState, hydrateWorkbench, resetWorkbench, setModuleCatalog, setPrimaryModule, snapshotFromState } from './workbenchStore'
import type { ModuleCapabilitiesDTO, WorkflowModuleRef } from '../types/workbench'

const pinned: WorkflowModuleRef = { module_id: 'retired', module_version: 'v1', provider: 'comfyui', binding_version: 'v1', workflow_hash: 'synthetic-workflow', binding_hash: 'synthetic-binding', config: { strength: 0.6 } }
const replacement: ModuleCapabilitiesDTO = { module_id: 'replacement', module_version: 'v2', provider: 'comfyui', binding_version: 'v2', title: 'Replacement', description: '', uses_seed: true, input_kind: 'text', input_required: false, input_role: '', output_kind: 'original', parent_policy: 'none', output_cardinality: 1, registered: true, available: true, unavailable_reason: null, is_generative: true, is_default: true, allowed_job_kinds: ['generate'] }

beforeEach(() => { setModuleCatalog([]); resetWorkbench() })
describe('历史工作台执行身份', () => {
  it.each(['text', 'image'] as const)('目录已加载时保留 %s 历史身份及图片角色', (mode) => {
    setModuleCatalog([{ ...replacement, input_required: mode === 'image', input_slots: mode === 'image' ? [{ role: 'reference', required: true, max_count: 1 }] : [] }])
    const snapshot = { ...emptyWorkbenchSnapshot(), generation_mode: mode, workflow_modules: [pinned], input_images: mode === 'image' ? [{ role: 'source' as const, image_id: 'synthetic-image' }] : [] }
    hydrateWorkbench(snapshot)
    expect(snapshotFromState().workflow_modules).toEqual([pinned])
    expect(getWorkbenchState().inputImages).toEqual(snapshot.input_images)
  })
  it('异步目录到达不替换历史身份，显式选新模块才迁移', () => {
    hydrateWorkbench({ ...emptyWorkbenchSnapshot(), workflow_modules: [pinned] })
    setModuleCatalog([replacement])
    expect(snapshotFromState().workflow_modules).toEqual([pinned])
    setPrimaryModule('replacement')
    expect(snapshotFromState().workflow_modules).toEqual([{ module_id: 'replacement', config: {} }])
  })
  it('新建草稿仍采用服务端默认模块', () => {
    setModuleCatalog([replacement])
    hydrateWorkbench(emptyWorkbenchSnapshot())
    expect(getWorkbenchState().workflowModules[0].module_id).toBe('replacement')
  })
})
