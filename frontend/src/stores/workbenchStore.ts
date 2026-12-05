// 生成工作台统一状态（Phase 1 规范 §五十一、§五十二）。
// Prompt / Asset / Recipe（未来 Image / Agent）→ 生成工作台 都通过 WorkbenchSnapshot
// 注入本仓库，禁止把工作台状态散落在各组件。
import { useSyncExternalStore } from 'react'
import {
  emptyStructured,
  type AssetType,
  type InputImageRef,
  type ModuleCapabilitiesDTO,
  type PromptMode,
  type SelectedAssetRef,
  type StructuredPrompt,
  type WorkbenchSnapshot,
  type WorkflowModuleRef,
} from '../types/workbench'
import { loadWorkbenchParams, saveWorkbenchParams } from './workbenchPrefs'

/** 生成模式（Phase 5 §二十）：文生图 / 图片生成（图片生成需要输入图片 + 可用 Module） */
export type WorkbenchMode = 'text' | 'image'

export interface WorkbenchState {
  promptMode: PromptMode
  structured: StructuredPrompt
  fullPrompt: string
  negativePrompt: string
  selectedAssets: Partial<Record<AssetType, SelectedAssetRef>>
  /** 生成模式：text=文生图；image=图片生成（输入图片 + Prompt → 处理型 Module） */
  mode: WorkbenchMode
  /** 输入图片（§八：max=1，role=source；missing=true 表示配方恢复后图片已丢失） */
  inputImages: InputImageRef[]
  width: number
  height: number
  count: number
  seedMode: 'random' | 'fixed'
  seed: number | null
  /**
   * 工作流模块列表（Phase 4 Task8）：真实状态是模块列表。
   * Phase 5.1 Task6：Primary Module 与生成模式必须一致——
   * 文生图 = basic_generate；图片生成 = 可用的图片条件模块（如 img2img）；
   * 普通新建：只携带 module_id；历史恢复（Task9）：携带完整执行身份。
   */
  workflowModules: WorkflowModuleRef[]
  /** /modules 能力目录（Phase 5.1 Task7）：Gate 判定唯一依据（available=true） */
  moduleCatalog: ModuleCapabilitiesDTO[]
  sourcePromptId: string | null
  sourcePromptVersionId: string | null
  sourceRecipeId: string | null
}

function initialState(): WorkbenchState {
  // 记住上次使用的尺寸/数量/Seed 模式（参数偏好，不含 Prompt 内容）。
  const params = loadWorkbenchParams()
  return {
    promptMode: 'structured',
    structured: emptyStructured(),
    fullPrompt: '',
    negativePrompt: '',
    selectedAssets: {},
    mode: 'text',
    inputImages: [],
    width: params.width,
    height: params.height,
    count: params.count,
    seedMode: params.seedMode,
    seed: params.seed,
    workflowModules: [],
    moduleCatalog: [],
    sourcePromptId: null,
    sourcePromptVersionId: null,
    sourceRecipeId: null,
  }
}

/** 把当前参数写入偏好（仅用户显式改参数时调用；hydrate 不写回）。 */
function persistParams(): void {
  saveWorkbenchParams({
    width: state.width,
    height: state.height,
    count: state.count,
    seedMode: state.seedMode,
    seed: state.seed,
  })
}

let state: WorkbenchState = initialState()
const listeners = new Set<() => void>()

function setState(patch: Partial<WorkbenchState>): void {
  state = { ...state, ...patch }
  listeners.forEach((listener) => listener())
}

