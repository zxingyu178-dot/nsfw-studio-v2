"""Jobs / Queue / SSE / Engine 状态 API（Phase 2A，规范 §二十四）。"""
from __future__ import annotations

import asyncio
import json
import shutil

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_session
from app.core.config import Settings
from app.core.errors import ValidationError
from app.engine.base import EngineError
from app.engine.factory import resolve_workflow_modules
from app.engine.release import ensure_modules_released
from app.models import Prompt, PromptVersion
from app.schemas.job import (
    HistoryEntryResponse,
    HistoryResponse,
    JobCreateRequest,
    JobListResponse,
    JobResponse,
    QueueReorderRequest,
    QueueResponse,
    job_response,
    queue_job_summary,
)
from app.services import agent_service, generation_provenance_service, job_service, prompt_service
from app.services.lora_validation_service import validate_task_loras
from app.services.runtime_preflight_service import run_preflight

router = APIRouter(tags=["jobs"])


def resolve_requested_modules(settings: Settings, requested: list[dict]) -> list[dict]:
    """请求的模块列表 → 真实执行身份（含 binding hash）；binding 缺失等引擎层错误转为可读 4xx。"""
    try:
        return resolve_workflow_modules(settings, requested)
    except EngineError as error:
        raise ValidationError(error.message, code=error.error_type) from error


def sync_snapshot_module_configs(snapshot: dict, modules: list[dict]) -> None:
    """把服务端补齐的模块 config（如默认底模）写回快照。

    快照是队列摘要 / 图库详情 / 历史详情 / 手机桥读取底模的唯一来源；
    只补缺失字段，不覆盖客户端显式 config。
    """
    entries = snapshot.get("workflow_modules")
    if not isinstance(entries, list):
        return
    resolved = {str(module.get("module_id") or ""): module for module in modules}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        module = resolved.get(str(entry.get("module_id") or ""))
        filled = module.get("config") if isinstance(module, dict) else None
        if not isinstance(filled, dict) or not filled.get("model"):
            continue
        config = dict(entry.get("config") or {})
        if config.get("model"):
            continue
        config["model"] = filled["model"]
        entry["config"] = config


def check_disk_space(request: Request) -> str:
    """磁盘空间检查（规范 §五十七）：严重不足拒绝新任务。"""
    settings: Settings = request.app.state.settings
    usage = shutil.disk_usage(settings.storage.data_root)
    free = usage.free
    if free < settings.storage.min_free_bytes_severe:
        raise ValidationError(
            f"磁盘空间严重不足（剩余 {free // (1024**3)} GB），已拒绝新任务，请清理 DataRoot",
            code="DISK_SPACE_CRITICAL",
        )
    if free < settings.storage.min_free_bytes_warning:
        return "warning"
    return "ok"


def _job_prompt_ref(job) -> tuple[str | None, str | None]:
    """从 Job 工作台快照读取提示词归属；损坏快照 / 旧任务返回 (None, None)。"""
    try:
        workbench = json.loads(job.workbench_snapshot_json or "{}")
    except (TypeError, ValueError):
        return None, None
    if not isinstance(workbench, dict):
        return None, None
    prompt_id = workbench.get("source_prompt_id")
    version_id = workbench.get("source_prompt_version_id")
    prompt_id = prompt_id.strip() if isinstance(prompt_id, str) and prompt_id.strip() else None
    version_id = version_id.strip() if isinstance(version_id, str) and version_id.strip() else None
    return prompt_id, version_id


