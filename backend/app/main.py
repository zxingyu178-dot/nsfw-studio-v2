"""NSFW Studio 后端入口。

- ``create_app(settings)`` 工厂：测试可注入临时配置；
- lifespan：启动引导 → 引擎适配器工厂 → 崩溃恢复 → 单队列 Worker；
- 统一错误格式（Phase 1 规范 §三十六）：``{"error": {"code", "message"}}``；
- 生成引擎经 configs 选择（mock/comfyui），本文件不绑定具体引擎实现。
"""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse

from app.api.v1.router import api_v1_router
from app.core.config import Settings, load_settings
from app.core.errors import AppError
from app.core.events import EventBroker
from app.core.static_hosting import register_static_hosting
from app.database.base import make_engine, make_session_factory
from app.engine.factory import create_engine_adapter
from app.models import Job, JobItem, JobStageItem
from app.services import job_service
from app.services.system_service import bootstrap
from app.storage.manager import StorageManager
from app.workers.queue_worker import SingleQueueWorker
from app.workflows.pipeline import PipelineExecutor

logger = logging.getLogger(__name__)


def _error_response(status_code: int, code: str, message: str, details=None) -> JSONResponse:
    err = {"code": code, "message": message}
    if details is not None:
        err["details"] = details
    return JSONResponse(status_code=status_code, content={"error": err})


def _make_output_importer(session_factory, storage: StorageManager):
    """Worker 的输出导入回调（Phase 3）：引擎输出 → DataRoot 正式 Image（按 StageItem 判定 kind）。"""
    from app.services.image_service import import_adapter_outputs

    def importer(job, stage_item, outputs):
        with session_factory() as session:
            job_ref = session.get(Job, job.id)
            stage_item_ref = session.get(JobStageItem, stage_item.id)
            return import_adapter_outputs(session, storage, job_ref, stage_item_ref, outputs)

    return importer


def _make_input_loader(session_factory, storage: StorageManager):
    """处理型 Stage 的输入图片加载（Phase 3 §十三/§二十一）：Image → InputImageRef。"""
    from app.services.image_service import load_input_image_ref

    def loader(image_id):
        with session_factory() as session:
            return load_input_image_ref(session, storage, image_id)

    return loader


