"""Image 模型（Phase 2C，规范 §四十一-§四十三）。

- file_path 为 DataRoot 相对路径（images/originals/<id>/...），禁止绝对路径；
- kind：original（Phase 2 实际产生）/ upscaled / processed（预留）；
- review_status：UNREVIEWED / KEPT / REJECTED；favorite 独立。
"""
from __future__ import annotations

from sqlalchemy import ForeignKey, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.core.timeutil import utc_now_iso
from app.database.base import Base

IMAGE_KINDS = ("original", "upscaled", "processed")
REVIEW_STATUSES = ("UNREVIEWED", "KEPT", "REJECTED")
# Phase 0.11 新审核体系（images.status）：
# NEW 未审核（默认）；KEEP 普通保留；FAVORITE 精品（用于素材/封面/Reference）；
# REJECT 淘汰（不立即删除，进入废片清理）；ARCHIVED 长期保存
IMAGE_STATUSES = ("NEW", "KEEP", "FAVORITE", "REJECT", "ARCHIVED")
# comfyui / mock：真实引擎产物；engine：非 comfyui/mock 的未来引擎产物（不允许错标成 import）；
# import：仅表示外部导入（Phase 7 Task8）
IMAGE_SOURCES = ("comfyui", "mock", "import", "engine")


class Image(Base):
    __tablename__ = "images"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    job_id: Mapped[str | None] = mapped_column(ForeignKey("jobs.id"), nullable=True)
    job_item_id: Mapped[str | None] = mapped_column(ForeignKey("job_items.id"), nullable=True)
    parent_image_id: Mapped[str | None] = mapped_column(ForeignKey("images.id"), nullable=True)
    kind: Mapped[str] = mapped_column(String(16), nullable=False, default="original")
    file_path: Mapped[str] = mapped_column(Text, nullable=False)  # DataRoot 相对路径
    width: Mapped[int] = mapped_column(nullable=False)
    height: Mapped[int] = mapped_column(nullable=False)
    seed: Mapped[int | None] = mapped_column(nullable=True)
    review_status: Mapped[str] = mapped_column(String(16), nullable=False, default="UNREVIEWED")
    favorite: Mapped[bool] = mapped_column(nullable=False, default=False)
    source: Mapped[str] = mapped_column(String(32), nullable=False)
    # Phase 5：外部导入文件哈希（去重）与原始文件名（仅导入来源有值）
    sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    imported_filename: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Phase 0.11 新审核体系（0016）；旧 review_status 列保留兼容
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="NEW", index=True)
    reviewed_at: Mapped[str | None] = mapped_column(String(32), nullable=True)
    review_note: Mapped[str] = mapped_column(Text, nullable=False, default="")
    metadata_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
    created_at: Mapped[str] = mapped_column(String(32), nullable=False, default=utc_now_iso)
    updated_at: Mapped[str] = mapped_column(String(32), nullable=False, default=utc_now_iso, onupdate=utc_now_iso)
