// 前后端共享契约类型（与 backend/app/schemas 双侧镜像，字段名不得另起）
export type PromptMode = 'structured' | 'full'
export type AssetType = 'face' | 'clothing' | 'pose' | 'scene'
/** Phase 6 Task7：生成模式（文生图 / 图片生成）——显式字段，禁止靠 input_images 反推 */
export type GenerationMode = 'text' | 'image'

/** 结构化 Prompt 八部分（顺序永久固定，规范 §八） */
export interface StructuredPrompt {
  style: string
  face: string
  clothing: string
  pose: string
  scene: string
  composition: string
  lighting: string
  extra: string
}

export const STRUCTURED_FIELDS: { key: keyof StructuredPrompt; label: string }[] = [
  { key: 'style', label: '风格' },
  { key: 'face', label: '人脸' },
  { key: 'clothing', label: '服饰' },
  { key: 'pose', label: '动作' },
  { key: 'scene', label: '场景' },
  { key: 'composition', label: '镜头/构图' },
  { key: 'lighting', label: '光线' },
  { key: 'extra', label: '额外描述' },
]

export const ASSET_TYPES: { key: AssetType; label: string }[] = [
  { key: 'face', label: '人脸' },
  { key: 'clothing', label: '服饰' },
  { key: 'pose', label: '动作' },
  { key: 'scene', label: '场景' },
]

export const ASSET_TYPE_LABEL: Record<AssetType, string> = {
  face: '人脸',
  clothing: '服饰',
  pose: '动作',
  scene: '场景',
}

export function emptyStructured(): StructuredPrompt {
  return { style: '', face: '', clothing: '', pose: '', scene: '', composition: '', lighting: '', extra: '' }
}

// ===== DTO（与后端响应模型镜像） =====
export interface PromptVersionDTO {
  id: string
  prompt_id: string
  version_no: number
  mode: PromptMode
  positive_prompt: string
  negative_prompt: string
  structured: StructuredPrompt
  created_at: string
}

export interface PromptDTO {
  id: string
  name: string
  favorite: boolean
  archived: boolean
  preview_image_id: string | null
  created_at: string
  updated_at: string
  current_version: PromptVersionDTO | null
  /** Phase 0.17.2：include_images=true 时返回的「该提示词生成过的图」最近 N 张。 */
  images?: PromptImageDTO[]
  /** 该提示词生成过的图片总数（不受 images_limit 限制）。 */
  images_total?: number
  /** Phase 0.17.3：人工评分与手动淘汰状态。 */
  status?: PromptStatus
  status_reason?: string
  /** include_evaluation=true 时的最近一次评分。 */
  latest_evaluation?: PromptEvaluationDTO | null
}

/** Phase 0.17.3：提示词状态（手动设置，低分不自动淘汰）。 */
export type PromptStatus = 'keep' | 'candidate' | 'eliminated'

export type PromptSort = 'updated_desc' | 'score_desc' | 'score_asc'

export interface PromptListParams {
  search?: string
  favorite?: boolean | null
  archived?: boolean | null
  limit?: number
  offset?: number
  /** Phase 0.17.2：附带每条提示词最近生成的图（默认 false，保持旧响应体积不变）。 */
  include_images?: boolean
  /** 每条提示词最多返回几张图（1–10，默认 3）。 */
  images_limit?: number
  /** Phase 0.17.3：附带每条提示词最近一次评分。 */
  include_evaluation?: boolean
  sort?: PromptSort
  status?: PromptStatus
  scored?: boolean
  /** 最新一次评分的综合最低分（1–5）。 */
  min_score?: number
  /** 按最新一次评分的指定维度筛选（需同时给 min_dimension_score）。 */
  dimension?: PromptEvaluationDimension
  min_dimension_score?: number
}

/** Phase 0.17.3：7 个评分维度（与后端白名单一致）。 */
export type PromptEvaluationDimension =
  | 'subject'
  | 'clothing'
  | 'scene'
  | 'composition'
  | 'lighting'
  | 'style'
  | 'quality'

