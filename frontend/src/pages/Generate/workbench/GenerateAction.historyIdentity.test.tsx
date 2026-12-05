import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { SplitGenerateAction } from './SplitGenerateAction'
import { GenerateAction } from '../components/GenerateAction'
import { emptyWorkbenchSnapshot, hydrateWorkbench, resetWorkbench, setModuleCatalog, setPrimaryModule } from '../../../stores/workbenchStore'
import type { ModuleCapabilitiesDTO } from '../../../types/workbench'
vi.mock('../../../stores/jobStore', () => ({ useJobStore: () => ({ submitting: false, engineLoaded: false, engine: null, lastError: null }), submitGeneration: vi.fn(async () => null) }))
import { submitGeneration } from '../../../stores/jobStore'
const module: ModuleCapabilitiesDTO = { module_id: 'current', module_version: 'v2', provider: 'comfyui', binding_version: 'v2', title: 'Current', description: '', uses_seed: true, input_kind: 'text', input_required: false, input_role: '', output_kind: 'original', parent_policy: 'none', output_cardinality: 1, registered: true, available: true, unavailable_reason: null, is_generative: true, is_default: true, allowed_job_kinds: ['generate'] }
beforeEach(() => { vi.clearAllMocks(); setModuleCatalog([]); resetWorkbench() })
describe.each([['split', SplitGenerateAction], ['legacy', GenerateAction]] as const)('%s 历史提交门禁', (_, Component) => {
  it.each(['removed', 'version', 'binding', 'provider', 'release', 'unreleased', 'mode', 'secondary'] as const)('%s 不可用时按钮和快捷键不提交，显式迁移可提交', (reason) => {
    setModuleCatalog([{ ...module, available: reason !== 'release', is_generative: reason !== 'mode', ...(reason === 'unreleased' ? { release_status: { registered: true, binding_valid: true, dependencies_ready: true, real_gate_passed: false, hardware_status: 'unverified', default_profile_verified: false, ready_to_run: false } } : {}) }])
    const ref = { module_id: reason === 'removed' ? 'retired' : 'current', module_version: reason === 'version' ? 'v1' : 'v2', provider: reason === 'provider' ? 'other' : 'comfyui', binding_version: reason === 'binding' ? 'v1' : 'v2', workflow_hash: 'synthetic', binding_hash: 'synthetic' }
    hydrateWorkbench({ ...emptyWorkbenchSnapshot(), prompt_mode: 'full', full_prompt: 'synthetic test', workflow_modules: reason === 'secondary' ? [{ module_id: 'current' }, { ...ref, module_id: 'retired' }] : [ref] })
    render(<Component imageGenAvailable={true} />)
    for (const button of screen.getAllByRole('button')) { expect(button).toBeDisabled(); fireEvent.click(button) }
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })
    expect(submitGeneration).not.toHaveBeenCalled()
    if (reason === 'secondary') return
    act(() => { setModuleCatalog([module]); setPrimaryModule('current') })
    const button = screen.getAllByRole('button')[0]
    expect(button).not.toBeDisabled()
    fireEvent.click(button)
    expect(submitGeneration).toHaveBeenCalledTimes(1)
  })
})