def _queue_prompt_labels(
    session: Session, jobs: list,
) -> dict[str, tuple[str, int | None, str | None, str | None]]:
    """批量解析队列任务的提示词名称 / 版本号与可跳转 ID；只读，悬空或跨 Prompt 版本不猜。"""
    refs = {job.id: _job_prompt_ref(job) for job in jobs}
    prompt_ids = {prompt_id for prompt_id, _ in refs.values() if prompt_id}
    if not prompt_ids:
        return {}
    version_ids = {version_id for _, version_id in refs.values() if version_id}
    names = {
        prompt_id: name.strip()
        for prompt_id, name in session.execute(
            select(Prompt.id, Prompt.name).where(Prompt.id.in_(prompt_ids))
        ).all()
        if isinstance(name, str) and name.strip()
    }
    versions = {}
    if version_ids:
        versions = {
            version_id: (prompt_id, version_no)
            for version_id, prompt_id, version_no in session.execute(
                select(PromptVersion.id, PromptVersion.prompt_id, PromptVersion.version_no)
                .where(PromptVersion.id.in_(version_ids))
            ).all()
        }
    labels: dict[str, tuple[str, int | None, str | None, str | None]] = {}
    for job_id, (prompt_id, version_id) in refs.items():
        name = names.get(prompt_id) if prompt_id else None
        if not name:
            continue
        version = versions.get(version_id) if version_id else None
        if version and version[0] == prompt_id:
            # 版本确实属于该 Prompt：名称、版本号与两个 ID 一起返回，供前端跳图库版本筛选。
            labels[job_id] = (name, version[1], prompt_id, version_id)
        else:
            # 版本缺失或跨 Prompt：只给名称，不提供可跳转 ID，避免误跳。
            labels[job_id] = (name, None, None, None)
    return labels


def queue_response_payload(queue: dict, worker: dict, session: Session) -> QueueResponse:
    """队列响应：running 保留完整快照（HUD/进度需要），queued/paused 用轻量摘要。"""
    jobs = [*queue["queued"], *queue["paused"]]
    labels = _queue_prompt_labels(session, jobs)

    def summary(job):
        name, version_no, prompt_id, version_id = labels.get(job.id, (None, None, None, None))
        return queue_job_summary(
            job, prompt_name=name, prompt_version_no=version_no,
            prompt_id=prompt_id, prompt_version_id=version_id,
        )

    running = None
    if queue["running"]:
        # 正在生成的任务同样带出提示词溯源，桌面当前任务卡片可确认 AI 提交的是哪一版。
        name, version_no, prompt_id, version_id = _queue_prompt_labels(
            session, [queue["running"]],
        ).get(queue["running"].id, (None, None, None, None))
        running = job_response(
            queue["running"], prompt_name=name, prompt_version_no=version_no,
            prompt_id=prompt_id, prompt_version_id=version_id,
        )

    return QueueResponse(
        worker=worker,
        running=running,
        queued=[summary(job) for job in queue["queued"]],
        paused=[summary(job) for job in queue["paused"]],
    )


@router.post("/jobs", response_model=JobResponse, status_code=201, summary="创建生成任务（入队）")
def create_job(
    request: Request, body: JobCreateRequest, session: Session = Depends(get_session)
) -> JobResponse:
    disk = check_disk_space(request)
    settings: Settings = request.app.state.settings
    snapshot = body.snapshot.model_dump()
    modules = resolve_requested_modules(settings, snapshot.get("workflow_modules") or [])
    # 未显式选底模时记录 binding 默认底模（与 /agent/jobs 同一规则），保证各处底模可见。
    agent_service.fill_default_checkpoint(settings, request.app.state.adapter, modules)
    sync_snapshot_module_configs(snapshot, modules)
    # W1.1-1：正式放行门禁必须在创建 Job 之前；客户端不能绕过。
    ensure_modules_released(modules)
    # v5：任务级 LoRA 名称校验（不存在 → 422 LORA_NOT_FOUND）
    validate_task_loras(
        request.app.state.adapter,
        snapshot.get("workflow_modules") or modules,
    )
    # W2.0：运行环境前置检测（READY 才继续；BLOCKED/UNKNOWN 在 Prompt 关联前拒绝）
    preflight = run_preflight(settings, request.app.state.adapter, modules)
    # W1.2.1：Agent / CLI 旧路径由服务端统一关联提示词；Prompt 与 Job 同事务，
    # commit=False 只 flush，成功时由 JobService 统一提交，失败时统一 rollback。
    if body.source in ("agent", "doubao"):
        prompt_service.attach_ai_prompt(session, snapshot, commit=False)
    try:
        job, created = job_service.create_job(
            session,
            source=body.source,
            client_request_id=body.client_request_id,
            snapshot=snapshot,
            queue_mode=body.queue_mode,
            workflow_modules=modules,
            job_kind="generate",
            engine_version=str((preflight.get("engine") or {}).get("version") or "") or None,
            series=body.series,
            series_ref=body.series_ref,
        )
    except Exception:
        session.rollback()
        raise
    response = job_response(job)
    response.idempotent_replay = not created
    response.disk_space = disk
    return response