export const PROMPT_EVALUATION_DIMENSIONS: Array<{ key: PromptEvaluationDimension; label: string }> = [
  { key: 'subject', label: '人物' },
  { key: 'clothing', label: '服饰' },
  { key: 'scene', label: '场景' },
  { key: 'composition', label: '构图' },
  { key: 'lighting', label: '光影' },
  { key: 'style', label: '风格' },
  { key: 'quality', label: '画质' },
]

export const PROMPT_STATUS_LABEL: Record<PromptStatus, string> = {
  keep: '保留',
  candidate: '候选',
  eliminated: '已淘汰',
}

export interface PromptEvaluationDTO {
  id: string
  prompt_id: string
  prompt_version_id: string | null
  overall_score: number
  dimension_scores: Partial<Record<PromptEvaluationDimension, number>>
  source: string
  notes: string
  created_at: string
}

/** Phase 0.17.2：提示词 → 生成图聚合项的图片摘要（后端 PromptImageResponse）。 */
export interface PromptImageDTO {
  id: string
  job_id: string | null
  job_status: string
  module_id: string | null
  width: number
  height: number
  created_at: string
  thumbnail_url: string
  preview_url: string
}

export interface AssetVersionDTO {
  id: string
  asset_id: string
  version_no: number
  prompt_text: string
  notes: string
  preview_path: string | null
  reference_images: string[]
  tags: string[]
  created_at: string
}

export interface AssetDTO {
  id: string
  type: AssetType
  name: string
  favorite: boolean
  archived: boolean
  source_image_id: string | null
  created_at: string
  updated_at: string
  current_version: AssetVersionDTO | null
}

export interface SelectedAssetRef {
  asset_id: string
  asset_version_id: string
  name: string
}

export interface GenerationSettingsDTO {
  model_ref: string | null
  width: number
  height: number
  seed_mode: string
  /** Phase 6 Task7：Recipe / Job 往返携带生成模式（旧数据无该字段 → null，前端按输入图推断） */
  generation_mode?: GenerationMode | null
  params: Record<string, unknown>
}

export interface WorkflowSnapshotDTO {
  modules: WorkflowModuleRef[]
}

export interface RecipeAssetSnapshotDTO {
  id: string
  slot: AssetType
  asset_id: string
  asset_version_id: string
  asset_name: string
  prompt: string
  preview_path: string | null
}

export interface RecipeVersionDTO {
  id: string
  recipe_id: string
  version_no: number
  prompt_mode: PromptMode
  positive_prompt_snapshot: string
  negative_prompt_snapshot: string
  structured_prompt: StructuredPrompt
  source_prompt_id: string | null
  source_prompt_version_id: string | null
  generation_settings: GenerationSettingsDTO
  workflow_snapshot: WorkflowSnapshotDTO
  /** Phase 5 §九：输入图快照（含 missing 丢失标记） */
  input_images: RecipeInputImageDTO[]
  default_count: number
  created_at: string
  asset_snapshots: RecipeAssetSnapshotDTO[]
}

export interface RecipeDTO {
  id: string
  name: string
  favorite: boolean
  archived: boolean
  created_at: string
  updated_at: string
  current_version: RecipeVersionDTO | null
}

/** 工作流模块执行身份（Phase 4 Task8/9；Phase 5.1 Task1 正式类型化）。
 *
 * - 普通新建工作台只携带 module_id（+ 可选 config），提交时由后端解析当前默认版本；
 * - 从历史 Job / Image / 配方恢复时携带**完整身份**（含双指纹），提交时固定原版本精确重现；
 * - config：模块参数唯一入口（如 img2img 的 denoise），经 Recipe → Job → JobStage.config_json 单链。
 */
export interface WorkflowModuleRef {
  module_id: string
  module_version?: string
  provider?: string
  binding_version?: string
  workflow_hash?: string | null
  binding_hash?: string | null
  config?: Record<string, unknown>
}

