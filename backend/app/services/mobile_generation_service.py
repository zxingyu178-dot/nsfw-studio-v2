"""移动审核页的只读生图队列快照（mobile_generation_progress_v1 + 队列状态）。

只回答“现在跑到第几张、本段共几张、还剩几个生成段、当前是排队/生成/暂停、
当前张完成到多少、用的是哪款底模、正在生成哪个提示词”，不暴露完整 Prompt、
负向提示词、Job 控制或任何可写操作；控制面仍只在桌面 8000。

上下文（任务号 / 提交来源 / 提示词预览 / 提示词归属）来自当前活动生成 Job
（RUNNING 优先，其次 PAUSED、QUEUED），由 `mobile_generation_context_v1` /
`mobile_generation_prompt_link_v1` 标识；`queued_preview` 只读列出当前活动任务之外
最靠前的 3 个排队提交（含张数、底模与只读提示词归属），由 `mobile_generation_queue_preview_v1` /
`mobile_generation_queue_prompt_link_v1` / `mobile_generation_queue_detail_v1` 标识；
提示词名称 / 版本号另由 `mobile_generation_prompt_label_v1` 标识；
旧客户端忽略即可，配对撤销后立即不可读。
"""
from __future__ import annotations

import json
import re

from sqlalchemy import case, func, select, true
from sqlalchemy.orm import Session

from app.models import Prompt, PromptVersion
from app.models.job import Job, JobItem, JobStageItem

ACTIVE_JOB_STATUSES = ("QUEUED", "RUNNING", "PAUSED")

# 提示词预览上限：够确认“电脑端在跑哪条提示词”，又不会把整段长 Prompt 塞进手机顶栏。
PROMPT_PREVIEW_LIMIT = 80

# 当前任务之后最多预览几个排队提交：够确认 AI 批量提交的后续内容，又不挤占审图。
QUEUE_PREVIEW_LIMIT = 3


def _snapshot_model(raw: str | None) -> str | None:
    """从运行中 Job 的 workflow 快照读取底模；旧任务/异常快照返回 None。"""
    try:
        snapshot = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return None
    modules = snapshot.get("modules") if isinstance(snapshot, dict) else None
    if not isinstance(modules, list) or not modules or not isinstance(modules[0], dict):
        return None
    config = modules[0].get("config")
    model = config.get("model") if isinstance(config, dict) else None
    return model.strip() if isinstance(model, str) and model.strip() else None


def _prompt_preview(raw: str | None) -> str | None:
    """压平换行与多余空白后截断；空白提示词返回 None（移动端不占位）。"""
    text = re.sub(r"\s+", " ", raw or "").strip()
    if not text:
        return None
    if len(text) <= PROMPT_PREVIEW_LIMIT:
        return text
    return text[:PROMPT_PREVIEW_LIMIT].rstrip() + "…"


def _snapshot_prompt_link(
    session: Session, raw: str | None,
) -> tuple[str | None, str | None, str | None, int | None]:
    """运行中 Job 的提示词归属：仅接受快照里的显式 ID，且经 Prompt / Version 校验。

    与图片详情 `_prompt_link` 同一事实源，不按正文匹配；悬空 ID / 版本不属同一
    Prompt 时降级为 prompt-only 或 null，移动端只在版本精确匹配时提示联动。
    同时返回名称与版本号（仅在校验通过时）：手机进度面板可显示 AI 提交的是哪一版。
    """
    try:
        snapshot = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return None, None, None, None
    if not isinstance(snapshot, dict):
        return None, None, None, None
    prompt_id = snapshot.get("source_prompt_id")
    version_id = snapshot.get("source_prompt_version_id")
    if not isinstance(prompt_id, str) or not prompt_id.strip():
        return None, None, None, None
    prompt = session.get(Prompt, prompt_id)
    if prompt is None:
        return None, None, None, None
    name = prompt.name.strip() if isinstance(prompt.name, str) and prompt.name.strip() else None
    if not isinstance(version_id, str) or not version_id.strip():
        return prompt_id, None, name, None
    version = session.get(PromptVersion, version_id)
    if version is None or version.prompt_id != prompt_id:
        return prompt_id, None, name, None
    return prompt_id, version_id, name, version.version_no