export function subscribeWorkbench(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getWorkbenchState(): WorkbenchState {
  return state
}

export function useWorkbench(): WorkbenchState {
  return useSyncExternalStore(subscribeWorkbench, getWorkbenchState)
}

/**
 * 计划 §21：图片条件 Primary Module 的能力判断（不再用 output_kind==='processed' 猜）。
 *
 * 一个模块能否作为“以已有图片为起点”的图片生成（process）Primary：
 * - available === true（registered ≠ available）；
 * - input_required === true（必须消费输入）；
 * - 且具备图片起点能力：can_start_from_image===true，或声明了
 *   source / reference / face_reference 角色的输入 slot；
 * - 且允许 process：无 allowed_job_kinds 约束，或其包含 'process'。
 */
export function isReleaseReady(m: ModuleCapabilitiesDTO): boolean {
  // 旧后端没有 release_status 时保持兼容：回落到 available；
  // 新后端一律以 ready_to_run 为准，未登记的 binding fail-closed。
  return m.release_status ? m.release_status.ready_to_run === true : m.available === true
}

/** 已放行但需要提示的性能/验证状态（不用于隐藏模块）。 */
export function releaseStatusNotice(m: ModuleCapabilitiesDTO): string | null {
  const release = m.release_status
  if (!release || release.ready_to_run !== true) return null
  const notices: string[] = []
  if (release.hardware_status === 'slow') notices.push('当前硬件定位：较慢，适合低频使用')
  if (release.hardware_status === 'experimental') notices.push('实验性工作流')
  if (!release.default_profile_verified) notices.push('当前默认配置尚未通过 G4 性能验收')
  return notices.length > 0 ? notices.join('；') : null
}

/** 模块是否允许指定 Job 类型（未声明视为不限制，兼容旧后端）。 */
function allowsJobKind(m: ModuleCapabilitiesDTO, kind: 'generate' | 'process'): boolean {
  const allowed = m.allowed_job_kinds
  if (!Array.isArray(allowed) || allowed.length === 0) return true
  return allowed.includes(kind)
}

/** W1.2：文生图候选（无输入图 + 生成型 + 允许 generate）。 */
export function textPrimaryCandidates(catalog: ModuleCapabilitiesDTO[]): ModuleCapabilitiesDTO[] {
  return catalog.filter(
    (m) =>
      m.available === true &&
      m.input_required !== true &&
      m.is_generative === true &&
      isReleaseReady(m) &&
      allowsJobKind(m, 'generate'),
  )
}

/** W1.2：图片生成候选（声明图片输入槽 + 生成型 + 允许 generate）。
 *  process 模块由 isImageStartModule 单独表达，不能混入生成候选。 */
export function imagePrimaryCandidates(catalog: ModuleCapabilitiesDTO[]): ModuleCapabilitiesDTO[] {
  return catalog.filter(
    (m) =>
      m.available === true &&
      m.is_generative === true &&
      isReleaseReady(m) &&
      declaresImageInput(m) &&
      allowsJobKind(m, 'generate'),
  )
}

/** W1.2.1：服务端明确标记的默认工作流（唯一默认来源，缺失 = 不可猜测）。 */
export function declaredDefaultModule(catalog: ModuleCapabilitiesDTO[]): ModuleCapabilitiesDTO | null {
  return catalog.find((m) => m.is_default === true) ?? null
}

/** W1.2：默认工作流必须是“已放行的文生图候选”；否则返回 null（fail-closed）。 */
export function defaultTextModuleId(catalog: ModuleCapabilitiesDTO[]): string | null {
  const declared = declaredDefaultModule(catalog)
  if (!declared) return null
  const ready = textPrimaryCandidates(catalog).some((m) => m.module_id === declared.module_id)
  return ready ? declared.module_id : null
}

/** W1.2.1：默认工作流不可用时给 UI 的明确提示（目录未加载时不提示）。 */
export function defaultWorkflowNotice(catalog: ModuleCapabilitiesDTO[]): string | null {
  if (catalog.length === 0) return null
  const declared = declaredDefaultModule(catalog)
  if (!declared) return '服务端未标记默认工作流，请手动选择'
  const ready = textPrimaryCandidates(catalog).some((m) => m.module_id === declared.module_id)
  if (ready) return null
  return `默认工作流 ${declared.title || declared.module_id} 当前不可用（未放行或不可加载），请手动选择其他工作流`
}

export function isImageStartModule(m: ModuleCapabilitiesDTO): boolean {
  if (m.available !== true || m.input_required !== true || !isReleaseReady(m)) return false
  const hasImageSlot = (m.input_slots ?? []).some(
    (slot) => slot.role === 'source' || slot.role === 'reference' || slot.role === 'face_reference',
  )
  if (m.can_start_from_image !== true && !hasImageSlot) return false
  const allowed = m.allowed_job_kinds
  if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes('process')) return false
  return true
}

/**
 * Phase 0.12 任务 11：模块是否声明了需要一张图片作为输入
 * （source / reference / face_reference）。与 allowed_job_kinds 无关——
 * reference_generate 允许 generate（含 reference 输入），同样是合法的图片生成 Primary。
 */
export function declaresImageInput(m: ModuleCapabilitiesDTO): boolean {
  return (m.input_slots ?? []).some(
    (slot) => slot.role === 'source' || slot.role === 'reference' || slot.role === 'face_reference',
  )
}

export interface RequiredInputSlot {
  role: 'source' | 'reference' | 'face_reference'
  required: boolean
  max_count: number
  description?: string
}