/** 工作台输入图片（Phase 5 §八：统一 image_id；Phase 7 Task5：通用 Slot 契约）。
 *
 * 角色由后端模块在 ModuleCapabilities.input_slots 中声明（source / reference / face_reference），
 * 数量/必填性由 PipelineValidator 在 Job 创建期校验；当前 UI 只提交 source。
 * missing 仅用于"配方恢复后图片已丢失"的显式标记（不进入提交体，后端模型忽略未知字段）。
 */
export type InputImageRole = 'source' | 'reference' | 'face_reference'

export interface InputImageRef {
  role: InputImageRole
  image_id: string
  missing?: boolean
}

/** 统一工作台快照（规范 §五十二）：Prompt / Asset / Recipe（未来 Image / Agent）共用 */
export interface WorkbenchSnapshot {
  prompt_mode: PromptMode
  structured_prompt: StructuredPrompt
  full_prompt: string
  negative_prompt: string
  selected_assets: Partial<Record<AssetType, SelectedAssetRef>>
  width: number
  height: number
  count: number
  seed_mode: string
  seed?: number | null
  workflow_modules: WorkflowModuleRef[]
  input_images?: InputImageRef[]
  /**
   * Phase 6 Task7：生成模式显式保存与恢复。
   * 向后兼容：null / undefined = 旧快照，按 input_images / Primary Module 推断。
   */
  generation_mode?: GenerationMode | null
  source_prompt_id?: string | null
  source_prompt_version_id?: string | null
}

/** RecipeVersion 输入图快照（Phase 5 §九：image_id + file hash + role；缺失必须显式提示） */
export interface RecipeInputImageDTO {
  role: string
  image_id: string
  sha256: string | null
  missing: boolean
}

/** 模块参数元数据（Phase 6 Task8：前端按此渲染控件，禁止按 module_id 手写） */
export interface ModuleParameterDTO {
  name: string
  type: 'string' | 'int' | 'float' | 'bool' | 'enum' | string
  required: boolean
  default: unknown
  /** 用户可读标题（中文 UI 标签；空则回落 name） */
  title?: string
  min?: number | null
  max?: number | null
  step?: number | null
  enum_values?: string[]
  /** 只有 configurable=true 的参数才写入 WorkflowModuleRef.config（前端渲染入口） */
  configurable?: boolean
  description?: string
}

/** WorkflowModule 能力声明 + 真实可用性（Phase 5 §十四/§二十；Phase 5.1 Task7；Phase 6 Task8/9）。
 *
 * Gate 判定唯一依据 = ``available``（registered ≠ available：
 * 未配置 provider binding 的模块 registered=true 但 available=false）。
 */
export interface ModuleCapabilitiesDTO {
  module_id: string
  module_version: string
  title: string
  description: string
  uses_seed: boolean
  input_kind: string
  input_required: boolean
  input_role: string
  output_kind: string
  parent_policy: string
  output_cardinality: number
  /** Phase 6 Task9：explicit=工作台显式宽高；input=跟随输入图（UI 不显示假宽高） */
  size_mode?: 'explicit' | 'input' | string
  /** Phase 7 Task2：允许的 Job 类型（generate / process），能力驱动 */
  allowed_job_kinds?: string[]
  /** Phase 7 Task2：能否作为"以已有图片为起点"的 Pipeline 首模块 */
  can_start_from_image?: boolean
  /** Phase 7 Task8：本模块产出是否构成"生成上下文"（Image → Workbench 恢复锚点） */
  is_generative?: boolean
  /** Phase 7 Task5：模块声明的输入 Slot（前端据此提示需要选择哪些角色的图片） */
  input_slots?: { role: string; required: boolean; max_count: number; description?: string }[]
  /** Phase 6 Task8：参数元数据（configurable=true 的按 type 渲染控件） */
  parameters?: ModuleParameterDTO[]
  /** W1.2：服务端当前配置的默认工作流（来自 /modules；UI 不得自行硬编码默认值） */
  is_default?: boolean
  registered: boolean
  available: boolean
  provider: string | null
  binding_version: string | null
  unavailable_reason: string | null
  /** W1-1：按 module_id + binding_version 的正式放行状态；旧后端可能不返回 */
  release_status?: {
    registered: boolean
    binding_valid: boolean
    dependencies_ready: boolean
    real_gate_passed: boolean
    hardware_status: 'normal' | 'slow' | 'experimental' | 'unsupported' | 'unverified' | string
    default_profile_verified: boolean
    ready_to_run: boolean
    notes?: string
  } | null
  /** W4.1 Registry 投影：默认参数（含默认底模文件名）；旧后端可能不返回 */
  registry?: {
    default_parameters?: {
      model?: string
    }
  } | null
}

