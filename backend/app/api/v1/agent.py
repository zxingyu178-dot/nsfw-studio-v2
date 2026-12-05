"""Agent / AI 提交端点（Phase 0.34）：给豆包/本地 Agent 的安全提交入口。

安全模型：
- 默认**关闭**：只有配置了 token（`configs/config.local.yaml` 的 `agent.token`
  或环境变量 `NSFW_STUDIO_AGENT_TOKEN`）才启用；
- 必须 `Authorization: Bearer <token>`；token 只存在本机私有配置，不写日志；
- 每分钟限速（默认 30 次，`agent.rate_limit_per_min` / `NSFW_STUDIO_AGENT_RATE_LIMIT`）；
- 8000 仍固定 loopback（`app.host=127.0.0.1`），不对外暴露；远程 AI 请通过安全隧道 + token，
  绝不允许直接 0.0.0.0 暴露；
- 复用 JobService 的完整校验/幂等（client_request_id），不做第二条执行链。

普通 UI 继续使用 `/api/v1/jobs`；本端点只提供 AI 友好的简化契约。
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import threading
import time
import uuid
from collections import deque

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from app.api.deps import get_session
from app.api.v1.jobs import check_disk_space
from app.core.config import ENV_AGENT_RATE_LIMIT, ENV_AGENT_TOKEN, Settings
from app.core.errors import (
    ForbiddenError,
    NotFoundError,
    TooManyRequestsError,
    UnauthorizedError,
    UnprocessableError,
)
from app.engine.base import EngineBindingRef
from app.engine.release import ensure_modules_released
from app.models import Job, Prompt, PromptVersion
from app.models.job import JOB_STATUSES
from app.schemas.agent import AGENT_DEFAULT_NEGATIVE_PROMPT, AgentJobRequest
from app.schemas.job import JobResponse, job_response
from app.schemas.workbench import WorkbenchSnapshotModel
from app.services import agent_service, job_service, prompt_service
from app.services.lora_validation_service import validate_task_loras
from app.services.model_registry_service import ModelRegistryService
from app.services.prompt_composer import compose_structured
from app.services.runtime_preflight_service import run_preflight

router = APIRouter(tags=["agent"])

_RATE_BUCKETS: dict[str, deque[float]] = {}
_RATE_LOCK = threading.Lock()
_RATE_WINDOW_SECONDS = 60.0
_DEFAULT_RATE_LIMIT = 30
_AGENT_PROMPT_PREVIEW_LIMIT = 120


def _agent_preview(raw: str | None) -> str | None:
    """提示词发现用的只读预览：压平空白并截断；空内容返回 None。"""
    text = " ".join((raw or "").split())
    if not text:
        return None
    if len(text) <= _AGENT_PROMPT_PREVIEW_LIMIT:
        return text
    return text[:_AGENT_PROMPT_PREVIEW_LIMIT].rstrip() + "…"


def _agent_version_positive_preview(version: PromptVersion) -> str | None:
    """与提交时同口径：结构化版本先合成正向文本，再生成预览。"""
    if version.mode == "structured":
        try:
            structured = json.loads(version.structured_json or "{}")
        except (TypeError, ValueError):
            structured = {}
        return _agent_preview(compose_structured(structured if isinstance(structured, dict) else {}))
    return _agent_preview(version.positive_prompt)


def _agent_version_payload(
    version: PromptVersion, *, current_version_id: str | None,
) -> dict:
    return {
        "prompt_version_id": version.id,
        "version_no": version.version_no,
        "mode": version.mode,
        "is_current": version.id == current_version_id,
        "positive_preview": _agent_version_positive_preview(version),
        "created_at": version.created_at,
    }


def _agent_config(request: Request) -> tuple[str, int]:
    """读取 token 与限速（环境变量 > config.local `agent` 段 > 默认）。"""
    settings = request.app.state.settings
    cfg = getattr(settings, "agent", {}) or {}
    token = (os.environ.get(ENV_AGENT_TOKEN) or cfg.get("token") or "").strip()
    raw_limit = os.environ.get(ENV_AGENT_RATE_LIMIT) or cfg.get("rate_limit_per_min") or _DEFAULT_RATE_LIMIT
    try:
        limit = int(raw_limit)
    except (TypeError, ValueError):
        limit = _DEFAULT_RATE_LIMIT
    return token, max(0, limit)


def _require_token(request: Request) -> str:
    token, limit = _agent_config(request)
    if not token:
        raise ForbiddenError(
            "Agent 提交未启用：请在 configs/config.local.yaml 配置 agent.token（或设置环境变量 "
            "NSFW_STUDIO_AGENT_TOKEN）后重启 Studio。",
            code="AGENT_API_DISABLED",
        )
    scheme, _, provided = request.headers.get("Authorization", "").partition(" ")
    provided = provided.strip()
    if scheme.lower() != "bearer" or not provided:
        raise UnauthorizedError("缺少 Bearer token（Authorization: Bearer <token>）", code="AGENT_TOKEN_MISSING")
    if not secrets.compare_digest(provided, token):
        raise UnauthorizedError("Agent token 无效", code="AGENT_TOKEN_INVALID")

    # 按 token 摘要限速，内存中不保存 token 明文。
    if limit > 0:
        key = hashlib.sha256(provided.encode("utf-8")).hexdigest()
        now = time.monotonic()
        with _RATE_LOCK:
            bucket = _RATE_BUCKETS.setdefault(key, deque())
            while bucket and now - bucket[0] >= _RATE_WINDOW_SECONDS:
                bucket.popleft()
            if len(bucket) >= limit:
                raise TooManyRequestsError(
                    f"Agent 提交过于频繁（上限 {limit} 次/分钟），请稍后再试",
                    code="AGENT_RATE_LIMITED",
                )
            bucket.append(now)
    return provided


def _resolve_default_checkpoint(settings: Settings, primary: dict) -> str | None:
    """读取当前 binding 的默认底模（统一实现见 agent_service.resolve_default_checkpoint）。"""
    return agent_service.resolve_default_checkpoint(settings, primary)


def _resolve_prompt_reference(
    session: Session, prompt_id: str, version_id: str | None,
) -> tuple[Prompt, PromptVersion, str]:
    """AI 按引用提交：返回 (prompt, version, 合成后的正向文本)。

    引用模式由服务端读取版本内容，保证图片溯源与提示词库完全一致；不按文本匹配。
    """
    prompt = session.get(Prompt, prompt_id)
    if prompt is None:
        raise UnprocessableError("提示词不存在", code="AGENT_PROMPT_NOT_FOUND")
    if prompt.archived:
        raise UnprocessableError("提示词已归档，不能用于新任务", code="AGENT_PROMPT_ARCHIVED")
    if version_id:
        version = session.get(PromptVersion, version_id)
        if version is None or version.prompt_id != prompt.id:
            raise UnprocessableError(
                "提示词版本不存在或不属于该提示词",
                code="AGENT_PROMPT_VERSION_NOT_FOUND",
            )
    else:
        version = (
            session.get(PromptVersion, prompt.current_version_id)
            if prompt.current_version_id else None
        )
        if version is None:
            raise UnprocessableError("提示词没有可用版本", code="AGENT_PROMPT_VERSION_MISSING")
    if version.mode == "structured":
        try:
            structured = json.loads(version.structured_json or "{}")
        except (TypeError, ValueError):
            structured = {}
        positive = compose_structured(structured if isinstance(structured, dict) else {})
    else:
        positive = version.positive_prompt or ""
    if not positive.strip():
        raise UnprocessableError("提示词版本内容为空", code="AGENT_PROMPT_EMPTY")
    return prompt, version, positive


@router.get(
    "/agent/openapi.json",
    summary="Agent 专用 OpenAPI 子集（Bearer，仅 /api/v1/agent/*）",
)
def agent_openapi(request: Request) -> dict:
    """只暴露 Agent 端点，避免 AI 读取包含内部管理接口的全量 OpenAPI。"""
    _require_token(request)
    schema = request.app.openapi()
    paths = {
        path: operation
        for path, operation in (schema.get("paths") or {}).items()
        if path.startswith("/api/v1/agent")
    }
    for path_item in paths.values():
        if not isinstance(path_item, dict):
            continue
        for operation in path_item.values():
            if isinstance(operation, dict):
                operation["security"] = [{"bearerAuth": []}]
    components = dict(schema.get("components") or {})
    components["securitySchemes"] = {
        "bearerAuth": {"type": "http", "scheme": "bearer"},
    }
    return {
        "openapi": schema.get("openapi"),
        "info": {
            "title": "NSFW Studio Agent API",
            "version": getattr(request.app, "version", "1.0.0"),
            "description": (
                "仅包含 /api/v1/agent/* 只读与提交端点；Bearer token 由 agent.token 配置，"
                "Studio 默认只监听 127.0.0.1。"
            ),
        },
        "paths": paths,
        "components": components,
    }


@router.get(
    "/agent/capabilities",
    summary="Agent/AI 能力发现：模块、底模、LoRA 与参数边界",
)
def agent_capabilities(request: Request) -> dict:
    _require_token(request)
    from app.api.v1.modules import list_modules

    settings = request.app.state.settings
    modules = list_modules(request)
    adapter = request.app.state.adapter
    models = []
    loras = []
    available_models = getattr(adapter, "available_checkpoint_names", None)
    if callable(available_models):
        models = sorted(available_models() or [])
    available_loras = getattr(adapter, "available_lora_names", None)
    if callable(available_loras):
        loras = sorted(available_loras() or [])
    engine_cfg = (settings.workflow.raw or {}).get("engine") or {}
    registry = ModelRegistryService(settings)
    catalog = registry.checkpoint_catalog()
    installed_catalog = {name: catalog[name] for name in models if name in catalog}
    lora_catalog = registry.lora_catalog()
    installed_lora_catalog = {name: lora_catalog[name] for name in loras if name in lora_catalog}
    default_module = next((item for item in modules if item.get("is_default") is True), None)
    default_model = _resolve_default_checkpoint(settings, default_module or {})
    default_profile = (
        installed_catalog.get(default_model, {}).get("recommended_sampling")
        if default_model else None
    )
    # 面向 AI 的扁平工作流投影：只保留选择所需的身份、可用/放行与可配置参数，
    # 避免 AI 解析 UI 专用的 modules 全量能力字段。
    workflows = [
        {
            "module_id": module.get("module_id"),
            "module_version": module.get("module_version"),
            "provider": module.get("provider"),
            "binding_version": module.get("binding_version"),
            "title": module.get("title"),
            "is_default": bool(module.get("is_default")),
            "available": bool(module.get("available")),
            "ready_to_run": bool((module.get("release_status") or {}).get("ready_to_run")),
            # 与提交校验同一口径：文生图 + 不需要输入图片 + 允许 generate。
            "agent_submittable": (
                module.get("is_generative") is True
                and module.get("input_required") is not True
                and "generate" in (module.get("allowed_job_kinds") or [])
            ),
            "configurable_parameters": [
                item.get("name")
                for item in (module.get("parameters") or [])
                if item.get("configurable")
            ],
        }
        for module in modules
    ]
    return {
        "default_module_id": engine_cfg.get("module_id"),
        "default_model": default_model,
        "default_sampling_profile": default_profile,
        "default_negative_prompt": AGENT_DEFAULT_NEGATIVE_PROMPT,
        # AI 选择工作流的扁平清单：available / ready_to_run / agent_submittable 一目了然。
        "workflows": workflows,
        # AI 可按提示词库版本直接提交，避免文本漂移与重复建库。
        "prompt_reference": {
            "supported": True,
            "fields": ["prompt_id", "prompt_version_id"],
            "mode": "prompt 与 prompt_id 二选一；引用时服务端读取版本正向/负向内容",
            # 只读发现端点：AI 不必把提示词 ID 硬编码在提示词里。
            "discovery": {
                "list": "/api/v1/agent/prompts",
                "versions": "/api/v1/agent/prompts/{prompt_id}/versions",
                "list_default_limit": 20,
                "list_max_limit": 50,
            },
        },
        "modules": modules,
        "models": models,
        "model_catalog": installed_catalog,
        "sampling_profiles": {
            name: meta["recommended_sampling"]
            for name, meta in installed_catalog.items()
            if meta.get("recommended_sampling")
        },
        "loras": loras,
        "lora_catalog": installed_lora_catalog,
        # AI 发现只读查询端点，避免把路径硬编码在提示词里。
        "job_queries": {
            "status": "/api/v1/agent/jobs/{job_id}",
            "list": "/api/v1/agent/jobs",
            "list_default_limit": 20,
            "list_max_limit": 50,
            # 列表可按提示词 / 版本对账；版本必须与 prompt_id 一起使用。
            "filters": ["status", "prompt_id", "prompt_version_id"],
        },
        # 机器可读规范：只含 Agent 端点，带 Bearer 安全方案，供客户端生成/校验。
        "openapi": {
            "path": "/api/v1/agent/openapi.json",
            "format": "OpenAPI 3",
            "auth": "Bearer",
            "scope": "/api/v1/agent/*",
        },
        "limits": {
            "width": {"min": 64, "max": 4096},
            "height": {"min": 64, "max": 4096},
            "count": {"min": 1, "max": 64},
            "loras": {"max": 2, "strength_min": -2.0, "strength_max": 2.0},
            "steps": {"min": 1, "max": 100},
            "cfg": {"min": 1.0, "max": 20.0},
            "denoise": {"min": 0.0, "max": 1.0},
        },
    }


@router.get(
    "/agent/prompts",
    summary="Agent 提示词发现：搜索提示词并返回当前版本（Bearer token；只读）",
)
def list_agent_prompts(
    request: Request,
    search: str | None = Query(default=None, max_length=200, description="按名称或正向内容模糊搜索"),
    include_archived: bool = Query(default=False, description="true=同时包含已归档提示词"),
    limit: int = Query(default=20, ge=1, le=50),
    offset: int = Query(default=0, ge=0),
    session: Session = Depends(get_session),
) -> dict:
    """供 AI 在按引用提交前发现 `prompt_id` / `prompt_version_id`。

    只返回展示所需字段与正向预览，不暴露文件路径 / 负向全文；
    已归档提示词默认隐藏，但仍可通过 `include_archived=true` 查看历史。
    """
    _require_token(request)
    prompts, total = prompt_service.list_prompts(
        session, search=search, archived=None if include_archived else False,
        limit=limit, offset=offset,
    )
    version_ids = [p.current_version_id for p in prompts if p.current_version_id]
    versions = {
        version.id: version
        for version in session.scalars(
            select(PromptVersion).where(PromptVersion.id.in_(version_ids))
        )
    } if version_ids else {}
    items = []
    for prompt in prompts:
        current = versions.get(prompt.current_version_id or "")
        items.append({
            "prompt_id": prompt.id,
            "name": prompt.name,
            "archived": bool(prompt.archived),
            "status": prompt.status,
            "updated_at": prompt.updated_at,
            "current_version": (
                _agent_version_payload(current, current_version_id=current.id)
                if current is not None else None
            ),
        })
    return {
        "items": items, "count": len(items), "total": int(total),
        "limit": limit, "offset": offset,
        "has_more": offset + len(items) < int(total),
    }


@router.get(
    "/agent/prompts/{prompt_id}/versions",
    summary="Agent 提示词版本发现：按最新在前返回版本与预览（Bearer token；只读）",
)
def list_agent_prompt_versions(
    request: Request,
    prompt_id: str,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    session: Session = Depends(get_session),
) -> dict:
    """版本按 `version_no` 倒序；`is_current` 标记当前版本，供 AI 决定省略版本还是锁定历史版本。"""
    _require_token(request)
    prompt = prompt_service.get_prompt(session, prompt_id)
    versions = prompt_service.list_versions(session, prompt_id)
    page = versions[offset:offset + limit]
    return {
        "prompt_id": prompt.id,
        "name": prompt.name,
        "archived": bool(prompt.archived),
        "current_version_id": prompt.current_version_id,
        "items": [
            _agent_version_payload(version, current_version_id=prompt.current_version_id)
            for version in page
        ],
        "count": len(page), "total": len(versions),
        "limit": limit, "offset": offset,
        "has_more": offset + len(page) < len(versions),
    }


@router.post(
    "/agent/jobs",
    response_model=JobResponse,
    status_code=201,
    summary="Agent/AI 提交生成任务（Bearer token；默认关闭）",
)
def submit_agent_job(
    request: Request,
    body: AgentJobRequest,
    session: Session = Depends(get_session),
) -> JobResponse:
    _require_token(request)
    extra = body.model_extra or {}
    if "upscale" in extra:
        raise UnprocessableError(
            "upscale 参数已下线：产品不再提供 4x 高清放大；请移除该字段后重试",
            code="AGENT_UPSCALE_REMOVED",
        )
    disk = check_disk_space(request)
    settings = request.app.state.settings

    # W1.2-B/C：先解析实际工作流（不传 module_id = 服务器默认）→ 正式放行 → 能力校验。
    # 任一检查失败都在 Prompt 关联（commit=False）与 Job 创建之前返回，不产生副作用。
    workflow_modules = agent_service.resolve_agent_workflow_modules(
        settings,
        body.module_id,
        module_version=body.module_version,
        binding_version=body.binding_version,
    )
    config: dict = {}
    if body.use_recommended_sampling:
        # 未显式传 model 时按当前 binding 的默认底模取推荐值，AI 可只给 prompt。
        profile_model = body.model or _resolve_default_checkpoint(settings, workflow_modules[0])
        if not profile_model:
            raise UnprocessableError(
                "use_recommended_sampling=true 但当前 binding 未声明默认底模；请显式指定 model",
                code="RECOMMENDED_SAMPLING_MODEL_REQUIRED",
            )
        profile = ModelRegistryService(settings).checkpoint_sampling_profiles().get(profile_model)
        if not profile:
            raise UnprocessableError(
                f"底模未登记推荐采样参数: {profile_model}",
                code="RECOMMENDED_SAMPLING_NOT_FOUND",
                details={"model": profile_model},
            )
        # 推荐值作为基线，下方显式 params 覆盖，模型/LoRA 原样保留。
        config.update({
            key: profile[key]
            for key in ("steps", "cfg", "sampler_name", "scheduler", "denoise")
            if key in profile
        })
    if body.model:
        config["model"] = body.model
    if body.loras:
        # 未显式给强度时套用注册中心 recommended_strength；无登记回退 0.8。
        # 与桌面 LoRA 选择器默认强度一致，避免 AI 直提与 UI 生成出现两套默认。
        lora_recommended = ModelRegistryService(settings).lora_catalog()
        resolved_loras = []
        for item in body.loras:
            resolved = item.model_dump()
            recommended = (lora_recommended.get(item.name) or {}).get("recommended_strength")
            fallback = float(recommended) if isinstance(recommended, (int, float)) else 0.8
            if resolved["strength_model"] is None:
                resolved["strength_model"] = fallback
            if resolved["strength_clip"] is None:
                resolved["strength_clip"] = fallback
            resolved_loras.append(resolved)
        config["loras"] = resolved_loras
    if body.params:
        config.update(body.params.model_dump(exclude_none=True))
    if config:
        workflow_modules[0]["config"] = config

    # 未显式选底模时记录 binding 默认底模（与 /jobs 同一规则，见 agent_service）。
    agent_service.fill_default_checkpoint(settings, request.app.state.adapter, workflow_modules)
    config = workflow_modules[0].get("config") or {}

    # 任务级参数必须由所选 binding 声明为可注入，否则在创建 Job 前拒绝。
    primary = workflow_modules[0]
    adapter = request.app.state.adapter
    load_binding = getattr(adapter, "load_binding", None)
    if config and callable(load_binding):
        _workflow, binding, _workflow_hash, _binding_hash = load_binding(
            EngineBindingRef(
                module_id=str(primary.get("module_id")),
                module_version=str(primary.get("module_version")),
                provider=str(primary.get("provider")),
                binding_version=str(primary.get("binding_version")),
            )
        )
        inputs = binding.get("inputs") or {}
        for key in ("model", "steps", "cfg", "sampler_name", "scheduler", "denoise", "loras"):
            if key in config and key not in inputs:
                raise UnprocessableError(
                    f"当前 binding {primary.get('binding_version')} 不支持任务级参数 {key}",
                    code="BINDING_PARAM_UNSUPPORTED",
                    details={"binding_version": primary.get("binding_version"), "parameter": key},
                )
        # loras 是列表参数：按 binding 声明的 max_items 在创建 Job 前拒绝超量提交。
        lora_input = inputs.get("loras")
        if "loras" in config and isinstance(lora_input, dict):
            max_items = lora_input.get("max_items")
            if isinstance(max_items, int) and len(config["loras"]) > max_items:
                raise UnprocessableError(
                    f"当前 binding {primary.get('binding_version')} 最多支持 {max_items} 条 LoRA",
                    code="BINDING_PARAM_UNSUPPORTED",
                    details={
                        "binding_version": primary.get("binding_version"),
                        "parameter": "loras", "max_items": max_items,
                    },
                )
        # face_detailer 由 adapter 按节点类型应用（v15 binding Hash 保持冻结），
        # 这里只校验目标工作流确实包含 FaceDetailer。
        if "face_detailer" in config:
            has_face_detailer = any(
                isinstance(node, dict) and node.get("class_type") == "FaceDetailer"
                for node in (_workflow or {}).values()
            )
            if not has_face_detailer:
                raise UnprocessableError(
                    f"当前 binding {primary.get('binding_version')} 不支持任务级参数 face_detailer",
                    code="BINDING_PARAM_UNSUPPORTED",
                    details={
                        "binding_version": primary.get("binding_version"),
                        "parameter": "face_detailer",
                    },
                )
    if config and body.model:
        available_models = getattr(adapter, "available_checkpoint_names", None)
        if callable(available_models):
            names = available_models()
            if names is not None and body.model not in names:
                raise UnprocessableError(
                    f"底模不存在: {body.model}",
                    code="MODEL_NOT_FOUND",
                    details={"model": body.model},
                )

    # 引用模式先解析：无效 Prompt / 版本在环境预检前失败，避免无谓的引擎探测。
    prompt_text = body.prompt or ""
    prompt_ref: tuple[str, str] | None = None
    if body.prompt_id is not None:
        prompt, version, prompt_text = _resolve_prompt_reference(
            session, body.prompt_id, body.prompt_version_id,
        )
        prompt_ref = (prompt.id, version.id)
        negative_prompt = version.negative_prompt or ""
    else:
        negative_prompt = (
            body.negative_prompt
            if body.negative_prompt is not None
            else AGENT_DEFAULT_NEGATIVE_PROMPT
        )

    ensure_modules_released(workflow_modules)
    validate_task_loras(request.app.state.adapter, workflow_modules)
    agent_service.validate_agent_primary(settings, workflow_modules)
    # W2.0：运行环境前置检测（在 Prompt 关联与 Job 创建之前）
    preflight = run_preflight(settings, request.app.state.adapter, workflow_modules)

    # 快照必须记录最终实际使用的模块身份（不能记录空的默认选择）。
    snapshot_modules = [
        {
            "module_id": module.get("module_id"),
            "module_version": module.get("module_version"),
            "provider": module.get("provider"),
            "binding_version": module.get("binding_version"),
            "workflow_hash": module.get("workflow_hash"),
            "binding_hash": module.get("binding_hash"),
            "config": module.get("config") or {},
        }
        for module in workflow_modules
    ]
    snapshot_model = WorkbenchSnapshotModel(
        prompt_mode="full",
        full_prompt=prompt_text,
        negative_prompt=negative_prompt,
        generation_mode="text",
        width=body.width,
        height=body.height,
        count=body.count,
        seed_mode="fixed" if body.seed is not None else "random",
        seed=body.seed,
        workflow_modules=snapshot_modules,
    )
    snapshot = snapshot_model.model_dump()
    if prompt_ref is not None:
        # 引用模式：显式来源跳过 attach_ai_prompt 的自动建库，保证不产生重复 Prompt。
        snapshot["source_prompt_id"], snapshot["source_prompt_version_id"] = prompt_ref
    # W1.2.1：Prompt 与 Job 同一事务；此处只 flush（commit=False），
    # 由 JobService 创建成功后统一提交；任何失败由下方 rollback。
    prompt_service.attach_ai_prompt(session, snapshot, commit=False)

    try:
        job, created = job_service.create_job(
            session,
            source="agent",
            client_request_id=body.client_request_id or f"agent_{uuid.uuid4().hex[:16]}",
            snapshot=snapshot,
            queue_mode=body.queue_mode,
            workflow_modules=workflow_modules,
            job_kind="generate",
            engine_version=str((preflight.get("engine") or {}).get("version") or "") or None,
        )
    except Exception:
        session.rollback()
        raise
    response = job_response(job)
    response.idempotent_replay = not created
    response.disk_space = disk
    return response


@router.get(
    "/agent/jobs",
    summary="Agent 查询最近任务列表（Bearer token；只读）",
)
def list_agent_jobs(
    request: Request,
    status: str | None = Query(default=None),
    prompt_id: str | None = Query(default=None, min_length=1, max_length=64),
    prompt_version_id: str | None = Query(default=None, min_length=1, max_length=64),
    limit: int = Query(default=20, ge=1, le=50),
    session: Session = Depends(get_session),
) -> dict:
    """只列 `source=agent` 的最近任务，按创建时间倒序；用于 AI 重启后对账 / 找回任务号。

    支持按 Job 快照的提示词归属过滤（prompt_id 必填；prompt_version_id 需与 prompt_id
    一起使用），AI 可精确取回某个提示词版本的全部提交。返回项与
    `GET /agent/jobs/{job_id}` 完全同构；`has_more` 表示还有更早的任务。
    """
    _require_token(request)
    if status is not None and status not in JOB_STATUSES:
        raise UnprocessableError(
            f"无效任务状态: {status}",
            code="AGENT_JOB_STATUS_INVALID",
            details={"status": status, "allowed": list(JOB_STATUSES)},
        )
    if prompt_version_id is not None and prompt_id is None:
        raise UnprocessableError(
            "prompt_version_id 必须与 prompt_id 一起使用",
            code="AGENT_PROMPT_VERSION_REQUIRES_ID",
        )
    statement = select(Job).where(Job.source == "agent").options(selectinload(Job.items))
    if status is not None:
        statement = statement.where(Job.status == status)
    if prompt_id is not None:
        statement = statement.where(
            func.json_extract(Job.workbench_snapshot_json, "$.source_prompt_id") == prompt_id
        )
    if prompt_version_id is not None:
        statement = statement.where(
            func.json_extract(Job.workbench_snapshot_json, "$.source_prompt_version_id")
            == prompt_version_id
        )
    jobs = list(session.scalars(
        statement.order_by(Job.created_at.desc(), Job.id.desc()).limit(limit + 1)
    ))
    has_more = len(jobs) > limit
    jobs = jobs[:limit]
    return {
        "items": [agent_service.job_status_payload(job) for job in jobs],
        "count": len(jobs),
        "limit": limit,
        "status": status,
        "prompt_id": prompt_id,
        "prompt_version_id": prompt_version_id,
        "has_more": has_more,
    }


@router.get(
    "/agent/jobs/{job_id}",
    summary="Agent 查询任务进度（Bearer token；轻量只读）",
)
def get_agent_job(
    request: Request,
    job_id: str,
    session: Session = Depends(get_session),
) -> dict:
    """AI 轮询专用：比 GET /jobs/{id} 更小、字段稳定，含底模 / 当前张进度 / 已完成图片 ID。"""
    _require_token(request)
    job = session.get(Job, job_id)
    if job is None:
        raise NotFoundError(f"任务不存在: {job_id}", code="JOB_NOT_FOUND")
    return agent_service.job_status_payload(job)