/**
 * Phase 0.12 任务 11：从模块 input_slots 读取 Primary Module 要求的输入图片角色。
 * - img2img → source；reference_generate → reference；未来人脸参考 → face_reference；
 * - 文生图（basic_generate，无 input_slots）→ null（不需要输入图）。
 * 左栏输入标题 / setInputImage / 切模块重映射全部以此为唯一依据，
 * 不再把 role 硬编码为 source。
 */
export function requiredInputSlot(
  capabilities: ModuleCapabilitiesDTO | null | undefined,
): RequiredInputSlot | null {
  if (!capabilities) return null
  const slot = (capabilities.input_slots ?? []).find(
    (candidate) =>
      candidate.role === 'source' || candidate.role === 'reference' || candidate.role === 'face_reference',
  )
  if (!slot) return null
  return {
    role: slot.role as RequiredInputSlot['role'],
    required: slot.required,
    max_count: slot.max_count,
    description: slot.description,
  }
}

/** 角色 → 左栏输入标题文案（源图 / 参考图 / 人脸参考图）。 */
export function inputRoleLabel(role: 'source' | 'reference' | 'face_reference'): string {
  if (role === 'reference') return '参考图'
  if (role === 'face_reference') return '人脸参考图'
  return '输入图片（源图）'
}

/** Task7/§21：可用的图片条件 Primary（能力判断）。
 *  W1.2：图片生成只接受 is_generative 且允许 generate 的图片输入模块；
 *  process 模块不再混入生成候选。 */
export function availableImageModuleIds(catalog: ModuleCapabilitiesDTO[]): string[] {
  return imagePrimaryCandidates(catalog).map((module) => module.module_id)
}

/** Task6：primary module 是否消费输入图（图片生成模式提交前置条件） */
export function isImageCapablePrimary(state: WorkbenchState): boolean {
  const primary = state.workflowModules[0]?.module_id
  return primary !== undefined && availableImageModuleIds(state.moduleCatalog).includes(primary)
}

/** 历史执行身份不得通过默认选择自动迁移。裸 module_id 仍按新建草稿处理。 */
function hasExecutionIdentity(module: WorkflowModuleRef): boolean {
  return Boolean(module.module_version || module.provider || module.binding_version || module.workflow_hash || module.binding_hash)
}

/** 目录只能验证公开身份；双 hash 仍交由后端创建期校验，不在前端猜测。 */
export function restoredWorkflowBlockReason(state: WorkbenchState): string | undefined {
  const refs = state.workflowModules
  if (!refs.some(hasExecutionIdentity)) return undefined
  for (const [index, ref] of refs.entries()) {
    const candidate = state.moduleCatalog.find((module) =>
      module.module_id === ref.module_id &&
      (!ref.module_version || module.module_version === ref.module_version) &&
      (!ref.provider || module.provider === ref.provider) &&
      (!ref.binding_version || module.binding_version === ref.binding_version),
    )
    const primaryCandidates = state.mode === 'image'
      ? imagePrimaryCandidates(state.moduleCatalog)
      : textPrimaryCandidates(state.moduleCatalog)
    if (!candidate || !candidate.available || !isReleaseReady(candidate) ||
        !allowsJobKind(candidate, 'generate') || (index === 0 && !primaryCandidates.includes(candidate))) {
      return '历史工作流当前不可用，已保留原配置；请选择可用工作流或重置工作台'
    }
  }
  return undefined
}

/**
 * Task6/Task2：按模式保证 Primary Module 一致性（禁止自相矛盾状态）。
 *
 * - 历史完整/部分执行身份始终保留，不可用时由提交 Gate 阻止；
 * - 新建文生图：primary 必须是**当前可用**的文生图候选（默认值来自服务端 is_default，
 *   UI 不硬编码 basic_generate）；换模块时丢弃旧身份；
 * - 无执行身份的图片草稿：primary 自动校正为可用图片生成候选；
 * - 非 Primary 模块（历史 Recipe / Image 恢复的后处理链）**保持原有顺序与完整身份**：
 *   禁止重建裸模块引用，从 History / Recipe / Image 恢复出的
 *   module_version / provider / binding_version / 双 hash / config 必须原样保留；
 * - 切换模式不影响输入图片（回到图片模式不丢选择）。
 */