def read_progress(session: Session) -> dict[str, object]:
    active = (Job.job_kind == "generate") & Job.status.in_(ACTIVE_JOB_STATUSES)
    counts = (
        select(
            func.sum(case((Job.status == "QUEUED", 1), else_=0)).label("queued_jobs"),
            # 排队任务将产出的图片总数；AI 批量提交时手机可直接回答“还剩多少张”。
            func.sum(case((Job.status == "QUEUED", Job.requested_count), else_=0))
            .label("queued_images"),
            func.sum(case((Job.status == "PAUSED", 1), else_=0)).label("paused_jobs"),
            func.sum(case((Job.status == "RUNNING", 1), else_=0)).label("running_jobs"),
        )
        .where(active)
        .subquery()
    )
    current = (
        select(
            (JobItem.item_index + 1).label("current_image"),
            Job.requested_count.label("images_in_segment"),
            JobStageItem.progress.label("current_progress"),
        )
        .select_from(Job)
        .join(JobItem, JobItem.job_id == Job.id)
        .join(JobStageItem, JobStageItem.job_item_id == JobItem.id)
        .where(
            Job.job_kind == "generate",
            Job.status == "RUNNING",
            JobStageItem.status == "RUNNING",
            JobItem.item_index >= 0,
            JobItem.item_index < Job.requested_count,
        )
        .order_by(JobStageItem.started_at.desc(), JobStageItem.id)
        .limit(1)
        .subquery()
    )
    # 当前活动 Job（RUNNING 优先，其次 PAUSED，最后 QUEUED）的底模与只读上下文：
    # 阶段间隙、队列暂停或仅排队时也能确认“电脑端正在处理哪条提交”。
    active_priority = case(
        (Job.status == "RUNNING", 0),
        (Job.status == "PAUSED", 1),
        else_=2,
    )
    active_job = (
        select(
            Job.id.label("job_id"),
            Job.source.label("job_source"),
            Job.positive_prompt_snapshot.label("positive_prompt"),
            Job.workflow_snapshot_json.label("workflow_snapshot"),
            Job.workbench_snapshot_json.label("workbench_snapshot"),
            Job.requested_count.label("requested_count"),
        )
        .where(Job.job_kind == "generate", Job.status.in_(ACTIVE_JOB_STATUSES))
        .order_by(
            active_priority,
            Job.queue_position.is_(None), Job.queue_position,
            Job.created_at, Job.id,
        )
        .limit(1)
        .subquery()
    )
    # 父 JobItem 在 Stage 之间可能保持 RUNNING；只有 RUNNING 的 StageItem
    # 才代表当前执行槽位。队列计数与当前槽位在同一条只读查询里取回。
    snapshot = select(
        current.c.current_image,
        current.c.images_in_segment,
        current.c.current_progress,
        counts.c.queued_jobs,
        counts.c.queued_images,
        counts.c.paused_jobs,
        counts.c.running_jobs,
        active_job.c.job_id,
        active_job.c.job_source,
        active_job.c.positive_prompt,
        active_job.c.workflow_snapshot,
        active_job.c.workbench_snapshot,
        active_job.c.requested_count,
    ).select_from(counts.outerjoin(current, true()).outerjoin(active_job, true()))
    row = dict(session.execute(snapshot).mappings().one())
    # 当前任务之后最靠前的排队提交（不含当前活动任务）：AI 批量提交时手机可预览后续提示词。
    preview_query = select(
        Job.id, Job.source, Job.positive_prompt_snapshot, Job.workbench_snapshot_json,
        Job.requested_count, Job.workflow_snapshot_json,
    ).where(Job.job_kind == "generate", Job.status == "QUEUED")
    if row["job_id"]:
        preview_query = preview_query.where(Job.id != row["job_id"])
    queued_preview_rows = session.execute(
        preview_query
        .order_by(
            Job.queue_position.is_(None), Job.queue_position,
            Job.created_at, Job.id,
        )
        .limit(QUEUE_PREVIEW_LIMIT)
    ).all()
    queued = int(row["queued_jobs"] or 0)
    paused = int(row["paused_jobs"] or 0)
    running = int(row["running_jobs"] or 0)
    item_progress = row["current_progress"]
    if running:
        # 生成中优先：即使正处于两张图之间的阶段间隙，也仍是“生成中”。
        active_status = "running"
    elif paused:
        active_status = "paused"
    elif queued:
        active_status = "queued"
    else:
        active_status = "none"
    prompt_id, prompt_version_id, prompt_name, prompt_version_no = _snapshot_prompt_link(
        session, row["workbench_snapshot"],
    )
    preview_items: list[dict[str, str | int | None]] = []
    for job_id, source, prompt, workbench, requested_count, workflow in queued_preview_rows:
        preview_prompt_id, preview_version_id, preview_name, preview_version_no = (
            _snapshot_prompt_link(session, workbench)
        )
        preview_items.append({
            "job_id": job_id,
            "job_source": source,
            "prompt_preview": _prompt_preview(prompt),
            "prompt_id": preview_prompt_id,
            "prompt_version_id": preview_version_id,
            # 提示词名称 / 版本号（仅在版本归属校验通过时）；旧客户端忽略。
            "prompt_name": preview_name,
            "prompt_version_no": preview_version_no,
            # 该排队任务将产出的张数与底模；旧客户端忽略。
            "requested_count": int(requested_count or 0),
            "model": _snapshot_model(workflow),
        })
    return {
        "current_image": row["current_image"],
        "images_in_segment": row["images_in_segment"],
        "remaining_segments": queued + paused + running,
        "active_status": active_status,
        "queued_jobs": queued,
        # 排队任务将产出的图片总数（全部 QUEUED，不受预览 3 条限制）；无排队为 0。
        "queued_images": int(row["queued_images"] or 0),
        "paused_jobs": paused,
        # 当前张的采样进度（0..1）；阶段间隙或旧任务没有值时返回 null。
        "current_progress": (
            max(0.0, min(1.0, float(item_progress)))
            if item_progress is not None else None
        ),
        # 当前活动任务的底模与本次提交张数；空闲/旧任务为 null，移动端据此隐藏。
        "model": _snapshot_model(row["workflow_snapshot"]),
        "requested_count": int(row["requested_count"]) if row["requested_count"] is not None else None,
        # 只读上下文：当前活动任务（生成 / 暂停 / 排队）；队列为空时返回 null，移动端不占位。
        "job_id": row["job_id"],
        "job_source": row["job_source"],
        "prompt_preview": _prompt_preview(row["positive_prompt"]),
        # 只读提示词归属：移动端据此提示“同提示词版本正在生成”；无版本时 prompt-only。
        "prompt_id": prompt_id,
        "prompt_version_id": prompt_version_id,
        # 提示词名称 / 版本号（仅版本精确归属时）；手机进度面板确认 AI 提交的是哪一版。
        "prompt_name": prompt_name,
        "prompt_version_no": prompt_version_no,
        # 后续排队提交预览（最多 3 条，已排除当前活动任务）：只含短上下文与提示词归属，不含控制入口。
        "queued_preview": preview_items,
    }