/** W2.0 Runtime Guard：任务提交前的运行环境检测结果。 */
export type RuntimePreflightStatus = 'READY' | 'BLOCKED' | 'UNKNOWN'

export interface RuntimePreflightDTO {
  status: RuntimePreflightStatus
  engine: { online: boolean; version: string; detail?: string }
  modules: {
    module_id: string
    binding_version: string | null
    workflow_hash: string | null
    binding_hash: string | null
    status: RuntimePreflightStatus
    missing_nodes: string[]
    missing_models: { folder: string; filename: string }[]
    missing_requirements: string[]
    unknown_reasons: string[]
    notes: string[]
    cache_hit: boolean
  }[]
  checked_at: string
  cache_hit: boolean
}

/** 外部图片导入结果（Phase 5 §二十三：成功 / 已存在 / 失败 三类明细） */
export interface ImageImportResponseDTO {
  imported: { filename: string; image: ImageDTO }[]
  duplicates: { filename: string; image_id: string; sha256: string }[]
  failed: { filename: string; error_code: string; message: string }[]
  imported_count: number
  duplicate_count: number
  failed_count: number
}

/** 图片引用保护检查（Phase 5 §十一） */
export interface ImageReferencesDTO {
  image_id: string
  total: number
  active_job_ids: string[]
  references: Record<string, string[]>
}

export interface ListResponse<T> {
  items: T[]
  total: number
  limit: number
  offset: number
}

export interface ResumeInterruptedResult {
  requeued: string[]
  resumed: { parent_job_id: string; child_job_id: string }[]
  skipped: { job_id: string; reason: string }[]
  errors: { job_id: string; message: string }[]
  requeued_count: number
  resumed_count: number
  remaining_images: number
}

/** prompt_text 合成预览（后端权威规则） */
export interface ComposeResult {
  composed_prompt: string
}

export function assetPreviewUrl(assetId: string, version?: number): string {
  return `/api/v1/assets/${assetId}/preview${version ? `?version=${version}` : ''}`
}

export function imageContentUrl(imageId: string): string {
  return `/api/v1/images/${imageId}/content`
}

/** Phase 0.11：图库缩略图（512px WebP，后端按需生成）。Grid 卡片只用缩略图，Lightbox 才载原图。 */
export function imageThumbUrl(imageId: string): string {
  return `/api/v1/images/${imageId}/thumbnail`
}

/** Phase 0.11.1：渐进预览图（长边 1536 WebP，仅下采样）。
 *  ReviewMode / Lightbox 初次打开先载 preview，放大到 100% 才切换 original content。 */
export function imagePreviewUrl(imageId: string): string {
  return `/api/v1/images/${imageId}/preview`
}

// ===== Phase 2：Job / Queue / Image =====
export type JobStatus =
  | 'QUEUED' | 'RUNNING' | 'PAUSED' | 'INTERRUPTED' | 'COMPLETED' | 'FAILED' | 'CANCELLED'
export type ReviewStatus = 'UNREVIEWED' | 'KEPT' | 'REJECTED'

/**
 * Phase 0.11.1 图片审核状态（应用层收敛后的语义）。
 * NEW=待审（默认）；KEEP=普通保留；REJECT=废片（不立即删除，经「清理废片」才真删）；
 * ARCHIVED=长期归档。
 * 注意：FAVORITE 不再是审核状态——收藏是独立的 favorite: boolean，可与任意状态共存。
 * 旧 review_status / favorite 字段保留在 DTO 上，不删。
 */