function normalizeModules(
  modules: WorkflowModuleRef[],
  mode: WorkbenchMode,
  catalog: ModuleCapabilitiesDTO[],
): WorkflowModuleRef[] {
  const [primary = null, ...rest] = modules
  const imageModules = availableImageModuleIds(catalog)
  const textModules = textPrimaryCandidates(catalog)
  let nextPrimary: WorkflowModuleRef | null
  if (primary && hasExecutionIdentity(primary)) {
    nextPrimary = primary // 历史身份仅在用户显式选择新模块时迁移
  } else if (mode === 'text') {
    const primaryUsable = primary && textModules.some((m) => m.module_id === primary.module_id)
    if (primaryUsable) {
      nextPrimary = primary // 用户已选择/恢复出的文生图身份原样保留
    } else if (catalog.length === 0) {
      // 目录尚未加载：无法判断默认，保留现状（不猜测、不清空）
      nextPrimary = primary
    } else {
      const fallback = defaultTextModuleId(catalog)
      // W1.2.1：默认不可用时不得自动选择 candidates[0]，保持未选定（服务端会拒绝默认提交）
      nextPrimary = fallback ? { module_id: fallback } : null
    }
  } else if (primary && imageModules.includes(primary.module_id)) {
    nextPrimary = primary // 完整身份（含双指纹）在模块可用时原样保留
  } else if (imageModules.length > 0) {
    nextPrimary = { module_id: imageModules[0] }
  } else {
    // 目录尚未加载或没有可用图片模块：保留现状（由 Gate 阻止提交，绝不静默降级）
    nextPrimary = primary
  }
  const normalized = nextPrimary ? [nextPrimary, ...rest] : rest
  return normalized.map((module) => ({
    ...module,
    config: { ...(module.config ?? {}) },
  }))
}

/**
 * W1.2.1：自动归一化改变 Primary Module 时，按新模块 input_slots 调整输入图 role。
 * - 保留原 image_id，不静默删除图片；
 * - Primary 未变化 / 新模块不消费输入图 → 原样返回（完整图片数据保留）。
 */
function remapInputRolesForAutoPrimary(
  inputImages: InputImageRef[],
  previousPrimaryId: string | undefined,
  nextModules: WorkflowModuleRef[],
  catalog: ModuleCapabilitiesDTO[],
): InputImageRef[] {
  const nextId = nextModules[0]?.module_id
  if (!inputImages.length || !nextId) return inputImages
  if (previousPrimaryId && previousPrimaryId === nextId) return inputImages
  const slot = requiredInputSlot(catalog.find((module) => module.module_id === nextId))
  if (!slot) return inputImages
  return inputImages.map((image) => ({ ...image, role: slot.role }))
}

/** 当前状态 → 统一快照（保存 Prompt / 保存配方 / 提交 Job 时使用；模块身份与 config 原样保留，Task9/Task3/Task7） */
export function snapshotFromState(): WorkbenchSnapshot {
  return {
    prompt_mode: state.promptMode,
    structured_prompt: { ...state.structured },
    full_prompt: state.promptMode === 'full' ? state.fullPrompt : '',
    negative_prompt: state.negativePrompt,
    selected_assets: { ...state.selectedAssets },
    // Task7：生成模式显式进入快照（不靠 input_images 反推；Reference 等未来模式不会丢）
    generation_mode: state.mode,
    // §八/§十：输入图片只在"图片生成"模式下进入快照（文生图语义不携带输入图）
    input_images:
      state.mode === 'image'
        ? state.inputImages.map(({ role, image_id }) => ({ role, image_id }))
        : [],
    width: state.width,
    height: state.height,
    count: state.count,
    seed_mode: state.seedMode,
    seed: state.seedMode === 'fixed' ? state.seed : null,
    workflow_modules: state.workflowModules.map((module) => ({
      ...module,
      config: { ...(module.config ?? {}) },
    })),
    source_prompt_id: state.sourcePromptId,
    source_prompt_version_id: state.sourcePromptVersionId,
  }
}