@router.post("/jobs/resume-interrupted",
             summary="一键恢复所有被中断任务（未开始重排队 + 已开始续跑剩余）")
def resume_interrupted_jobs(request: Request, session: Session = Depends(get_session)) -> dict:
    """用户显式触发；启动流程仍不自动重放（v0.13.2 事故修复语义不变）。

    恢复前按工作流指纹校验兼容性：工作流已改版的旧任务记为 skipped/WORKFLOW_CHANGED。
    """
    settings: Settings = request.app.state.settings
    return job_service.resume_interrupted_jobs(session, settings)


@router.get("/jobs", response_model=JobListResponse, summary="任务列表")
def list_jobs(
    status: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    session: Session = Depends(get_session),
) -> JobListResponse:
    items, total = job_service.list_jobs(session, status=status, limit=limit, offset=offset)
    return JobListResponse(
        items=[job_response(job) for job in items], total=total, limit=limit, offset=offset
    )


@router.get("/history", response_model=HistoryResponse,
            summary="历史任务（Task5：来源=jobs；Task6：原任务+续跑两级归组）")
def list_history(
    bucket: str = Query(default="all", description="all|active|completed|failed|cancelled"),
    source: str | None = Query(default=None, description="web|resume|agent|doubao"),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    session: Session = Depends(get_session),
) -> HistoryResponse:
    families, total = job_service.list_history(
        session, bucket=bucket, source=source, limit=limit, offset=offset
    )
    return HistoryResponse(
        items=[
            HistoryEntryResponse(
                root_job_id=family["root"].id,
                root=job_response(family["root"]),
                resumes=[job_response(job) for job in family["resumes"]],
            )
            for family in families
        ],
        total=total, limit=limit, offset=offset,
    )


@router.get("/jobs/{job_id}/provenance", summary="任务完整溯源（W4.1：工作流/模型/Prompt/Seed/资产）")
def job_provenance(job_id: str, session: Session = Depends(get_session)) -> dict:
    return generation_provenance_service.job_provenance(session, job_id)


@router.get("/jobs/{job_id}", response_model=JobResponse, summary="任务详情")
def get_job(job_id: str, session: Session = Depends(get_session)) -> JobResponse:
    job = job_service.get_job(session, job_id)
    return job_response(job)


@router.post("/jobs/{job_id}/pause", response_model=JobResponse, summary="安全暂停（当前图完成后暂停）")
def pause_job(job_id: str, session: Session = Depends(get_session)) -> JobResponse:
    return job_response(job_service.pause_job(session, job_id))


@router.post("/jobs/{job_id}/resume", response_model=JobResponse, summary="继续暂停任务")
def resume_job(job_id: str, session: Session = Depends(get_session)) -> JobResponse:
    return job_response(job_service.resume_job(session, job_id))


@router.post("/jobs/{job_id}/cancel", response_model=JobResponse, summary="取消（终态；已完成图片保留）")
def cancel_job(job_id: str, session: Session = Depends(get_session)) -> JobResponse:
    return job_response(job_service.cancel_job(session, job_id))


@router.post("/jobs/{job_id}/resume-remaining", response_model=JobResponse, status_code=201,
             summary="继续剩余图片（创建子 Job，只含未完成数量）")