export type ImageReviewStatus = 'NEW' | 'KEEP' | 'REJECT' | 'ARCHIVED'

/** Phase 0.11 图库排序（GET /api/v1/images?sort=） */
export type ImageSort = 'created_desc' | 'created_asc' | 'favorite' | 'size'

/** Phase 0.11 分页图库响应（替代旧 limit/offset 的平铺 ListResponse） */
export interface ImagePage<T> {
  items: T[]
  total: number
  page: number
  page_size: number
  has_next: boolean
}

/** Phase 0.11.1 废片清理：被引用保护的图片及其原因摘要 */
export interface CleanupProtectedItem {
  image_id: string
  reasons: string[]
}

/** Phase 0.11 废片清理：预览（confirm=false）与执行（confirm=true）两种结果。
 *  预览：candidate=全部 REJECT；deletable=可安全删除；protected=被引用；total_bytes=仅可删项字节。
 *  执行：deleted_count=实际删除数；只有 deleted_count===1（单图）才允许 UI 移除该图。 */
export interface CleanupRejectedResult {
  candidate_count?: number
  deletable_count?: number
  protected_count?: number
  total_bytes?: number
  protected_items?: CleanupProtectedItem[]
  /** v0.37.3：预览返回的可删 id 列表，前端按批删除以展示可视进度 */
  deletable_ids?: string[]
  deleted_count?: number
  deleted_bytes?: number
  failed?: { image_id: string; error?: string; error_code?: string; message?: string }[]
}

/** Phase 0.12 全局图库统计（GET /images/stats；过滤口径与 GET /images 完全一致）。
 *  各状态计数与收藏计数都是命中过滤条件后的**全局**数字（修正"分母=server total、分子=本地已加载"的假全局）。
 *  favorites 是 favorite=true 的独立交叉计数，不并入任一审核状态。 */
export interface ImageStatsResponse {
  total: number
  new: number
  keep: number
  reject: number
  archived: number
  favorites: number
}

/** Phase 0.11.1 按任务聚合的图库分组（GET /images/job-groups 分页项，替代逐 Job summary 的 N+1） */
export interface ImageJobGroupDTO {
  job_id: string
  module_id: string | null
  created_at: string
  total: number
  unreviewed: number
  kept: number
  rejected: number
  favorites: number
  preview_image_ids?: string[]
  /** 0024 系列维度 */
  series?: string | null
  series_ref?: string | null
  /** 任务快照底模文件名（旧任务/异常快照为 null/缺失） */
  model?: string | null
}

/** Phase 0.11.1 缩略图后台回填进度 */
export interface ThumbnailBackfillStatusDTO {
  running: boolean
  done: number
  total: number
  failed: number
  kind: string | null
}

export interface JobItemDTO {
  id: string
  job_id: string
  item_index: number
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'
  seed: number | null
  engine_job_id: string | null
  current_stage: string | null
  progress: number | null
  image_id: string | null
  error_type: string | null
  error_message: string | null
  retry_count: number
  created_at: string
  started_at: string | null
  finished_at: string | null
}

export interface JobStageItemDTO {
  id: string
  job_stage_id: string
  job_item_id: string
  item_index: number
  input_image_id: string | null
  output_image_id: string | null
  /** Phase 4 Task3：本 StageItem 实际使用的 Seed（uses_seed=false 的 Stage 为 null） */
  seed: number | null
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'
  engine_job_id: string | null
  progress: number | null
  error_type: string | null
  error_message: string | null
  retry_count: number
  started_at: string | null
  finished_at: string | null
}

/** Stage（Phase 3 §二十四）：module/status/total/completed/current_item/progress */
export interface JobStageDTO {
  id: string
  stage_index: number
  module_id: string
  module_version: string
  provider: string | null
  binding_version: string | null
  workflow_hash: string | null
  binding_hash: string | null
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'
  total_count: number
  completed_count: number
  current_item: number | null
  progress: number | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  items: JobStageItemDTO[]
}