/** 整体注入快照（Prompt / Recipe / Image / History → 工作台，100% 恢复，含模块身份 §十六/Task9/Task7） */
export function hydrateWorkbench(snapshot: WorkbenchSnapshot, sourceRecipeId: string | null = null): void {
  const modules = (snapshot.workflow_modules ?? []) as WorkflowModuleRef[]
  const inputImages = (snapshot.input_images ?? []).map((ref) => ({ ...ref }))
  // Task7：显式 generation_mode 优先；旧快照（无该字段）才按输入图推断（向后兼容）
  const mode: WorkbenchMode =
    snapshot.generation_mode ?? (inputImages.length > 0 ? 'image' : 'text')
  const normalized = normalizeModules(modules, mode, state.moduleCatalog)
  // W1.2.1：恢复时若自动归一化切换了 Primary，图片 role 跟随新模块（保留 image_id）
  const remappedImages = remapInputRolesForAutoPrimary(
    inputImages, modules[0]?.module_id, normalized, state.moduleCatalog,
  )
  setState({
    promptMode: snapshot.prompt_mode,
    structured: { ...emptyStructured(), ...snapshot.structured_prompt },
    fullPrompt: snapshot.full_prompt,
    negativePrompt: snapshot.negative_prompt,
    selectedAssets: { ...snapshot.selected_assets },
    // 带输入图恢复（配方 / 图库"用作输入图片"）→ 自动进入图片生成模式
    mode,
    inputImages: remappedImages,
    width: snapshot.width,
    height: snapshot.height,
    count: snapshot.count,
    // Seed 默认 random；仅"使用此图 Seed"等显式固定时才恢复固定值（规范 §四十七）
    seedMode: typeof snapshot.seed === 'number' ? 'fixed' : 'random',
    seed: typeof snapshot.seed === 'number' ? snapshot.seed : null,
    workflowModules: normalized,
    sourcePromptId: snapshot.source_prompt_id ?? null,
    sourcePromptVersionId: snapshot.source_prompt_version_id ?? null,
    sourceRecipeId,
  })
}

/** 清空工作台（新建） */
export function resetWorkbench(): void {
  state = { ...initialState(), moduleCatalog: state.moduleCatalog }
  listeners.forEach((listener) => listener())
}

/** 空工作台快照（Phase 5.1：外部导入图 → 图生图，Prompt 为空的第一版语义） */
export function emptyWorkbenchSnapshot(): WorkbenchSnapshot {
  const initial = initialState()
  return {
    prompt_mode: initial.promptMode,
    structured_prompt: { ...initial.structured },
    full_prompt: '',
    negative_prompt: '',
    selected_assets: {},
    // Task7：空工作台 = 文生图（显式模式；"用作输入图 / 图生图"入口会显式覆盖为 image）
    generation_mode: 'text',
    input_images: [],
    width: initial.width,
    height: initial.height,
    count: initial.count,
    seed_mode: initial.seedMode,
    seed: null,
    // 由 hydrate → normalize 按图片生成模式校正为可用图片模块（Task6）；
    // 文生图空快照不硬编码默认模块，提交后由服务端按配置解析。
    workflow_modules: [],
    source_prompt_id: null,
    source_prompt_version_id: null,
  }
}

// ===== 细粒度操作 =====
export function setPromptMode(mode: PromptMode): void {
  setState({ promptMode: mode })
}

export function setStructuredField(field: keyof StructuredPrompt, value: string): void {
  setState({ structured: { ...state.structured, [field]: value } })
}

export function setFullPrompt(value: string): void {
  setState({ fullPrompt: value })
}

export function setNegativePrompt(value: string): void {
  setState({ negativePrompt: value })
}

export function setSize(width: number, height: number): void {
  setState({ width, height })
  persistParams()
}

export function setCount(count: number): void {
  // §0.4：固定 Seed 仅用于单张精确复现；用户把数量改成 >1 → 自动切回随机 Seed
  if (count > 1 && state.seedMode === 'fixed') {
    setState({ count, seedMode: 'random', seed: null })
    persistParams()
    return
  }
  setState({ count })
  persistParams()
}

/** 固定 Seed（"使用此图 Seed"）或恢复随机（seed = null） */
export function setSeed(seed: number | null): void {
  // §0.4：固定 Seed 自动收敛为单张（count = 1）
  if (seed !== null) {
    setState({ seedMode: 'fixed', seed, count: 1 })
    persistParams()
    return
  }
  setState({ seedMode: 'random', seed: null })
  persistParams()
}

/** 生成模式切换（§二十 + Phase 5.1 Task6）：Primary Module 同步切换，禁止模式与模块自相矛盾 */
export function setWorkbenchMode(mode: WorkbenchMode): void {
  const normalized = normalizeModules(state.workflowModules, mode, state.moduleCatalog)
  setState({
    mode,
    workflowModules: normalized,
    // W1.2.1：自动切换 Primary 时图片 role 跟随新模块（保留 image_id）
    inputImages: remapInputRolesForAutoPrimary(
      state.inputImages, state.workflowModules[0]?.module_id, normalized, state.moduleCatalog,
    ),
  })
}

