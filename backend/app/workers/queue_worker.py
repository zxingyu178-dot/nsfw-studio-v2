"""单队列 Worker（Phase 3：多阶段流水线执行）。

原则：
- 系统只有一个逻辑队列、一个 Worker，串行执行（禁止并行）；
- 只消费**已持久化**的 Job（Job 创建只发生在 JobService）；
- 执行真源 = JobStage + workflow_snapshot（§二十三），绝不读取当前配置；
- Stage Gate（§六）：Stage N 全部 StageItem COMPLETED → Stage COMPLETED → 才启动 Stage N+1；
  任一 StageItem FAILED → Stage FAILED → Job FAILED → 后续 Stage 不启动；
- 暂停语义（§七）：pause_requested → 当前 StageItem 完成 → 不领取下一个 → Stage/Job PAUSED（不强杀）；
- 取消语义（§七）：请求 Adapter 安全取消；已完成的图片全部保留；Job 终态 CANCELLED；
- Seed 规则（§0.4）：默认每张独立随机 Seed；仅单张精确复现（seed_mode=fixed 且 count=1）使用固定
  Seed，且固定 Seed 只作用于第一个 Stage；
- 瞬态网络错误自动重试 ≤2；系统性失败（离线/OOM/工作流/模型/节点/绑定缺失）→
  当前 Job FAILED + 队列自动暂停（§二十一）；
- §0.1：Worker/代码级意外异常 → 当前 Job/Stage 标记 INTERRUPTED（保留 engine_job_id 等恢复信息）
  + queue_paused=true + WORKER_INTERNAL_ERROR；正常 shutdown 的 CancelledError 仍按崩溃恢复处理
  （不写终态）；
- §十：StageItem 执行总超时（默认 30 分钟，可由 Stage config_json.execution_timeout 覆盖）
  → ENGINE_TIMEOUT，不自动重试；
- §八/§九：崩溃恢复按 StageItem 核对（engine_job_id + 引擎 history），history 丢失时可用
  Studio 自己的输出命名规则做文件级兜底核对（只处理 Studio 自己命名的输出）。
"""
from __future__ import annotations

import asyncio
import functools
import json
import logging
import random
import time

from sqlalchemy import or_, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session, sessionmaker

from app.core.timeutil import utc_now_iso
from app.engine.base import EngineAdapter, EngineBindingRef, EngineError, EngineJobRequest
from app.engine.errors import classify_engine_message, is_job_scoped, is_systemic
from app.models import Job, JobItem, JobStage, JobStageItem
from app.services import job_service
from app.workflows.pipeline import PipelineExecutor

logger = logging.getLogger(__name__)

MAX_SUBMIT_RETRIES = 2  # 仅瞬态网络错误（规范 §三十六）
SYSTEM_RANDOM = random.SystemRandom()
DEFAULT_STAGE_TIMEOUT_SECONDS = 1800.0  # §十：本机 6GB 显存冷启动较慢，默认宽松
# SQLite 写锁冲突的最后一道保险（busy_timeout 之外）：写事务可安全重跑，按指数退避重试
WRITE_RETRY_ATTEMPTS = 3
WRITE_RETRY_BASE_DELAY_SECONDS = 0.5
# 孤儿任务看门狗：Job 停在 RUNNING 但 Worker 已不跟踪它 → 超过宽限期收敛为 INTERRUPTED
ORPHAN_GRACE_SECONDS = 60.0
ORPHAN_SWEEP_INTERVAL_SECONDS = 5.0


def _is_sqlite_locked(error: BaseException) -> bool:
    message = str(error).lower()
    return "database is locked" in message or "database is busy" in message


def _retry_on_locked(func):
    """SQLite 写锁冲突重试（指数退避）。被装饰方法必须自带 session 且可安全重跑。"""

    @functools.wraps(func)
    def wrapper(self, *args, **kwargs):
        delay = WRITE_RETRY_BASE_DELAY_SECONDS
        for attempt in range(1, WRITE_RETRY_ATTEMPTS + 1):
            try:
                return func(self, *args, **kwargs)
            except OperationalError as error:
                if not _is_sqlite_locked(error) or attempt >= WRITE_RETRY_ATTEMPTS:
                    raise
                logger.warning("%s 写库冲突（%s），%.1fs 后重试（第 %s 次）",
                               func.__name__, error.orig or error, delay, attempt)
                time.sleep(delay)
                delay *= 2

    return wrapper


class QueuePaused(RuntimeError):
    """系统性失败后队列自动暂停（内存态，用户恢复后清除）。"""