export interface JobDTO {
  id: string
  source: string
  client_request_id: string | null
  status: JobStatus
  job_kind: 'generate' | 'process'
  prompt_mode: PromptMode
  positive_prompt_snapshot: string
  negative_prompt_snapshot: string
  structured_prompt: StructuredPrompt
  workbench_snapshot: WorkbenchSnapshot
  generation_settings: Record<string, unknown>
  workflow_snapshot: WorkflowSnapshotDTO
  module_id: string | null
  module_version: string | null
  provider: string | null
  binding_version: string | null
  workflow_hash: string | null
  binding_hash: string | null
  requested_count: number
  completed_count: number
  queue_position: number | null
  priority: number
  resume_of_job_id: string | null
  pause_requested: boolean
  cancel_requested: boolean
  error_type: string | null
  error_message: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  updated_at: string
  items: JobItemDTO[]
  stages: JobStageDTO[]
  idempotent_replay?: boolean | null
  disk_space?: string | null
  /** 提示词溯源：仅队列 running 摘要携带（解析规则同 QueueJobSummary）；其余端点缺省。 */
  prompt_name?: string | null
  prompt_version_no?: number | null
  prompt_id?: string | null
  prompt_version_id?: string | null
}

/** 队列条目轻量摘要（后端 QueueJobSummary）：queued/paused 不再返回完整 JobDTO。 */
export interface QueueStageSummaryDTO {
  stage_index: number
  module_id: string
  status: string
  total_count: number
  completed_count: number
}

export interface QueueJobSummaryDTO {
  id: string
  status: JobStatus
  job_kind: 'generate' | 'process'
  source: string
  positive_prompt_snapshot: string
  requested_count: number
  completed_count: number
  queue_position: number | null
  pause_requested: boolean
  cancel_requested: boolean
  error_type: string | null
  error_message: string | null
  module_id: string | null
  /** 底模文件名（来自 Job workflow 快照；旧后端/旧任务缺省）。 */
  model?: string | null
  /** 提示词溯源（来自 Job 快照 source_prompt_id/version_id，经服务端校验；旧后端缺省）。 */
  prompt_name?: string | null
  prompt_version_no?: number | null
  /** 仅在版本确实属于该 Prompt 时同时返回；前端据此跳图库版本筛选。 */
  prompt_id?: string | null
  prompt_version_id?: string | null
  created_at: string
  started_at: string | null
  updated_at: string
  stages: QueueStageSummaryDTO[]
}

export interface QueueDTO {
  worker: { running: boolean; queue_paused?: boolean; queue_paused_reason?: string | null; current_job_id?: string | null; adapter?: string }
  /** running 仍是完整 JobDTO（HUD/进度需要）；queued/paused 为轻量摘要。 */
  running: JobDTO | null
  queued: QueueJobSummaryDTO[]
  paused: QueueJobSummaryDTO[]
}

export interface ImageDTO {
  id: string
  job_id: string | null
  job_item_id: string | null
  parent_image_id: string | null
  kind: string
  file_path: string
  width: number
  height: number
  seed: number | null
  review_status: ReviewStatus
  favorite: boolean
  /** Phase 0.11：新审核状态（旧数据/未回填时可能缺省 → 按 normalizeImageStatus 回退） */
  status?: ImageReviewStatus
  reviewed_at?: string | null
  review_note?: string
  source: string
  metadata: Record<string, unknown>
  created_at: string
  updated_at: string
  /** 0024 系列维度（列表接口按 job 回填；其它接口可能缺省） */
  series?: string | null
  series_ref?: string | null
  /** 列表接口按 job 回填：原任务底模（快照原始文件名）与提交来源（web/resume/agent/doubao） */
  model?: string | null
  job_source?: string | null
}

export interface ImageVersionsDTO {
  image: ImageDTO
  parent: ImageDTO | null
  children: ImageDTO[]
}