/**
 * 提示词库一键填入时记录来源（Provenance）：提交的 Job 会带 source_prompt_id/version_id，
 * 图库/提示词页即可回溯"这张图来自哪条提示词"。不改变 Prompt 文本本身。
 */
export function setSourcePrompt(promptId: string | null, versionId: string | null = null): void {
  setState({ sourcePromptId: promptId, sourcePromptVersionId: versionId })
}

/** /modules 能力目录注入（Task7：Gate 判定唯一依据 available=true；同时校正 Primary Module） */
export function setModuleCatalog(catalog: ModuleCapabilitiesDTO[]): void {
  const normalized = normalizeModules(state.workflowModules, state.mode, catalog)
  setState({
    moduleCatalog: catalog,
    // Task6：目录到达后重新校正（历史矛盾数据 → 可用图片模块）
    workflowModules: normalized,
    // W1.2.1：异步目录到达导致 Primary 自动切换时，输入图 role 跟随新模块（图片不丢）
    inputImages: remapInputRolesForAutoPrimary(
      state.inputImages, state.workflowModules[0]?.module_id, normalized, catalog,
    ),
  })
}

/** 设置 Primary Module 的 config（Task3：模块参数唯一入口，如 img2img 的 denoise）。
 * 值为 undefined 表示移除该键（例如把底模恢复为“绑定默认”），避免把空串发给后端。 */
export function setPrimaryModuleConfig(patch: Record<string, unknown>): void {
  const [primary, ...rest] = state.workflowModules
  if (!primary) return
  const config = { ...(primary.config ?? {}), ...patch }
  for (const key of Object.keys(patch)) {
    if (patch[key] === undefined) delete config[key]
  }
  setState({
    workflowModules: [{ ...primary, config }, ...rest],
  })
}

/**
 * 切换 Primary Module（Phase 6 Task8：轻量选择器）：
 * 新选择为裸 {module_id}（身份由后端按当前默认版本解析）；
 * 非 Primary 模块（历史后处理链等）保持原顺序与完整身份。
 *
 * Phase 0.12 任务 11：切换时按新模块 input_slots 重映射已有输入图的 role——
 * 单张输入图自动 source ↔ reference 迁移，不静默丢图；
 * 若新模块不再接受输入图（required=null），保留图片不删除（由左栏标题明确提示）。
 */
export function setPrimaryModule(moduleId: string): void {
  const [, ...rest] = state.workflowModules
  const nextModule = state.moduleCatalog.find((module) => module.module_id === moduleId)
  const required = requiredInputSlot(nextModule)
  let inputImages = state.inputImages
  if (required && inputImages.length > 0) {
    inputImages = [{ ...inputImages[0], role: required.role }]
  }
  setState({
    workflowModules: [{ module_id: moduleId }, ...rest].map((module) => ({ ...module })),
    inputImages,
  })
}

/** 设置输入图片（§七：max=1，选择新图即替换；来源必须是 Gallery image_id）。
 *  Phase 0.12 任务 11：role 不再硬编码 source——先按 image 模式归一化 Primary Module，
 *  再按该 Primary 的 input_slots 读取 role（img2img=source / reference_generate=reference）。 */
export function setInputImage(imageId: string): void {
  // 切到图片生成 → Primary Module 同步为可用图片模块（Task6）
  const modules = normalizeModules(state.workflowModules, 'image', state.moduleCatalog)
  const resolvedPrimary = modules[0]?.module_id
  const resolvedCap = state.moduleCatalog.find((module) => module.module_id === resolvedPrimary)
  const role = requiredInputSlot(resolvedCap)?.role ?? 'source'
  setState({
    inputImages: [{ role, image_id: imageId }],
    mode: 'image',
    workflowModules: modules,
  })
}

/** 移除输入图片 */
export function clearInputImage(): void {
  setState({ inputImages: [] })
}

/**
 * 选择素材到 slot（规范 §四十五、§四十六）：
 * 素材 Prompt 填入对应结构化字段（在前），用户之后可手工追加；同时记录素材版本引用，
 * 保存配方时固化为快照。编辑该字段不会回写素材（原 AssetVersion 不受影响）。
 */
export function applyAssetToSlot(slot: AssetType, promptText: string, ref: SelectedAssetRef): void {
  setState({
    structured: { ...state.structured, [slot]: promptText },
    selectedAssets: { ...state.selectedAssets, [slot]: ref },
  })
}

export function clearAssetFromSlot(slot: AssetType): void {
  const selected = { ...state.selectedAssets }
  delete selected[slot]
  setState({ selectedAssets: selected })
}
