"""冻结式 ImageReviewSessionService（桌面 / 手机共用，Phase 0.13 核心）。

语义（合同冻结）：
- **冻结队列**：创建 session 时把符合 filter（默认 ``status=NEW, created_desc``）的
  image_id 顺序写进 ``mobile_review_session_items``；之后这些图 NEW→KEEP/REJECT
  **不改变队列顺序与成员**（绝对 item_index，不压缩）。
- **单事务**：一次 decision 同事务更新 Image.status/favorite + SessionItem.seen +
  session 的 seen_count/progress，失败全部 rollback。
- **并发冲突**：decision 带 ``expected_status`` / ``expected_updated_at``，
  状态已被他处修改 → 409 REVIEW_CONFLICT 并返回当前权威 Image。
- **不允许永久删除**：Bridge 只做 KEEP/REJECT/favorite/RESET，绝不碰 cleanup。
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from sqlalchemy import exists, func, select
from sqlalchemy.orm import Session

from app.core.errors import AppError, ConflictError, NotFoundError, ValidationError
from app.core.ids import MOBILE_REVIEW_SESSION, MOBILE_REVIEW_SESSION_ITEM, new_id
from app.core.timeutil import utc_now_iso
from app.models import Image
from app.models.mobile_review import ImageReviewSession, ImageReviewSessionItem
from app.services import image_event_service, image_service

# decision action 取值（审核状态动作；favorite 由独立 bool 字段控制）
DECISION_ACTIONS = ("KEEP", "REJECT", "RESET")
DEFAULT_FILTER = {"status": "NEW", "sort": "created_desc"}
# v0.37：建会话模式——all=全部未审核（旧语义）；only_new=排除已有会话成员（仅新到）
SESSION_MODES = ("all", "only_new")


class ReviewSessionNotFound(NotFoundError):
    code = "REVIEW_SESSION_NOT_FOUND"


class ReviewItemNotFound(NotFoundError):
    code = "REVIEW_ITEM_NOT_FOUND"


class ImageNotFound(NotFoundError):
    code = "IMAGE_NOT_FOUND"


class ReviewConflict(ConflictError):
    status_code = 409
    code = "REVIEW_CONFLICT"
    message = "图片状态已被他处修改"


class ReviewSessionNotComplete(AppError):
    status_code = 409
    code = "REVIEW_SESSION_NOT_COMPLETE"
    message = "仍有未审核条目"


# ---- filter 解析（默认 status=NEW, created_desc；与图库列表排序口径一致） ----


def _resolve_filter(filter_obj: dict[str, Any] | None) -> dict[str, Any]:
    f = dict(DEFAULT_FILTER)
    if filter_obj:
        f.update({k: v for k, v in filter_obj.items() if v is not None})
    if f.get("status") is None:
        f["status"] = "NEW"
    if f.get("sort") is None:
        f["sort"] = "created_desc"
    return f


def _freeze_query(f: dict[str, Any], *, exclude_session_id: str | None = None):
    query = select(Image.id)
    status = f.get("status")
    if status is not None:
        query = query.where(Image.status == status)
    job_id = f.get("job_id")
    if job_id is not None:
        # Gallery「按任务审核」：冻结某 job 产出图的稳定队列（口径对齐 image list）
        query = query.where(Image.job_id == job_id)
    if exclude_session_id is not None:
        # v0.37「仅新到」：用 NOT EXISTS 排除指定会话已冻结的 image_id，
        # 避免旧会话未审完的图混入新批次（不是按 created_at 粗略推断）。
        in_old = (
            select(ImageReviewSessionItem.id)
            .where(
                ImageReviewSessionItem.session_id == exclude_session_id,
                ImageReviewSessionItem.image_id == Image.id,
            )
            .exists()
        )
        query = query.where(~in_old)
    sort = f.get("sort", "created_desc")
    if sort == "created_asc":
        order_by = (Image.created_at.asc(), Image.id.asc())
    else:
        order_by = (Image.created_at.desc(), Image.id.desc())
    return query.order_by(*order_by)


# ---- DTO ----


@dataclass(frozen=True)
class SessionSummary:
    id: str
    status: str
    total_count: int
    seen_count: int
    current_index: int
    created_at: str
    updated_at: str
    filter: dict[str, Any]
    # v0.37：ACTIVE 时为 None；COMPLETED / ABANDONED / EMPTY（0 张建会话）
    ended_reason: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "status": self.status,
            "total_count": self.total_count,
            "seen_count": self.seen_count,
            "current_index": self.current_index,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "filter": self.filter,
            "ended_reason": self.ended_reason,
        }


def _summary(row: ImageReviewSession) -> SessionSummary:
    return SessionSummary(
        id=row.id, status=row.status, total_count=row.total_count,
        seen_count=row.seen_count, current_index=row.current_index,
        created_at=row.created_at, updated_at=row.updated_at,
        filter=json.loads(row.filter_json or "{}"),
        ended_reason=row.ended_reason,
    )


# ---- CRUD ----


def _close_active_sessions(session: Session, *, reason: str = "ABANDONED") -> int:
    """把当前所有 ACTIVE 会话显式结束（保留 items，供历史追溯），返回结束数量。"""
    rows = session.execute(
        select(ImageReviewSession).where(ImageReviewSession.status == "ACTIVE")
    ).scalars().all()
    now = utc_now_iso()
    for row in rows:
        row.status = "COMPLETED"
        row.ended_reason = reason
        row.updated_at = now
    return len(rows)


def create_session(
    session: Session,
    filter_obj: dict[str, Any] | None = None,
    *,
    mode: str = "all",
    exclude_session_id: str | None = None,
    close_active: bool = False,
) -> SessionSummary:
    """创建冻结审核会话。

    - ``mode="all"``：旧语义，冻结当前 filter 命中的全部图片（含旧会话未审图片）。
    - ``mode="only_new"``：NOT EXISTS 排除 ``exclude_session_id`` 已冻结的 image_id；
      未显式给 exclude_session_id 时排除最近一个会话。
    - ``close_active=True``：显式换批时把旧 ACTIVE 会话标为 ABANDONED（不删 items）。
    - 0 张时立即 COMPLETED + ended_reason=EMPTY，避免空 ACTIVE 永久锁死恢复流程。
    """
    if mode not in SESSION_MODES:
        raise ValidationError(f"非法 mode: {mode}", code="SESSION_MODE_INVALID")
    f = _resolve_filter(filter_obj)
    excluded: str | None = None
    if mode == "only_new":
        excluded = exclude_session_id
        if excluded is None:
            latest = session.execute(
                select(ImageReviewSession)
                .order_by(ImageReviewSession.created_at.desc(), ImageReviewSession.id.desc())
                .limit(1)
            ).scalars().first()
            excluded = latest.id if latest is not None else None
    image_ids: list[str] = list(
        session.execute(_freeze_query(f, exclude_session_id=excluded)).scalars().all()
    )
    if close_active:
        _close_active_sessions(session)

    has_items = bool(image_ids)
    row = ImageReviewSession(
        id=new_id(MOBILE_REVIEW_SESSION),
        filter_json=json.dumps(
            {**f, **({"mode": mode, "exclude_session_id": excluded} if mode == "only_new" else {})},
            ensure_ascii=False,
        ),
        total_count=len(image_ids),
        seen_count=0,
        status="ACTIVE" if has_items else "COMPLETED",
        ended_reason=None if has_items else "EMPTY",
        current_index=0,
    )
    session.add(row)
    for index, image_id in enumerate(image_ids):
        session.add(ImageReviewSessionItem(
            id=new_id(MOBILE_REVIEW_SESSION_ITEM),
            session_id=row.id,
            item_index=index,
            image_id=image_id,
            seen=False,
        ))
    session.commit()
    session.refresh(row)
    return _summary(row)


def get_latest_session(session: Session) -> SessionSummary | None:
    """恢复不重建：优先最近 ACTIVE 会话；无 ACTIVE 才返回最近创建的会话（可能 COMPLETED）。"""
    row = session.execute(
        select(ImageReviewSession)
        .where(ImageReviewSession.status == "ACTIVE")
        .order_by(ImageReviewSession.created_at.desc(), ImageReviewSession.id.desc())
        .limit(1)
    ).scalars().first()
    if row is None:
        row = session.execute(
            select(ImageReviewSession)
            .order_by(ImageReviewSession.created_at.desc(), ImageReviewSession.id.desc())
            .limit(1)
        ).scalars().first()
    if row is None:
        return None
    return _summary(row)


def _must_get_session(session: Session, session_id: str) -> ImageReviewSession:
    row = session.get(ImageReviewSession, session_id)
    if row is None:
        raise ReviewSessionNotFound()
    return row


def queue_page(
    session: Session, session_id: str, *, page: int = 1, page_size: int = 50,
) -> dict[str, Any]:
    """返回队列一页；index 为冻结的绝对 index，不压缩。"""
    if page < 1:
        raise ValidationError("page 必须 >= 1", code="PAGE_INVALID")
    if page_size < 1 or page_size > 200:
        raise ValidationError("page_size 取值范围为 1-200", code="PAGE_SIZE_INVALID")
    _must_get_session(session, session_id)  # 不存在 → 404 REVIEW_SESSION_NOT_FOUND

    # v0.37.4：以实际 items 数作为 total。图片被清理（其会话成员行同步删除）后，
    # 会话行上的 total_count 可能领先于真实队列，导致尾部出现"有 hasNext 但取不到图"的空页。
    total = int(session.execute(
        select(func.count()).select_from(ImageReviewSessionItem)
        .where(ImageReviewSessionItem.session_id == session_id)
    ).scalar_one())
    offset = (page - 1) * page_size
    items = list(session.execute(
        select(ImageReviewSessionItem, Image)
        .join(Image, Image.id == ImageReviewSessionItem.image_id)
        .where(ImageReviewSessionItem.session_id == session_id)
        .order_by(ImageReviewSessionItem.item_index.asc())
        .limit(page_size).offset(offset)
    ).all())

    return {
        "items": [
            {
                "index": item.item_index,
                "seen": item.seen,
                "image": _image_summary(image),
            }
            for item, image in items
        ],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


def _image_summary(image: Image) -> dict[str, Any]:
    """MobileImageSummary DTO：不下发 DataRoot/绝对路径/DB 路径/workflow 路径。"""
    iid = image.id
    return {
        "image_id": iid,
        "width": image.width,
        "height": image.height,
        "created_at": image.created_at,
        "updated_at": image.updated_at,
        "status": image.status,
        "is_favorite": bool(image.favorite),
        "kind": image.kind,
        "job_id": image.job_id,
        "seed": image.seed,
        "thumbnail_url": f"/mobile/images/{iid}/thumbnail",
        "preview_url": f"/mobile/images/{iid}/preview",
        "original_url": f"/mobile/images/{iid}/original",
    }


# ---- decision ----


def apply_decision(
    session: Session,
    session_id: str,
    *,
    item_index: int | None = None,
    image_id: str | None = None,
    action: str | None = None,
    favorite: bool | None = None,
    expected_status: str | None = None,
    expected_updated_at: str | None = None,
) -> dict[str, Any]:
    """同事务应用一次审核决策；失败全 rollback。

    - action: KEEP→KEEP / REJECT→REJECT / RESET→NEW；
    - favorite: true→is_favorite=true（审核状态独立）/ false→取消收藏；
    - expected_status / expected_updated_at: 乐观锁，不一致 → 409 REVIEW_CONFLICT。
    """
    if action is not None and action not in DECISION_ACTIONS:
        raise ValidationError(f"非法 action: {action}", code="DECISION_ACTION_INVALID")

    row = _must_get_session(session, session_id)

    item: ImageReviewSessionItem | None = None
    if item_index is not None:
        item = session.execute(
            select(ImageReviewSessionItem).where(
                ImageReviewSessionItem.session_id == session_id,
                ImageReviewSessionItem.item_index == item_index,
            )
        ).scalars().first()
    elif image_id is not None:
        item = session.execute(
            select(ImageReviewSessionItem).where(
                ImageReviewSessionItem.session_id == session_id,
                ImageReviewSessionItem.image_id == image_id,
            )
        ).scalars().first()
    if item is None:
        raise ReviewItemNotFound()

    image = session.get(Image, item.image_id)
    if image is None:
        raise ImageNotFound()

    # 乐观锁：调用方若传了期望值，则与当前权威状态比对
    if expected_status is not None and image.status != expected_status:
        session.rollback()
        raise ReviewConflict(details={  # type: ignore[call-arg]
            "image": _image_summary(image),
            "current_status": image.status,
            "current_updated_at": image.updated_at,
        })
    if expected_updated_at is not None and image.updated_at != expected_updated_at:
        session.rollback()
        raise ReviewConflict(details={  # type: ignore[call-arg]
            "image": _image_summary(image),
            "current_status": image.status,
            "current_updated_at": image.updated_at,
        })

    now = utc_now_iso()
    action_status = {"KEEP": "KEEP", "REJECT": "REJECT", "RESET": "NEW"}.get(action or "")
    # 1) 审核 / 收藏统一走 image_service.apply_review_fields（Desktop 与 Mobile 同源）
    image_service.apply_review_fields(image, status=action_status, favorite=favorite)
    # 2) 会话 seen 语义
    if action in ("KEEP", "REJECT"):
        item.seen = True
    elif action == "RESET":
        item.seen = False
    if favorite is not None:
        item.seen = True
    # 3) W3.0 事件与状态在同一事务
    image_event_service.record_review_change(
        session, image,
        review_changed=action_status is not None,
        favorite_changed=favorite is not None,
    )

    # 3) 重算会话 seen_count（基于 items 的 seen 标志）
    seen_count = int(session.execute(
        select(func.count()).select_from(ImageReviewSessionItem)
        .where(ImageReviewSessionItem.session_id == session_id,
               ImageReviewSessionItem.seen.is_(True))
    ).scalar_one())
    row.seen_count = seen_count
    row.updated_at = now

    session.commit()
    session.refresh(image)
    session.refresh(row)
    return {
        "session": _summary(row).to_dict(),
        "item_index": item.item_index,
        "image": _image_summary(image),
    }


def update_position(session: Session, session_id: str, item_index: int) -> SessionSummary:
    """记录当前浏览位置（断点续看），不改变 seen。"""
    row = _must_get_session(session, session_id)
    if item_index < 0 or item_index >= row.total_count:
        raise ValidationError("item_index 越界", code="POSITION_OUT_OF_RANGE")
    row.current_index = item_index
    row.updated_at = utc_now_iso()
    session.commit()
    session.refresh(row)
    return _summary(row)


def complete_session(session: Session, session_id: str) -> dict[str, Any]:
    """标记会话完成；仍有 seen=false 则不强完成，返回 remaining_count。"""
    row = _must_get_session(session, session_id)
    if row.status == "COMPLETED":
        return {**_summary(row).to_dict(), "completed": True,
                "remaining_count": _remaining_count(session, session_id)}
    remaining = _remaining_count(session, session_id)
    summary = _summary(row).to_dict()
    if remaining > 0:
        return {**summary, "completed": False, "remaining_count": remaining}
    row.status = "COMPLETED"
    row.ended_reason = "COMPLETED"
    row.updated_at = utc_now_iso()
    session.commit()
    session.refresh(row)
    return {**_summary(row).to_dict(), "completed": True, "remaining_count": 0}


def _remaining_count(session: Session, session_id: str) -> int:
    return int(session.execute(
        select(func.count()).select_from(ImageReviewSessionItem)
        .where(ImageReviewSessionItem.session_id == session_id,
               ImageReviewSessionItem.seen.is_(False))
    ).scalar_one())


def abandon_session(session: Session, session_id: str) -> dict[str, Any]:
    """显式放弃 ACTIVE 会话：标 COMPLETED + ended_reason=ABANDONED，保留 items 不删除。"""
    row = _must_get_session(session, session_id)
    remaining = _remaining_count(session, session_id)
    if row.status != "ACTIVE":
        return {**_summary(row).to_dict(), "abandoned": False, "remaining_count": remaining}
    row.status = "COMPLETED"
    row.ended_reason = "ABANDONED"
    row.updated_at = utc_now_iso()
    session.commit()
    session.refresh(row)
    return {**_summary(row).to_dict(), "abandoned": True, "remaining_count": remaining}


def count_new_since_session(
    session: Session, session_id: str,
) -> dict[str, Any]:
    """真实 DB 查询：当前 filter 下 NEW 且不在该会话冻结队列里的图片数量。

    用于审核模式里“另外有 N 张新图待审核”——排除当前 session 成员，不按
    created_at 粗略推断，也不把正在看的冻结队列算成新图。
    """
    row = _must_get_session(session, session_id)
    f = _resolve_filter(json.loads(row.filter_json or "{}"))
    ids = session.execute(
        _freeze_query(f, exclude_session_id=session_id)
    ).scalars().all()
    return {
        "session_id": session_id,
        "count": len(ids),
        "filter": {k: v for k, v in f.items() if k != "mode" and k != "exclude_session_id"},
    }