export interface EngineStatusDTO {
  online: boolean
  detail: string
  engine_name: string
  engine_version: string
}

/** 生图引擎运行时状态（独立于 Job State；由 /api/v1/engine/runtime 返回） */
export type EngineRuntimeState =
  | 'STOPPED'
  | 'STARTING'
  | 'RUNNING_MANAGED'
  | 'RUNNING_EXTERNAL'
  | 'STOPPING'
  | 'PORT_CONFLICT'
  | 'ERROR'

export interface EngineRuntimeDTO {
  state: EngineRuntimeState
  host: string
  port: number
  owned: boolean
  pid: number | null
  started_at: string | null
  detail: string
  log_location: string | null
  health: {
    online: boolean
    engine_name: string
    engine_version: string
  }
}

/** Phase 0.12 系统状态摘要（GET /api/v1/system/status；Settings 系统维护中心只读数据）。
 *  绝不包含敏感配置内容；engine_runtime 复用现有 EngineRuntimeDTO 快照。 */
export interface SystemStatus {
  app_version: string
  data_root: string
  database_path: string
  /** studio.db 文件字节数 */
  database_size: number
  /** DataRoot 所在磁盘总字节 */
  disk_total: number
  /** DataRoot 所在磁盘可用字节 */
  disk_free: number
  image_count: number
  thumbnail_count: number
  preview_count: number
  latest_migration: string | null
  engine_runtime: EngineRuntimeDTO
}

export interface JobEventDTO {
  type: string
  job_id: string
  item_id?: string | null
  payload?: Record<string, unknown>
  time: string
}

// ===== Phase 4：History（Task5/6） =====

export type HistoryBucket = 'all' | 'active' | 'completed' | 'failed' | 'cancelled'

/** 历史任务族：原任务 + 其续跑任务（两级归组，Task6） */
export interface HistoryEntryDTO {
  root_job_id: string
  root: JobDTO
  resumes: JobDTO[]
}

export interface HistoryResponseDTO {
  items: HistoryEntryDTO[]
  total: number
  limit: number
  offset: number
}

// ===== Phase 4：Image Provenance（Task10） =====

export interface ImageProvenanceDTO {
  image_id: string
  kind: string
  parent_image_id: string | null
  root_image_id: string
  scale: number | null
  job_id: string | null
  job_item_id: string | null
  stage_id: string | null
  stage_index: number | null
  stage_item_id: string | null
  module_id: string | null
  module_version: string | null
  provider: string | null
  binding_version: string | null
  workflow_hash: string | null
  binding_hash: string | null
  seed: number | null
  /** Phase 0.12：工作台最初从哪个 Recipe 打开（轻量 provenance；缺省/null = 非 Recipe 来源） */
  source_recipe_id?: string | null
  source_recipe_version_id?: string | null
}

// ===== Phase 2 展示标签 =====
export const JOB_STATUS_LABEL: Record<JobStatus, string> = {
  QUEUED: '排队中',
  RUNNING: '生成中',
  PAUSED: '已暂停',
  INTERRUPTED: '已中断',
  COMPLETED: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
}

export const JOB_ITEM_STATUS_LABEL: Record<JobItemDTO['status'], string> = {
  QUEUED: '排队中',
  RUNNING: '生成中',
  COMPLETED: '完成',
  FAILED: '失败',
  CANCELLED: '已取消',
  INTERRUPTED: '已中断',
}

export const REVIEW_STATUS_LABEL: Record<ReviewStatus, string> = {
  UNREVIEWED: '未审核',
  KEPT: '保留',
  REJECTED: '淘汰',
}

/** Phase 0.11 新审核状态中文标签（收藏不在此列：favorite 是独立 ★ 标记） */
export const IMAGE_STATUS_LABEL: Record<ImageReviewStatus, string> = {
  NEW: '待审核',
  KEEP: '保留',
  REJECT: '淘汰',
  ARCHIVED: '归档',
}