def resume_remaining(job_id: str, request: Request, session: Session = Depends(get_session)) -> JobResponse:
    # §3（Phase 2.2）：续跑完整继承原 Job 的 Workflow 身份，不读取当前 settings（禁止静默升级）
    # W1.1-1：这是“从 History 创建新 Job”，必须走放行门禁；
    # 可信恢复通道 /jobs/resume-interrupted 不经过这里，历史恢复不受影响。
    original = job_service.get_job(session, job_id)
    snapshot = json.loads(original.workflow_snapshot_json or "{}")
    modules = snapshot.get("modules") or []
    ensure_modules_released(modules)
    validate_task_loras(request.app.state.adapter, modules)
    # W2.0：用原 Job 的固定工作流身份执行运行环境检测
    run_preflight(request.app.state.settings, request.app.state.adapter, modules)
    job, _ = job_service.resume_remaining(session, job_id)
    return job_response(job)


@router.get("/queue", response_model=QueueResponse, summary="当前队列（执行中/等待/暂停）")
def get_queue(request: Request, session: Session = Depends(get_session)) -> QueueResponse:
    queue = job_service.get_queue(session)
    worker = request.app.state.worker
    return queue_response_payload(queue, worker.status() if worker else {"running": False}, session)


@router.post("/queue/clear-stale", summary="清理陈旧任务/清空排队（用户显式触发）")
def clear_stale_jobs(session: Session = Depends(get_session)) -> dict:
    """v0.13.2：把所有非终态 Job 置 CANCELLED（供前端"清理陈旧任务"入口）。"""
    return job_service.clear_stale_jobs(session)


@router.post("/queue/reorder", response_model=QueueResponse, summary="拖拽排序（仅等待任务）")
def reorder_queue(
    body: QueueReorderRequest, session: Session = Depends(get_session)
) -> QueueResponse:
    job_service.reorder_queue(session, body.ordered_job_ids)
    queue = job_service.get_queue(session)
    return queue_response_payload(queue, {"running": True}, session)


@router.post("/queue/pause", response_model=QueueResponse, summary="全局暂停队列（当前图安全完成后暂停，后续任务不再开始）")
def pause_queue(request: Request, session: Session = Depends(get_session)) -> QueueResponse:
    worker = request.app.state.worker
    if worker is not None:
        worker.pause_queue()
        current_job_id = worker.status().get("current_job_id")
        if current_job_id:
            try:
                job_service.pause_job(session, current_job_id)
            except ValidationError:
                pass  # 暂停瞬间当前张已完成/终态——无需再置 pause_requested
    queue = job_service.get_queue(session)
    return queue_response_payload(queue, worker.status() if worker else {"running": False}, session)


@router.post("/queue/resume", response_model=QueueResponse, summary="恢复队列（自动暂停或手动暂停后继续）")
def resume_queue(request: Request, session: Session = Depends(get_session)) -> QueueResponse:
    worker = request.app.state.worker
    target_id: str | None = worker.resume_queue() if worker is not None else None
    if target_id:
        try:
            job = job_service.get_job(session, target_id)
            if job.status == "PAUSED":
                job_service.resume_job_front(session, target_id)
        except ValidationError:
            pass  # target 已不在 PAUSED（如已完成/取消）——仅清 flag 即可
    queue = job_service.get_queue(session)
    return queue_response_payload(queue, worker.status() if worker else {"running": False}, session)


@router.get("/engine/status", summary="引擎健康状态（真实 Engine，独立于 Studio 状态）")
def engine_status(request: Request) -> dict:
    adapter = request.app.state.adapter
    # health 是轻量探测；同步端点中用独立事件循环执行
    result = asyncio.run(adapter.health())
    return {"online": result.online, "detail": result.detail,
            "engine_name": result.engine_name, "engine_version": result.engine_version}


@router.get("/events/jobs", summary="SSE：任务事件实时通知（数据库状态才是唯一事实源）")
async def job_events(request: Request) -> StreamingResponse:
    broker = request.app.state.events
    queue = broker.subscribe()

    async def event_stream():
        try:
            yield ": connected\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    data = await asyncio.wait_for(queue.get(), timeout=15.0)
                    if data is None:
                        break
                    yield f"data: {data}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            broker.unsubscribe(queue)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