@asynccontextmanager
async def lifespan(application: FastAPI):
    settings: Settings = application.state.settings
    report = bootstrap(settings)

    engine = make_engine(report.database_path)
    session_factory = make_session_factory(engine)
    storage = StorageManager(settings)
    broker = EventBroker()
    broker.attach_loop(asyncio.get_running_loop())
    job_service.set_event_broker(broker)

    adapter = create_engine_adapter(settings)
    worker = SingleQueueWorker(
        session_factory,
        adapter,
        pipeline=PipelineExecutor(),  # §三：Worker 经 Pipeline 解析 WorkflowModule
        output_importer=_make_output_importer(session_factory, storage),
        input_loader=_make_input_loader(session_factory, storage),
        poll_interval_ms=int(((settings.workflow.raw or {}).get("engine") or {}).get("options", {}).get("worker_poll_interval_ms", 300)),
        engine_poll_ms=int(((settings.workflow.raw or {}).get("engine") or {}).get("options", {}).get("engine_poll_ms", 200)),
        stall_timeout_seconds=float((settings.engine_runtime or {}).get("stall_timeout_seconds", 600.0)),
    )

    application.state.engine = engine
    application.state.session_factory = session_factory
    application.state.storage = storage
    application.state.events = broker
    application.state.adapter = adapter
    application.state.worker = worker

    # Phase 0.11.1 P1-3：thumbnail/preview 后台回填单例（单 worker、进程内状态）
    from app.services.backfill_runner import ThumbnailBackfillRunner

    application.state.backfill_runner = ThumbnailBackfillRunner(session_factory, storage)

    # 受管 ComfyUI 运行时单例（生命周期独立于 Job；应用关闭时不主动停 managed，
    # 也绝不杀 external）。生产默认走 ControlHub lifecycle CLI（id=comfyui）；
    # mode=direct 时才退回 v0.13.2 的直接 Popen 实现（仅 scripts/dev）。
    from app.services.engine_runtime_service import create_engine_runtime

    application.state.engine_runtime = create_engine_runtime(settings)

    # Phase 0.13：Mobile Review Bridge 受管运行时（独立 8877；enabled=false 时只探测不自启）
    from app.services.mobile_review_runtime_service import MobileReviewRuntimeService

    application.state.mobile_review_runtime = MobileReviewRuntimeService(settings)

    # 崩溃恢复（规范 §三十七、§三十八）：RUNNING → INTERRUPTED，并向引擎核对
    recovered = await worker.recover_interrupted()

    # Task11：引擎输入缓存治理（只清理 Studio 自己上传、无活动引用且超过 TTL 的输入文件）
    try:
        from app.services.engine_input_service import cleanup_engine_inputs

        stats = cleanup_engine_inputs(settings, session_factory)
        logger.info("引擎输入缓存清理: %s", stats)
    except Exception:
        logger.warning("引擎输入缓存清理失败（忽略）", exc_info=True)

    # Phase 0.11.1：清理陈旧的 delete_staging 残留隔离区（失败只 warning，不阻断启动）
    try:
        from app.services.cleanup_service import cleanup_stale_staging

        stale_removed = cleanup_stale_staging(storage)
        if stale_removed:
            logger.info("清理 stale delete staging: %s 个残留目录", stale_removed)
    except Exception:
        logger.warning("清理 stale delete staging 失败（忽略）", exc_info=True)

    worker.start()

    async def _warm_list_caches() -> None:
        """启动后异步预热列表查询（Prompt/Gallery），让用户首次点开页面不再吃冷查询成本。

        只读、单次、失败忽略；不阻塞启动，也不改变任何业务状态。
        """
        try:
            from app.services import image_service, prompt_image_service

            def _warm() -> None:
                with session_factory() as session:
                    prompt_image_service.list_prompts(
                        session, limit=40, include_images=True, images_limit=3,
                        include_evaluation=True, sort="updated_desc",
                    )
                    image_service.list_images(session, limit=40, sort="created_desc")

            await asyncio.to_thread(_warm)
            logger.info("列表缓存预热完成")
        except Exception:
            logger.debug("列表缓存预热失败（忽略）", exc_info=True)

    application.state.warmup_task = asyncio.create_task(_warm_list_caches())

    logging.getLogger(__name__).info(
        "后端启动完成 version=%s data_root=%s engine=%s recovered_items=%s",
        settings.app.version, report.data_root, adapter.name, len(recovered),
    )
    await application.state.mobile_review_runtime.startup()
    try:
        yield
    finally:
        try:
            await application.state.mobile_review_runtime.shutdown()
        finally:
            warmup_task = getattr(application.state, "warmup_task", None)
            if warmup_task is not None and not warmup_task.done():
                warmup_task.cancel()
            application.state.backfill_runner.shutdown()
            await worker.stop()
            engine.dispose()
            logging.getLogger(__name__).info("后端停止")


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()
    application = FastAPI(title="NSFW Studio API", version=settings.app.version, lifespan=lifespan)
    application.state.settings = settings

    # JSON 响应 gzip（Prompt 列表 500KB+ / 图库列表等），显著降低本地首屏传输与解析开销。
    application.add_middleware(GZipMiddleware, minimum_size=1024)

    application.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:5174",
            "http://127.0.0.1:5174",
        ],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # ===== 统一错误格式（Phase 1 规范 §三十六） =====
    @application.exception_handler(AppError)
    def handle_app_error(_: Request, exc: AppError) -> JSONResponse:
        return _error_response(exc.status_code, exc.code, exc.message,
                              details=getattr(exc, "details", None))

    @application.exception_handler(RequestValidationError)
    def handle_validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        first = exc.errors()[0] if exc.errors() else {}
        location = ".".join(str(part) for part in first.get("loc", []) if part != "body")
        message = f"参数校验失败: {location} {first.get('msg', '')}".strip()
        return _error_response(422, "VALIDATION_ERROR", message)

    @application.exception_handler(Exception)
    def handle_unexpected_error(_: Request, exc: Exception) -> JSONResponse:
        logger.exception("未处理异常: %s", exc)
        return _error_response(500, "INTERNAL_ERROR", "服务器内部错误")

    application.include_router(api_v1_router)

    # 日用模式：dist 存在时 FastAPI 直接托管 React 构建产物（/assets + SPA catch-all）；
    # dist 缺失（开发/测试）时不启用，保留下方 JSON 根路由，Vite(5173 + proxy) 不受影响。
    spa_enabled = register_static_hosting(application)
    if not spa_enabled:

        @application.get("/", include_in_schema=False)
        def root() -> dict[str, str]:
            return {"name": settings.app.name, "version": settings.app.version, "api": "/api/v1/health"}

    return application


app = create_app()