/**
 * Phase 0.11.1：归一化图片展示审核状态。
 * 只依据审核状态字段：优先新 status；缺失时由旧 review_status 回推
 * （KEPT→KEEP、REJECTED→REJECT、UNREVIEWED→NEW）。
 * 收藏（favorite）是独立 boolean，绝不再据此返回 FAVORITE 状态。
 * 兼容历史脏数据：运行时若仍读到 status='FAVORITE'（迁移 0017 前），按 KEEP 展示。
 */
export function normalizeImageStatus(image: ImageDTO): ImageReviewStatus {
  const raw = image.status as string | undefined
  if (raw === 'FAVORITE') return 'KEEP'
  if (raw) return raw as ImageReviewStatus
  if (image.review_status === 'KEPT') return 'KEEP'
  if (image.review_status === 'REJECTED') return 'REJECT'
  return 'NEW'
}

export const IMAGE_SOURCE_LABEL: Record<string, string> = {
  comfyui: '本机 ComfyUI',
  mock: '测试引擎',
  import: '导入',
}

export const MODULE_LABEL: Record<string, string> = {
  basic_generate: '基础生成',
  anime_generate: '动漫生成',
  img2img: '图生图',
}

export const JOB_SOURCE_LABEL: Record<string, string> = {
  web: 'Web',
  resume: '续跑',
  agent: 'Agent',
  doubao: 'Doubao',
}

/** 任务提交来源的中文说明：图库详情/灯箱与手机端“提交来源”同口径。 */
export function jobSourceDisplayLabel(source?: string | null): string | null {
  const value = (source ?? '').trim()
  if (!value) return null
  if (value === 'web') return '网页提交'
  if (value === 'resume') return '续跑'
  if (value === 'agent' || value === 'doubao') return 'AI 提交'
  return value
}

/** Job.source → 图库提交来源筛选值（agent/doubao 归一为 ai）；未知来源返回 null。 */
export type JobSourceFilterValue = 'ai' | 'web' | 'resume'

export function jobSourceFilterValue(source?: string | null): JobSourceFilterValue | null {
  const value = (source ?? '').trim().toLowerCase()
  if (value === 'agent' || value === 'doubao') return 'ai'
  if (value === 'web') return 'web'
  if (value === 'resume') return 'resume'
  return null
}

export const HISTORY_BUCKET_LABEL: Record<HistoryBucket, string> = {
  all: '全部',
  active: '进行中',
  completed: '完成',
  failed: '失败',
  cancelled: '取消',
}

export const IMAGE_KIND_LABEL: Record<string, string> = {
  original: '原图',
  upscaled: '高清',
  processed: '处理图',
}

export const STAGE_LABEL: Record<string, string> = {
  submit: '提交',
  queued: '排队',
  execution: '执行',
  sampling: '采样',
  save_image: '保存',
  done: '完成',
  error: '错误',
}

/** job_<uuid> → JOB-<短 ID>（规范 §四十九） */
export function shortJobId(id: string): string {
  return `JOB-${id.replace(/^job_/, '').slice(0, 8)}`
}

/** 底模文件名 → 短显示名（去掉权重扩展名）；空值返回 null，UI 不渲染占位。 */
export function modelLabel(model?: string | null): string | null {
  const name = (model ?? '').trim()
  if (!name) return null
  return name.replace(/\.(safetensors|ckpt|pt|pth)$/i, '')
}

/** 从任务快照取底模原值（文件名，供筛选/接口使用）；空值返回 null。 */
export function snapshotModelValue(job: Pick<JobDTO, 'workflow_snapshot'>): string | null {
  const value = job.workflow_snapshot?.modules?.[0]?.config?.model
  const name = typeof value === 'string' ? value.trim() : ''
  return name || null
}

/** 从任务快照取底模短名：与 AI 直提 / 页面提交共用的 config.model 同源。 */
export function snapshotModelName(job: Pick<JobDTO, 'workflow_snapshot'>): string | null {
  return modelLabel(snapshotModelValue(job))
}