class SingleQueueWorker:
    """单队列串行 Worker（实现 Phase 0 的 QueueWorker 接口语义）。"""

    name = "single-queue-worker"

    # 启动恢复：孤儿引擎任务的宽限期（Studio 已中断、引擎仍在跑）。
    # 先短暂等待它自然完成，避免白扔掉一张快出完的图；仍未完成则取消，释放显卡。
    orphan_grace_polls = 3
    orphan_grace_seconds = 2.0

    def __init__(
        self,
        session_factory: sessionmaker,
        adapter: EngineAdapter,
        *,
        output_importer=None,
        input_loader=None,
        pipeline: PipelineExecutor | None = None,
        poll_interval_ms: int = 300,
        engine_poll_ms: int = 200,
        seed_upper: int = 2**31 - 1,
        stage_timeout_seconds: float = DEFAULT_STAGE_TIMEOUT_SECONDS,
        stall_timeout_seconds: float = 600.0,
        progress_persist_interval_ms: int = 330,
        progress_broadcast_heartbeat_ms: int = 2000,
    ) -> None:
        self._session_factory = session_factory
        self._adapter = adapter
        # §三：模块解析与引擎请求构造的唯一入口（Worker 不知道任何模块的参数结构）
        self._pipeline = pipeline or PipelineExecutor()
        # (job, stage_item, outputs) -> list[image_id]，由 main.py 注入（Phase 3 按 StageItem 判定）
        self._output_importer = output_importer
        # (image_id) -> InputImageRef，处理型 Stage 的输入图片加载（§十三/§二十一）
        self._input_loader = input_loader
        self._poll_interval = poll_interval_ms / 1000
        self._engine_poll = engine_poll_ms / 1000
        self._seed_upper = seed_upper
        self._stage_timeout = float(stage_timeout_seconds)
        # v0.13.2 (b) stall 收敛：引擎在线但 progress 持续 0 超过此时长 → 判 stall（RTX3060 eager 冷加载留足余量）
        self._stall_timeout = float(stall_timeout_seconds)
        # v0.15 Task 7：进度列节流持久化上限（默认 330ms ≈ 3 次/秒）；ITEM_PROGRESS 不再入库
        self._progress_persist_interval = progress_persist_interval_ms / 1000
        # v0.15.1：SSE 广播去重——签名变化即发；签名不变则最多按 heartbeat（默认 2s）补一次心跳。
        self._progress_broadcast_heartbeat = progress_broadcast_heartbeat_ms / 1000
        # stage_item_id → {
        #   "db_signature":(progress,step,stage), "last_write":monotonic,
        #   "sse_signature":(progress,step,max_step,stage,stage_index), "last_broadcast":monotonic
        # }
        self._progress_state: dict[str, dict] = {}
        self._task: asyncio.Task | None = None
        self._running = False
        self._queue_paused = False
        self._queue_paused_reason: str | None = None
        self._current_job_id: str | None = None
        # §十：本次全局暂停（USER_REQUEST）所暂停的那个 RUNNING job id；resume 时用于排首恢复
        self._user_paused_job_id: str | None = None
        # 孤儿任务看门狗：job_id → 首次观察到"RUNNING 但 Worker 不跟踪"的 monotonic 时间
        self._orphan_since: dict[str, float] = {}
        self._last_orphan_sweep = 0.0
        # 进度落库写锁告警节流（避免每条轮询都刷日志）
        self._progress_lock_warned_at = 0.0

    # ===== 生命周期 =====
    def start(self) -> None:
        if self._task is None or self._task.done():
            self._running = True
            self._task = asyncio.create_task(self._run_loop(), name=self.name)

    async def stop(self, timeout: float = 10.0) -> None:
        self._running = False
        if self._task is not None:
            try:
                await asyncio.wait_for(asyncio.shield(self._task), timeout=timeout)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                self._task.cancel()
            self._task = None

    async def _run_loop(self) -> None:
        logger.info("单队列 Worker 启动 adapter=%s", self._adapter.name)
        while self._running:
            try:
                # 孤儿任务看门狗：RUNNING 但没有 Worker 在推进 → 60s 内收敛，避免永久"运行中"
                self._sweep_orphan_jobs()
                if self._queue_paused:
                    await asyncio.sleep(self._poll_interval)
                    continue
                job_id = self._pick_next_job()
                if job_id is None:
                    await asyncio.sleep(self._poll_interval)
                    continue
                await self.process_job(job_id)
            except asyncio.CancelledError:
                raise
            except Exception:
                # §0.1：Worker 循环级代码异常同样暂停队列，禁止继续领取新 Job
                logger.exception("Worker 循环异常（队列暂停，等待用户处理）")
                self._pause_queue("WORKER_INTERNAL_ERROR: Worker 循环异常")
                await asyncio.sleep(max(self._poll_interval, 1.0))

    # ===== 状态 =====
    def status(self) -> dict:
        return {
            "running": self._running,
            "queue_paused": self._queue_paused,
            "queue_paused_reason": self._queue_paused_reason,
            "current_job_id": self._current_job_id,
            "adapter": self._adapter.name,
        }

    def resume_queue(self) -> str | None:
        """恢复队列；返回并清空本次全局暂停所暂停的 job id（若有）。"""
        target_id = self._user_paused_job_id
        self._queue_paused = False
        self._queue_paused_reason = None
        self._user_paused_job_id = None
        return target_id

    def pause_queue(self, reason: str = "USER_REQUEST") -> None:
        """用户手动暂停整个队列（§十：全局安全暂停）。

        仅设置标志位，不直接改 Job 状态；当前 RUNNING Job 由 API 层置 pause_requested，
        Worker 在安全边界将其落 PAUSED 并记录 ``_user_paused_job_id``。
        """
        self._queue_paused = True
        self._queue_paused_reason = reason
        self._user_paused_job_id = None
        logger.info("队列已由用户暂停: %s", reason)

    def _pause_queue(self, reason: str) -> None:
        self._queue_paused = True
        self._queue_paused_reason = reason
        logger.error("队列已自动暂停: %s", reason)

    @_retry_on_locked
    def _pick_next_job(self) -> str | None:
        # §六：queue_position 是唯一执行顺序事实源（priority 不参与排序）
        with self._session_factory() as session:
            job = session.execute(
                select(Job).where(Job.status == "QUEUED")
                .order_by(Job.queue_position, Job.created_at)
            ).scalars().first()
            if job is None:
                return None
            if job.pause_requested:
                job.status = "PAUSED"
                job_service.record_event(session, job.id, "JOB_PAUSED")
                session.commit()
                return None
            return job.id

    # ===== 孤儿任务看门狗 =====
    def _sweep_orphan_jobs(self) -> None:
        """把"数据库里 RUNNING、但 Worker 已不再跟踪"的 Job 收敛为 INTERRUPTED。

        现场来源：终态写入连续撞锁失败（Job 停在 RUNNING / 队列已暂停）等。
        宽限期 60s，给可能的正在收尾的写入留余量；收敛后队列暂停，等用户显式恢复。
        """
        now = time.monotonic()
        if now - self._last_orphan_sweep < ORPHAN_SWEEP_INTERVAL_SECONDS:
            return
        self._last_orphan_sweep = now
        with self._session_factory() as session:
            running_ids = list(
                session.execute(select(Job.id).where(Job.status == "RUNNING")).scalars()
            )
        # 当前正在执行的那个 Job 是唯一合法的 RUNNING；其余 RUNNING 都是孤儿
        candidates = [job_id for job_id in running_ids if job_id != self._current_job_id]
        active = set(candidates)
        for stale_id in list(self._orphan_since):
            if stale_id not in active:
                self._orphan_since.pop(stale_id, None)
        for job_id in candidates:
            since = self._orphan_since.setdefault(job_id, now)
            if now - since < ORPHAN_GRACE_SECONDS:
                continue
            self._orphan_since.pop(job_id, None)
            self._mark_job_orphaned(job_id)

    @_retry_on_locked
    def _mark_job_orphaned(self, job_id: str) -> None:
        message = f"执行器已不再跟踪该任务（超过 {int(ORPHAN_GRACE_SECONDS)} 秒无推进），判定为孤儿任务"
        with self._session_factory() as session:
            job = session.get(Job, job_id)
            if job is None or job.status != "RUNNING":
                return
            job.status = "INTERRUPTED"
            job.error_type = "JOB_ORPHANED"
            job.error_message = message
            for stage in session.execute(
                select(JobStage).where(JobStage.job_id == job.id, JobStage.status == "RUNNING")
            ).scalars():
                stage.status = "INTERRUPTED"
            for stage_item in session.execute(
                select(JobStageItem).join(JobStage, JobStage.id == JobStageItem.job_stage_id)
                .where(JobStage.job_id == job.id, JobStageItem.status == "RUNNING")
            ).scalars():
                stage_item.status = "INTERRUPTED"
            for item in job.items:
                if item.status == "RUNNING":
                    item.status = "INTERRUPTED"
            job_service.record_event(session, job.id, "JOB_ORPHANED", payload={"message": message})
            session.commit()
        logger.error("孤儿任务已收敛为 INTERRUPTED: %s", job_id)
        self._pause_queue(f"JOB_ORPHANED: {message}")

    # ===== 单 Job 处理 =====
    async def process_job(self, job_id: str) -> None:
        with self._session_factory() as session:
            job = session.get(Job, job_id)
            if job is None or job.status != "QUEUED":
                return
            job.status = "RUNNING"
            job.started_at = job.started_at or utc_now_iso()
            job_service.record_event(session, job.id, "JOB_STARTED")
            session.commit()
            self._current_job_id = job.id

        try:
            outcome = await self._execute_job(job_id)
        except asyncio.CancelledError:
            # 正常 shutdown（进程退出 / 停机超时）：绝不写 Job 终态——
            # 现场保持 RUNNING，交由下次启动恢复（§三十七）
            logger.info("Job %s 执行被取消（不写终态，交由启动恢复）", job_id)
            raise
        except Exception as error:
            # §0.1：代码级意外异常 → 当前 Job/Stage INTERRUPTED（保留恢复信息）+ 队列暂停，
            # 绝不继续领取下一个 Job，也绝不让 Job 停在 RUNNING
            logger.exception("Worker 内部异常（Job %s → INTERRUPTED，队列暂停）", job_id)
            self._worker_internal_error(job_id, error)
        else:
            self._finish_job(job_id, outcome)
        finally:
            self._current_job_id = None

    async def _execute_job(self, job_id: str) -> str:
        """按 Stage 顺序执行（Stage Gate 在此强制）；返回终态 outcome（不负责写 Job 终态）。"""
        for stage_id in self._load_stage_ids(job_id):
            # Stage 级边界（§七/§十九）：进入新 Stage 前检查暂停/取消
            with self._session_factory() as session:
                job = session.get(Job, job_id)
                stage = session.get(JobStage, stage_id)
                if job is None or stage is None:
                    return "FAILED"
                if job.cancel_requested:
                    self._cancel_remaining(job.id)
                    return "CANCELLED"
                if job.pause_requested:
                    job.status = "PAUSED"
                    job_service.record_event(session, job.id, "JOB_PAUSED")
                    session.commit()
                    if self._queue_paused and self._queue_paused_reason == "USER_REQUEST":
                        self._user_paused_job_id = job.id
                    return "PAUSED"
                stage_status = stage.status
            if stage_status == "COMPLETED":
                continue  # §八：绝不重新跑已经完成的 Stage
            if stage_status == "FAILED":
                return "FAILED"  # Stage Gate：FAILED 之后的后继 Stage 永不启动
            if stage_status in ("CANCELLED",):
                return "CANCELLED"

            result = await self._run_stage(job_id, stage_id)
            if result in ("SYSTEMIC", "FAILED"):
                return "FAILED"
            if result == "CANCELLED":
                return "CANCELLED"
            if result == "PAUSED":
                return "PAUSED"
            # COMPLETED → 允许启动下一 Stage
        return "COMPLETED"

    def _load_stage_ids(self, job_id: str) -> list[str]:
        with self._session_factory() as session:
            return list(session.execute(
                select(JobStage.id).where(JobStage.job_id == job_id).order_by(JobStage.stage_index)
            ).scalars())

    # ===== Stage 执行 =====
    async def _run_stage(self, job_id: str, stage_id: str) -> str:
        """执行一个 Stage 的全部未完成 StageItem；返回 COMPLETED / FAILED / CANCELLED / PAUSED / SYSTEMIC。"""
        with self._session_factory() as session:
            stage = session.get(JobStage, stage_id)
            if stage is None:
                return "FAILED"
            stage.status = "RUNNING"
            stage.started_at = stage.started_at or utc_now_iso()
            job_service.record_event(session, job_id, "STAGE_STARTED", payload={
                "stage_index": stage.stage_index, "module_id": stage.module_id,
                "module_version": stage.module_version,
            })
            session.commit()
            stage_item_ids = [item.id for item in session.execute(
                select(JobStageItem).where(JobStageItem.job_stage_id == stage_id)
                .order_by(JobStageItem.item_index)
            ).scalars()]

        failed_any = False
        for stage_item_id in stage_item_ids:
            # StageItem 边界检查（§七）：暂停/取消只发生在边界，不强杀当前执行
            with self._session_factory() as session:
                job = session.get(Job, job_id)
                stage = session.get(JobStage, stage_id)
                stage_item = session.get(JobStageItem, stage_item_id)
                if job is None or stage is None or stage_item is None:
                    return "FAILED"
                if stage_item.status != "QUEUED":
                    if stage_item.status == "FAILED":
                        failed_any = True
                    continue  # 已完成/已取消的 StageItem 绝不重跑（§八）
                if job.cancel_requested:
                    self._cancel_remaining(job.id)
                    return "CANCELLED"
                if job.pause_requested:
                    job.status = "PAUSED"
                    job_service.record_event(session, job.id, "JOB_PAUSED")
                    session.commit()
                    if self._queue_paused and self._queue_paused_reason == "USER_REQUEST":
                        self._user_paused_job_id = job.id
                    return "PAUSED"

            result = await self._run_stage_item(job_id, stage_id, stage_item_id)
            if result == "SYSTEMIC":
                return "SYSTEMIC"
            if result == "CANCELLED":
                with self._session_factory() as session:
                    job = session.get(Job, job_id)
                    if job is not None:
                        self._cancel_remaining(job_id)
                return "CANCELLED"
            if result == "FAILED":
                # 非系统性失败：继续本 Stage 剩余项（Phase 2 语义），但绝不进入下一 Stage
                failed_any = True

        return self._settle_stage(job_id, stage_id, failed_any)

    @_retry_on_locked
    def _settle_stage(self, job_id: str, stage_id: str, failed_any: bool) -> str:
        """Stage 收尾：全部 COMPLETED → COMPLETED；任一 FAILED → FAILED（§六）。"""
        with self._session_factory() as session:
            stage = session.get(JobStage, stage_id)
            if stage is None:
                return "FAILED"
            completed = sum(1 for item in stage.stage_items if item.status == "COMPLETED")
            failed = sum(1 for item in stage.stage_items if item.status == "FAILED")
            stage.completed_count = completed
            if failed or failed_any:
                stage.status = "FAILED"
            elif stage.total_count == 0 or completed == stage.total_count:
                stage.status = "COMPLETED"
            else:
                stage.status = "FAILED"
            if stage.status in ("COMPLETED", "FAILED", "CANCELLED"):
                stage.finished_at = utc_now_iso()
            job_service.record_event(session, job_id, f"STAGE_{stage.status}", payload={
                "stage_index": stage.stage_index, "completed": completed, "total": stage.total_count,
            })
            session.commit()
            return stage.status

    # ===== StageItem 执行 =====
    async def _run_stage_item(self, job_id: str, stage_id: str, stage_item_id: str) -> str:
        """返回：COMPLETED / FAILED / CANCELLED / SYSTEMIC。"""
        # Task3：Seed 分配依据 = Stage 模块的 ModuleCapabilities（uses_seed），不是猜测
        with self._session_factory() as session:
            stage = session.get(JobStage, stage_id)
            if stage is None:
                return "FAILED"
        try:
            uses_seed = self._pipeline.resolve_stage_module(stage).capabilities().uses_seed
        except EngineError as error:
            return self._stage_item_failed(job_id, stage_item_id, error.error_type, error.message)

        with self._session_factory() as session:
            job = session.get(Job, job_id)
            stage = session.get(JobStage, stage_id)
            stage_item = session.get(JobStageItem, stage_item_id)
            if job is None or stage is None or stage_item is None:
                return "FAILED"
            # uses_seed=false 的 Stage 绝不分配"假 Seed"（Task3：处理型 StageItem.seed 必须为 NULL）
            seed = self._seed_for(job, stage) if uses_seed else None
            timeout_seconds = self._stage_timeout_for(stage)
            if stage_item.input_image_id is None and stage.stage_index > 0:
                # 图片流转：上一 Stage 同槽位的输出即本 Stage 的输入
                stage_item.input_image_id = self._previous_output_image_id(
                    session, job_id, stage.stage_index, stage_item.item_index
                )
            input_image_id = stage_item.input_image_id
            stage_item.status = "RUNNING"
            stage_item.started_at = utc_now_iso()
            stage_item.progress = 0.0
            stage_item.seed = seed  # Task3：真实溯源以 StageItem.seed 为准
            job_item = session.get(JobItem, stage_item.job_item_id)
            if job_item is not None:
                job_item.status = "RUNNING"
                job_item.started_at = job_item.started_at or stage_item.started_at
                job_item.current_stage = stage.module_id
                if uses_seed and stage.stage_index == 0:
                    # JobItem.seed 保留为"基础生成的主要 Seed / UI 快捷字段"（Task3）
                    job_item.seed = seed
            job_service.record_event(session, job_id, "STAGE_ITEM_STARTED", item_id=stage_item.job_item_id, payload={
                "stage_index": stage.stage_index, "module_id": stage.module_id, "seed": seed,
                "stage_item_id": stage_item.id,
            })
            session.commit()
            # 会话关闭后仅使用已加载的标量字段（expire_on_commit=False）

        # 构造引擎请求（模块知识在 WorkflowModule；Worker 只提供通用上下文，§三/§二十二）
        # 只有可分类的 EngineError 落 Item FAILED；系统性错误（§二十一：离线/绑定缺失/输入不支持等）
        # 走 _systemic_failure → Job FAILED + 队列暂停；其余代码级异常向上抛（§0.1 → 队列暂停）
        try:
            input_image = self._load_input_image(input_image_id) if input_image_id else None
            request = await self._pipeline.build_engine_request(
                job, stage, stage_item, seed, self._adapter, input_image=input_image,
            )
        except EngineError as error:
            if is_systemic(error.error_type):
                return self._systemic_failure(
                    job_id, stage_item_id, error,
                    pause_queue=not is_job_scoped(error.error_type),
                )
            return self._stage_item_failed(job_id, stage_item_id, error.error_type, error.message)

        # 提交（瞬态网络错误重试 ≤2，规范 §三十六）
        started = time.monotonic()
        engine_job_id: str | None = None
        attempt = 0
        while True:
            try:
                engine_job_id = await self._adapter.submit_job(request)
                break
            except EngineError as error:
                if is_systemic(error.error_type):
                    # 系统性（离线/工作流错误等）→ Job FAILED + 队列暂停；
                    # 但与"这一个 Job 的旧指纹"有关的错误只失败该 Job，不暂停整队列
                    return self._systemic_failure(
                        job_id, stage_item_id, error,
                        pause_queue=not is_job_scoped(error.error_type),
                    )
                attempt += 1
                if error.transient and attempt <= MAX_SUBMIT_RETRIES:
                    await asyncio.sleep(0.5 * attempt)
                    continue
                return self._stage_item_failed(job_id, stage_item_id, error.error_type, error.message)

        self._bind_engine_job(job_id, stage_item_id, engine_job_id)

        # 轮询进度（§十：执行总超时，绝不无限 RUNNING）
        cancel_sent = False
        # v0.15.1：sampling stall 与 general execution timeout 分离。
        # 仅在采样阶段（step/max_step 有值）用“step 长时间不变化”判采样卡死；
        # 模型加载 / VAE / 后处理 / 保存等无 step 阶段不套短 stall，统一交给执行总超时。
        last_step: int | None = None
        last_step_time = time.monotonic()
        while True:
            await asyncio.sleep(self._engine_poll)
            if timeout_seconds and (time.monotonic() - started) > timeout_seconds:
                try:
                    await self._adapter.cancel_job(engine_job_id)  # best-effort，异常必须隔离
                except Exception:
                    logger.warning("超时取消引擎任务失败（忽略）", exc_info=True)
                return self._stage_item_failed(
                    job_id, stage_item_id, "ENGINE_TIMEOUT",
                    f"StageItem 执行超过 {int(timeout_seconds)} 秒未完成",
                )
            with self._session_factory() as session:
                job = session.get(Job, job_id)
                if job is not None and job.cancel_requested and not cancel_sent:
                    # §九：取消请求必须异常隔离——失败不改变语义，
                    # 当前 StageItem 可继续完成，完成后由边界检查落 CANCELLED
                    cancel_sent = True
                    try:
                        await self._adapter.cancel_job(engine_job_id)
                    except Exception:
                        logger.warning("引擎取消请求失败（当前项完成后停止领取）", exc_info=True)
            try:
                status = await self._adapter.get_job_status(engine_job_id)
            except EngineError as error:
                if is_systemic(error.error_type):
                    return self._systemic_failure(
                        job_id, stage_item_id, error,
                        pause_queue=not is_job_scoped(error.error_type),
                    )
                with self._session_factory() as session:
                    stage_item = session.get(JobStageItem, stage_item_id)
                    retry = False
                    if stage_item is not None:
                        stage_item.retry_count += 1
                        retry = error.transient and stage_item.retry_count <= MAX_SUBMIT_RETRIES
                    session.commit()
                if retry:
                    continue
                return self._stage_item_failed(job_id, stage_item_id, "ENGINE_NETWORK", error.message)

            self._update_stage_item_progress(
                job_id, stage_item_id, status,
                stage_index=stage.stage_index, job_item_id=stage_item.job_item_id,
            )

            # v0.15.1：采样卡死（step 冻结）看门狗。
            # 只在采样阶段（step/max_step 有值）启用短 stall；step 推进即续命，
            # step 长时间不变 → ENGINE_STALLED。无 step 阶段（model load/VAE/后处理/save）
            # 不在此判定，由上面的执行总超时（ENGINE_TIMEOUT）兜底。
            step_now = getattr(status, "step", None)
            max_step_now = getattr(status, "max_step", None)
            sampling = (
                status.state == "running"
                and isinstance(step_now, int)
                and isinstance(max_step_now, int)
                and max_step_now > 0
            )
            if sampling:
                if last_step is None or step_now != last_step:
                    last_step = step_now
                    last_step_time = time.monotonic()
                elif self._stall_timeout > 0:
                    stalled_for = time.monotonic() - last_step_time
                    if stalled_for >= self._stall_timeout:
                        # 向引擎 interrupt（best-effort，只这一个 prompt）
                        try:
                            await self._adapter.cancel_job(engine_job_id)
                        except Exception:
                            logger.warning("sampling stall 清理时 cancel_job 失败（忽略）", exc_info=True)
                        return self._stage_item_failed(
                            job_id, stage_item_id, "ENGINE_STALLED",
                            f"采样 Step 停在 {step_now}/{max_step_now} 超过 {int(self._stall_timeout)} 秒"
                            f"（已 {int(stalled_for)} 秒无推进），判为采样卡死并释放队列头",
                        )
            else:
                # 进入采样前 / 离开采样后（非采样阶段）：重置 step 看门狗，避免误判。
                last_step = None

            if status.state == "succeeded":
                # §一（P0）：Engine succeeded 只是必要条件——必须成功取回输出并导入 Studio Image
                # 才允许 COMPLETED；禁止出现 COMPLETED + output_image_id=null。
                try:
                    outputs = await self._adapter.get_job_outputs(engine_job_id)
                except EngineError as error:
                    return self._stage_item_failed(job_id, stage_item_id, error.error_type, error.message)
                if not outputs:
                    return self._stage_item_failed(job_id, stage_item_id, "OUTPUT_MISSING",
                                                   "引擎报告成功但没有输出文件")
                try:
                    image_ids = self._import_outputs(job_id, stage_item_id, outputs)
                except Exception as error:
                    logger.exception("导入引擎输出失败")
                    return self._stage_item_failed(job_id, stage_item_id, "STORAGE_ERROR",
                                                   f"导入引擎输出失败: {error}")
                if not image_ids:
                    return self._stage_item_failed(job_id, stage_item_id, "STORAGE_ERROR",
                                                   "输出未导入为 Studio Image（image_ids 为空）")
                self._stage_item_completed(job_id, stage_item_id, image_ids)
                return "COMPLETED"
            if status.state == "canceled":
                self._stage_item_cancelled(job_id, stage_item_id)
                return "CANCELLED"
            if status.state == "failed":
                error_type = status.error_type or classify_engine_message(status.message)
                if is_systemic(error_type):
                    return self._systemic_failure(
                        job_id, stage_item_id, EngineError(error_type, status.message or error_type)
                    )
                return self._stage_item_failed(job_id, stage_item_id, error_type, status.message or error_type)
            if status.state == "unknown":
                # 引擎不认识该任务（如重启后丢失）：按可恢复失败处理，不自动重试
                return self._stage_item_failed(job_id, stage_item_id, "UNKNOWN_ENGINE_ERROR",
                                               "engine lost track of job")

    # ===== StageItem 辅助 =====

    def _seed_for(self, job: Job, stage: JobStage) -> int:
        """§0.4：默认每张独立随机 Seed；固定 Seed 仅用于单张精确复现，且只作用于第一个 Stage。"""
        if stage.stage_index == 0:
            try:
                snapshot = json.loads(job.workbench_snapshot_json or "{}")
            except ValueError:
                snapshot = {}
            if snapshot.get("seed_mode") == "fixed" and snapshot.get("seed") is not None:
                return int(snapshot["seed"])
        return SYSTEM_RANDOM.randint(0, self._seed_upper)

    def _stage_timeout_for(self, stage: JobStage) -> float:
        """解析本 Stage 的执行总超时（Phase 0.12 Task11 优先级，按序回落）：

        1. Stage 显式 override（``config_json.execution_timeout``，必须为正数）；
        2. 模块 ``capabilities().recommended_timeout_seconds``（从 registry 读取，
           禁止在本类按 module_id 硬编码 if reference: 7200）；
        3. 全局 fallback（构造时传入，默认 1800s）。
        """
        # 1) Stage 显式 override
        try:
            config = json.loads(stage.config_json or "{}")
        except ValueError:
            config = {}
        raw_override = config.get("execution_timeout")
        if raw_override is not None:
            try:
                override = float(raw_override)
            except (TypeError, ValueError):
                override = None
            if override is not None and override > 0:
                return override
            # override 存在但非法/非正：视为无效 override，继续向下一级

        # 2) 模块推荐超时（模块版本已不存在等 EngineError → 回落到全局）
        try:
            recommended = self._pipeline.resolve_stage_module(
                stage
            ).capabilities().recommended_timeout_seconds
        except EngineError:
            recommended = None
        if recommended is not None and recommended > 0:
            return float(recommended)

        # 3) 全局 fallback
        return self._stage_timeout

    @staticmethod
    def _previous_output_image_id(session: Session, job_id: str, stage_index: int, item_index: int) -> str | None:
        """图片流转：查上一 Stage 同槽位的 output_image_id。"""
        if stage_index <= 0:
            return None
        row = session.execute(
            select(JobStageItem.output_image_id)
            .join(JobStage, JobStage.id == JobStageItem.job_stage_id)
            .where(JobStage.job_id == job_id, JobStage.stage_index == stage_index - 1,
                   JobStageItem.item_index == item_index)
        ).scalars().first()
        return row

    def _load_input_image(self, image_id: str):
        if self._input_loader is None:
            raise EngineError("STORAGE_ERROR", "未配置输入图片加载器（input_loader）")
        try:
            image = self._input_loader(image_id)
        except EngineError:
            raise
        except Exception as error:
            raise EngineError("STORAGE_ERROR", f"读取输入图片失败: {error}") from error
        if image is None:
            raise EngineError("STORAGE_ERROR", f"输入图片不存在: {image_id}")
        return image

    @_retry_on_locked
    def _bind_engine_job(self, job_id: str, stage_item_id: str, engine_job_id: str) -> None:
        with self._session_factory() as session:
            stage_item = session.get(JobStageItem, stage_item_id)
            if stage_item is not None:
                stage_item.engine_job_id = engine_job_id
                job_item = session.get(JobItem, stage_item.job_item_id)
                if job_item is not None:
                    job_item.engine_job_id = engine_job_id
            session.commit()

    def _update_stage_item_progress(
        self,
        job_id: str,
        stage_item_id: str,
        status,
        *,
        stage_index: int | None,
        job_item_id: str | None,
    ) -> None:
        """v0.15 Task 6/7 + v0.15.1：真实 Step 透传 + 进度事件分流 + SSE 去重。

        - 实时层（SSE，不写 job_events）：payload 带 stage_item_id（多阶段身份）；
          仅当广播签名 (progress, step, max_step, stage, stage_index) 变化时立即广播，
          签名不变则只在超过 heartbeat（默认 2s）时补发一次心跳，杜绝 200ms 无差别重复广播；
        - JobStageItem.progress 列仍持久化（供刷新/崩溃恢复），但节流写入：
          仅当签名 (progress, step, stage) 变化且距上次写入超过
          ``progress_persist_interval``（约 3 次/秒，stage 切换立即写）；
          相同签名绝不重复 commit。
        SSE 广播节流与 DB 持久化节流彼此独立。
        """
        progress = float(status.progress) if status.progress is not None else None
        step = getattr(status, "step", None)
        max_step = getattr(status, "max_step", None)
        stage = status.stage or ""

        state = self._progress_state.get(stage_item_id)
        if state is None:
            state = {"db_signature": None, "last_write": 0.0,
                     "sse_signature": None, "last_broadcast": 0.0}
            self._progress_state[stage_item_id] = state
        now = time.monotonic()

        # 1) 实时层：只广播 SSE，不插入 job_events；签名变化即发 + 2s heartbeat。
        sse_signature = (
            round(progress, 3) if progress is not None else None,
            int(step) if step is not None else None,
            int(max_step) if max_step is not None else None,
            stage,
            stage_index,
        )
        should_broadcast = (
            state["sse_signature"] != sse_signature
            or (now - state["last_broadcast"]) >= self._progress_broadcast_heartbeat
        )
        if should_broadcast:
            job_service.publish_transient_event(
                "ITEM_PROGRESS", job_id, item_id=job_item_id,
                payload={"progress": progress, "stage": stage, "stage_index": stage_index,
                         "step": step, "max_step": max_step,
                         "stage_item_id": stage_item_id},
            )
            state["sse_signature"] = sse_signature
            state["last_broadcast"] = now

        # 2) 持久化层：节流 + 签名去重（与 SSE 广播独立）
        db_signature = (
            round(progress, 3) if progress is not None else None,
            int(step) if step is not None else None,
            stage,
        )
        if state["db_signature"] == db_signature:
            return  # 相同签名不写
        stage_changed = state["db_signature"] is not None and state["db_signature"][2] != stage
        if state["last_write"] > 0 and not stage_changed \
                and (now - state["last_write"]) < self._progress_persist_interval:
            return  # 节流：暂不落库（实时层已广播，下次轮询再补；stage 切换立即写）

        # 进度只是展示数据：写锁冲突时跳过本次落库，绝不因进度写失败把任务打成 INTERRUPTED
        try:
            with self._session_factory() as session:
                # no_autoflush：避免读取 JobItem 时提前 flush 尚未完成的 UPDATE，让写合并到 commit
                with session.no_autoflush:
                    stage_item = session.get(JobStageItem, stage_item_id)
                    if stage_item is None:
                        return
                    if progress is not None:
                        stage_item.progress = progress
                    job_item = session.get(JobItem, stage_item.job_item_id)
                    if job_item is not None and progress is not None:
                        job_item.progress = progress
                session.commit()
        except OperationalError as error:
            if not _is_sqlite_locked(error):
                raise
            if self._progress_lock_warned_at == 0.0 \
                    or (now - self._progress_lock_warned_at) >= 60.0:
                self._progress_lock_warned_at = now
                logger.warning("进度落库遇 SQLite 写锁，本次跳过（任务继续执行）: %s", error)
            return  # 不更新签名，下次轮询自然补写
        state["db_signature"] = db_signature
        state["last_write"] = now

    def _clear_progress_state(self, stage_item_id: str) -> None:
        """StageItem 终态后清理节流状态。"""
        self._progress_state.pop(stage_item_id, None)

    @_retry_on_locked
    def _stage_item_completed(self, job_id: str, stage_item_id: str, image_ids: list[str]) -> None:
        """StageItem 完成：output_image_id 落库；槽位处于最后一个 Stage 时 JobItem 才 COMPLETED。"""
        with self._session_factory() as session:
            stage_item = session.get(JobStageItem, stage_item_id)
            if stage_item is None:
                return
            stage = session.get(JobStage, stage_item.job_stage_id)
            stage_item.status = "COMPLETED"
            stage_item.output_image_id = image_ids[0]
            stage_item.progress = 1.0
            self._clear_progress_state(stage_item_id)
            stage_item.finished_at = utc_now_iso()
            if stage is not None:
                stage.completed_count = sum(1 for it in stage.stage_items if it.status == "COMPLETED")
            job_item = session.get(JobItem, stage_item.job_item_id)
            is_last_stage = self._is_last_stage(session, stage_item.job_stage_id)
            if job_item is not None:
                job_item.image_id = image_ids[0]
                job_item.progress = 1.0
                if is_last_stage:
                    job_item.status = "COMPLETED"
                    job_item.finished_at = utc_now_iso()
                    job_service.record_event(session, job_id, "ITEM_COMPLETED",
                                             item_id=job_item.id,
                                             payload={"image_ids": image_ids,
                                                      "stage_item_id": stage_item_id})
            job_service.record_event(session, job_id, "STAGE_ITEM_COMPLETED", item_id=stage_item.job_item_id,
                                     payload={"image_ids": image_ids,
                                              "stage_index": stage.stage_index if stage else None,
                                              "stage_item_id": stage_item_id})
            job = session.get(Job, job_id)
            if job is not None:
                job.completed_count = sum(1 for it in job.items if it.status == "COMPLETED")
            session.commit()

    def _is_last_stage(self, session: Session, stage_id: str) -> bool:
        stage = session.get(JobStage, stage_id)
        if stage is None:
            return True
        max_index = session.execute(
            select(JobStage.stage_index).where(JobStage.job_id == stage.job_id)
            .order_by(JobStage.stage_index.desc())
        ).scalars().first()
        return stage.stage_index == max_index

    @_retry_on_locked
    def _stage_item_cancelled(self, job_id: str, stage_item_id: str) -> None:
        with self._session_factory() as session:
            stage_item = session.get(JobStageItem, stage_item_id)
            if stage_item is None:
                return
            stage_item.status = "CANCELLED"
            stage_item.finished_at = utc_now_iso()
            self._clear_progress_state(stage_item_id)
            job_service.record_event(session, job_id, "ITEM_CANCELLED", item_id=stage_item.job_item_id,
                                     payload={"stage_item_id": stage_item_id})
            session.commit()

    @_retry_on_locked
    def _stage_item_failed(self, job_id: str, stage_item_id: str, error_type: str, message: str) -> str:
        with self._session_factory() as session:
            stage_item = session.get(JobStageItem, stage_item_id)
            if stage_item is None:
                return "FAILED"
            stage_item.status = "FAILED"
            stage_item.error_type = error_type
            stage_item.error_message = message
            stage_item.finished_at = utc_now_iso()
            self._clear_progress_state(stage_item_id)
            stage = session.get(JobStage, stage_item.job_stage_id)
            job_item = session.get(JobItem, stage_item.job_item_id)
            if job_item is not None:
                job_item.status = "FAILED"
                job_item.error_type = error_type
                job_item.error_message = message
                job_item.finished_at = utc_now_iso()
            job_service.record_event(session, job_id, "ITEM_FAILED", item_id=stage_item.job_item_id, payload={
                "error_type": error_type, "message": message,
                "stage_index": stage.stage_index if stage else None,
                "stage_item_id": stage_item_id,
            })
            session.commit()
        return "FAILED"

    @_retry_on_locked
    def _systemic_failure(
        self, job_id: str, stage_item_id: str, error: EngineError, *, pause_queue: bool = True
    ) -> str:
        """系统性失败（规范 §二十一）：Job FAILED +（默认）队列自动暂停；Stage FAILED，后续 Stage 不启动。

        ``pause_queue=False`` 用于任务级指纹错误（见 ``errors.is_job_scoped``）：
        只有该 Job 的工作流身份过期，不应该拖停整个队列。
        """
        with self._session_factory() as session:
            stage_item = session.get(JobStageItem, stage_item_id)
            stage = session.get(JobStage, stage_item.job_stage_id) if stage_item is not None else None
            if stage_item is not None:
                stage_item.status = "FAILED"
                stage_item.error_type = error.error_type
                stage_item.error_message = error.message
                stage_item.finished_at = utc_now_iso()
                job_item = session.get(JobItem, stage_item.job_item_id)
                if job_item is not None:
                    job_item.status = "FAILED"
                    job_item.error_type = error.error_type
                    job_item.error_message = error.message
                    job_item.finished_at = utc_now_iso()
            if stage is not None:
                stage.status = "FAILED"
                stage.completed_count = sum(1 for it in stage.stage_items if it.status == "COMPLETED")
                stage.finished_at = utc_now_iso()
                for remaining in stage.stage_items:
                    if remaining.status == "QUEUED":
                        remaining.status = "CANCELLED"
                        remaining.finished_at = utc_now_iso()
            job = session.get(Job, job_id)
            if job is not None:
                job.status = "FAILED"
                job.error_type = error.error_type
                job.error_message = error.message
                job.finished_at = utc_now_iso()
                job.completed_count = sum(1 for it in job.items if it.status == "COMPLETED")
                for queued_item in job.items:
                    if queued_item.status in ("QUEUED", "RUNNING"):
                        # RUNNING = 已完成前一 Stage、等待后续 Stage 的槽位：Job 终止后统一取消
                        queued_item.status = "CANCELLED"
                        queued_item.finished_at = utc_now_iso()
                job_service.record_event(session, job.id, "JOB_FAILED", payload={
                    "error_type": error.error_type, "message": error.message,
                })
            session.commit()
        if pause_queue:
            self._pause_queue(f"{error.error_type}: {error.message}")
        return "SYSTEMIC"

    @_retry_on_locked
    def _cancel_remaining(self, job_id: str) -> None:
        """取消：已生成的图片全部保留，只取消未完成部分（§七）。"""
        now = utc_now_iso()
        with self._session_factory() as session:
            job = session.get(Job, job_id)
            if job is None:
                return
            job.status = "CANCELLED"
            job.finished_at = now
            for stage in session.execute(select(JobStage).where(
                JobStage.job_id == job.id,
                JobStage.status.in_(("QUEUED", "RUNNING", "PAUSED", "INTERRUPTED")),
            )).scalars():
                stage.status = "CANCELLED"
                stage.finished_at = now
            for stage_item in session.execute(
                select(JobStageItem).join(JobStage, JobStage.id == JobStageItem.job_stage_id)
                .where(JobStage.job_id == job.id,
                       JobStageItem.status.in_(("QUEUED", "RUNNING", "INTERRUPTED")))
            ).scalars():
                stage_item.status = "CANCELLED"
                stage_item.finished_at = now
            for item in job.items:
                if item.status in ("QUEUED", "RUNNING", "INTERRUPTED"):
                    item.status = "CANCELLED"
                    item.finished_at = now
            job.completed_count = sum(1 for item in job.items if item.status == "COMPLETED")
            job_service.record_event(session, job.id, "JOB_CANCELLED")
            session.commit()

    @_retry_on_locked
    def _finish_job(self, job_id: str, outcome: str) -> None:
        with self._session_factory() as session:
            job = session.get(Job, job_id)
            if job is None:
                return
            completed = sum(1 for item in job.items if item.status == "COMPLETED")
            job.completed_count = completed
            if job.status in ("CANCELLED", "PAUSED", "INTERRUPTED"):
                session.commit()  # 边界/系统性路径已落终态与事件
                return
            if job.status == "FAILED" and outcome in ("FAILED", "CANCELLED"):
                session.commit()  # _systemic_failure 已落终态，避免重复事件
                return
            if outcome == "FAILED":
                failed_items = [item for item in job.items if item.status == "FAILED"]
                job.status = "FAILED"
                if failed_items and not job.error_type:
                    job.error_type = failed_items[0].error_type or "UNKNOWN_ENGINE_ERROR"
                    job.error_message = failed_items[0].error_message or ""
                for item in job.items:
                    if item.status == "RUNNING":
                        # 已完成前一 Stage、等待后续 Stage 的槽位：Job FAILED 后不悬空
                        item.status = "CANCELLED"
                        item.finished_at = utc_now_iso()
            elif outcome == "CANCELLED":
                job.status = "CANCELLED"
            elif outcome == "PAUSED":
                job.status = "PAUSED"
            else:
                job.status = "COMPLETED" if completed == job.requested_count else "FAILED"
            if job.status in ("COMPLETED", "FAILED", "CANCELLED"):
                job.finished_at = utc_now_iso()
            job_service.record_event(session, job.id, f"JOB_{job.status}")
            session.commit()

    def _import_outputs(self, job_id: str, stage_item_id: str, outputs) -> list[str]:
        """导入引擎输出为 Studio Image；异常向上抛（调用方落 STORAGE_ERROR，§一）。"""
        if self._output_importer is None:
            raise RuntimeError("未配置 output_importer，无法导入引擎输出")
        with self._session_factory() as session:
            job = session.get(Job, job_id)
            stage_item = session.get(JobStageItem, stage_item_id)
            return list(self._output_importer(job, stage_item, outputs) or [])

    # ===== §0.1 Worker 内部异常 =====
    @_retry_on_locked
    def _worker_internal_error(self, job_id: str, error: Exception) -> None:
        """代码级意外异常：当前 Job/Stage INTERRUPTED（保留恢复信息）+ 队列暂停（§0.1）。"""
        message = f"{type(error).__name__}: {error}"[:500]
        with self._session_factory() as session:
            job = session.get(Job, job_id)
            if job is not None:
                if job.status == "RUNNING":
                    job.status = "INTERRUPTED"
                job.error_type = "WORKER_INTERNAL_ERROR"
                job.error_message = message
                for stage in session.execute(select(JobStage).where(
                    JobStage.job_id == job.id, JobStage.status == "RUNNING"
                )).scalars():
                    stage.status = "INTERRUPTED"
                for stage_item in session.execute(
                    select(JobStageItem).join(JobStage, JobStage.id == JobStageItem.job_stage_id)
                    .where(JobStage.job_id == job.id, JobStageItem.status == "RUNNING")
                ).scalars():
                    stage_item.status = "INTERRUPTED"
                for item in job.items:
                    if item.status == "RUNNING":
                        item.status = "INTERRUPTED"
                job_service.record_event(session, job.id, "WORKER_INTERNAL_ERROR", payload={"message": message})
                session.commit()
        self._pause_queue(f"WORKER_INTERNAL_ERROR: {message}")

    # ===== 崩溃恢复（规范 §三十七、§三十八；Phase 3 §八/§九） =====
    async def recover_interrupted(self) -> list[str]:
        """启动时：RUNNING → INTERRUPTED，并按 StageItem 向引擎核对（§八）。

        确认成功则导入图片；引擎 history 丢失时按 Studio 自己的输出命名做文件级兜底（§九）。
        """
        with self._session_factory() as session:
            job_service.mark_interrupted_at_startup(session)
            # 全部 INTERRUPTED Job 都进入核对（含上次 Worker 内部异常留下的现场，§0.1）
            interrupted_ids = list(session.execute(
                select(Job.id).where(Job.status == "INTERRUPTED")
            ).scalars())
        recovered: list[str] = []
        for job_id in interrupted_ids:
            with self._session_factory() as session:
                rows = session.execute(
                    select(JobStageItem, JobStage)
                    .join(JobStage, JobStage.id == JobStageItem.job_stage_id)
                    .where(
                        JobStage.job_id == job_id,
                        JobStageItem.status == "INTERRUPTED",
                        # 只有"确实动过"的槽位才需要向引擎核对：提交过（engine_job_id）、
                        # 有产出、或已开始执行。从未开始的槽位不可能产生输出，
                        # 逐个扫描/加载 binding 只会拖慢启动（会撞上载体就绪超时）。
                        or_(
                            JobStageItem.engine_job_id.is_not(None),
                            JobStageItem.output_image_id.is_not(None),
                            JobStageItem.started_at.is_not(None),
                        ),
                    )
                    .order_by(JobStage.stage_index, JobStageItem.item_index)
                ).all()
                targets = [
                    (stage_item.id, stage_item.engine_job_id, stage)
                    for stage_item, stage in rows
                ]
            recovered_in_job = 0
            for stage_item_id, engine_job_id, stage in targets:
                if await self._recover_stage_item(job_id, stage, stage_item_id, engine_job_id):
                    recovered.append(stage_item_id)
                    recovered_in_job += 1
            self._finalize_recovery(job_id, recovered_in_job)
        if recovered:
            logger.info("崩溃恢复：核对完成 %s 个 StageItem", len(recovered))
        return recovered

    async def _recover_stage_item(self, job_id: str, stage: JobStage, stage_item_id: str,
                                  engine_job_id: str | None) -> bool:
        outputs = []
        if engine_job_id:
            try:
                status = await self._adapter.get_job_status(engine_job_id)
            except Exception:
                status = None
            if status is not None and status.state in ("running", "queued"):
                status = await self._reconcile_orphan_engine_job(engine_job_id, status)
            if status is not None and status.state == "succeeded":
                try:
                    outputs = await self._adapter.get_job_outputs(engine_job_id)
                except Exception:
                    outputs = []
        if not outputs:
            # §九：history 丢失（ComfyUI 重启）时，按 Studio 自己的命名规则核对输出文件
            outputs = self._scan_stage_outputs(job_id, stage, stage_item_id)
        if not outputs:
            return False  # 无法确认成功 → 保持 INTERRUPTED 可再核对
        try:
            image_ids = self._import_outputs(job_id, stage_item_id, outputs)
        except Exception:
            logger.warning("崩溃恢复导入输出失败（保持 INTERRUPTED）", exc_info=True)
            return False
        if not image_ids:
            return False  # §一：未导入 Studio Image 不得 COMPLETED
        self._stage_item_completed(job_id, stage_item_id, image_ids)
        with self._session_factory() as session:
            stage_item = session.get(JobStageItem, stage_item_id)
            if stage_item is not None:
                job_service.record_event(session, job_id, "ITEM_RECOVERED",
                                         item_id=stage_item.job_item_id, payload={"image_ids": image_ids})
            session.commit()
        return True

    async def _reconcile_orphan_engine_job(self, engine_job_id: str, status):
        """孤儿任务收口：Studio 已停止跟踪，但引擎里可能还在跑。

        强杀 Studio 时引擎常常仍占着显卡跑那张图。这里先给一小段宽限期，让它自然出完
        （能导入就不浪费）；仍未完成则取消，避免下次重启后新任务排在它后面干等。
        """
        for _ in range(self.orphan_grace_polls):
            await asyncio.sleep(self.orphan_grace_seconds)
            try:
                status = await self._adapter.get_job_status(engine_job_id)
            except Exception:
                break
            if status is None or status.state not in ("running", "queued"):
                break
        if status is not None and status.state in ("running", "queued"):
            try:
                await self._adapter.cancel_job(engine_job_id)
                logger.info("崩溃恢复：已取消引擎孤儿任务 %s（任务将按剩余张数重跑）", engine_job_id)
            except Exception:
                logger.warning("崩溃恢复：取消引擎孤儿任务失败 %s", engine_job_id, exc_info=True)
        return status

    def _scan_stage_outputs(self, job_id: str, stage: JobStage, stage_item_id: str) -> list:
        """文件级恢复兜底（§九）：只扫描 Studio 自己命名的输出（命名模板来自 provider binding）。"""
        scanner = getattr(self._adapter, "scan_stage_outputs", None)
        if scanner is None:
            return []
        ref = EngineBindingRef(
            module_id=stage.module_id,
            module_version=stage.module_version,
            provider=stage.provider or "unbound",
            binding_version=stage.binding_version or "v1",
            workflow_hash=stage.workflow_hash,
            binding_hash=stage.binding_hash,
        )
        try:
            return list(scanner(ref, job_id=job_id, stage_index=stage.stage_index,
                                stage_item_id=stage_item_id) or [])
        except Exception:
            logger.debug("文件级恢复扫描不可用（忽略）", exc_info=True)
            return []

    def _finalize_recovery(self, job_id: str, recovered_count: int) -> None:
        """恢复核对后的终态归并（Phase 2.2 §2；Phase 3 按 Stage 归并）。"""
        with self._session_factory() as session:
            job = session.get(Job, job_id)
            if job is None:
                return
            completed = sum(1 for item in job.items if item.status == "COMPLETED")
            job.completed_count = completed
            stages = job.stages
            for stage in stages:
                stage.completed_count = sum(1 for item in stage.stage_items if item.status == "COMPLETED")
                if (stage.total_count == 0 or stage.completed_count == stage.total_count) \
                        and stage.status != "COMPLETED":
                    stage.status = "COMPLETED"
                    stage.finished_at = stage.finished_at or utc_now_iso()
            all_stages_completed = bool(stages) and all(stage.status == "COMPLETED" for stage in stages)
            if all_stages_completed and completed == job.requested_count:
                # 全部 Stage / Item 已恢复成功 → Job COMPLETED
                job.status = "COMPLETED"
                job.finished_at = utc_now_iso()
                job_service.record_event(session, job_id, "JOB_RECOVERED_COMPLETED",
                                         payload={"completed_count": completed})
            elif recovered_count:
                # 仍有 INTERRUPTED / QUEUED → 保持可恢复状态，只更新计数
                job_service.record_event(session, job_id, "JOB_UPDATED",
                                         payload={"status": job.status, "completed_count": completed})
            session.commit()