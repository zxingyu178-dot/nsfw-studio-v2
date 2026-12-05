"""极简迁移框架（Phase 0 规范 §十；Phase 0.1 收口失败恢复语义）。

设计：
- 迁移在代码中声明（单一事实源），按 ``migration_id`` 升序执行；
- ``applied_migration_ids()`` **只把 status='applied' 视为已完成**；
  status='failed' 的记录下次启动仍按"未完成"处理，不得静默跳过；
- 重试成功前先清除同一 migration_id 的历史 failed 记录，避免主键冲突；
- 失败时记录 ``failed`` 并抛出，阻止带伤启动；
- Phase 4：statement 可以是 SQL 字符串或 callable（数据回填等需要程序逻辑的迁移）；
- Phase 1 若复杂度上升，可平滑替换为 Alembic（见 docs/DATABASE_PLAN.md）。
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.engine import Connection, Engine

from app.database.mobile_event_repair import ensure_mobile_events_w41
from app.database.mobile_v2_compat import ensure_mobile_event_log_tables, migrate_mobile_v2_compat


@dataclass(frozen=True)
class Migration:
    migration_id: str
    version: str
    description: str
    # 每条 statement 为 SQL 字符串，或接收 Connection 的 callable（同一事务内执行）
    statements: tuple[str | Callable[[Connection], None], ...]


def _backfill_stage_status(job_status: str, item_statuses: list[str]) -> str:
    """旧 Job 状态 → Stage 状态映射（Phase 4 Task0）。

    - 终态 / RUNNING / INTERRUPTED 一一对应（RUNNING 由下次启动恢复转 INTERRUPTED）；
    - PAUSED：已开始过的 Stage 保持 RUNNING（与在线暂停语义一致），未开始为 QUEUED；
    - QUEUED / 未知：QUEUED。
    """
    if job_status in ("COMPLETED", "FAILED", "CANCELLED", "INTERRUPTED", "RUNNING"):
        return job_status
    if job_status == "PAUSED":
        started = any(status != "QUEUED" for status in item_statuses)
        return "RUNNING" if started else "QUEUED"
    return "QUEUED"


def _backfill_pipeline_stages(conn: Connection) -> None:
    """0008：为已执行过 0007、但没有 Stage 的历史 Job 回填 Stage0 + StageItem（Phase 4 Task0）。

    规则（合同 Task 0）：
    - 只处理 ``jobs WHERE NOT EXISTS job_stages``；**不改变历史 Job 本身状态**；
    - Stage 身份优先继承 job 列（module_id/module_version/provider/binding_version/workflow_hash）；
    - StageItem 状态直接映射自 JobItem（旧 RUNNING 保留，由启动恢复流程转 INTERRUPTED）；
    - output_image_id = JobItem.image_id；input_image_id 保持 NULL（v0.3.x 无输入图片语义）；
    - total_count = requested_count，completed_count = 已完成数量。
    """
    from app.core.ids import JOB_STAGE, JOB_STAGE_ITEM, new_id

    jobs = conn.execute(text(
        "SELECT id, status, requested_count, module_id, module_version, provider, binding_version, "
        "workflow_hash, created_at, updated_at, finished_at FROM jobs "
        "WHERE NOT EXISTS (SELECT 1 FROM job_stages WHERE job_stages.job_id = jobs.id)"
    )).mappings().all()

    for job in jobs:
        items = conn.execute(text(
            "SELECT id, item_index, status, engine_job_id, progress, image_id, error_type, error_message, "
            "retry_count, created_at, started_at, finished_at, updated_at FROM job_items "
            "WHERE job_id = :job_id ORDER BY item_index"
        ), {"job_id": job["id"]}).mappings().all()

        completed_count = sum(1 for item in items if item["status"] == "COMPLETED")
        stage_status = _backfill_stage_status(
            str(job["status"]), [str(item["status"]) for item in items]
        )
        stage_id = new_id(JOB_STAGE)
        started_at = next((item["started_at"] for item in items if item["started_at"]), None)
        conn.execute(text(
            "INSERT INTO job_stages (id, job_id, stage_index, module_id, module_version, provider, "
            "binding_version, workflow_hash, status, total_count, completed_count, config_json, "
            "created_at, started_at, finished_at, updated_at) "
            "VALUES (:id, :job_id, 0, :module_id, :module_version, :provider, :binding_version, "
            ":workflow_hash, :status, :total_count, :completed_count, '{}', "
            ":created_at, :started_at, :finished_at, :updated_at)"
        ), {
            "id": stage_id,
            "job_id": job["id"],
            "module_id": job["module_id"] or "basic_generate",
            "module_version": job["module_version"] or "v1",
            "provider": job["provider"],
            "binding_version": job["binding_version"],
            "workflow_hash": job["workflow_hash"],
            "status": stage_status,
            "total_count": job["requested_count"],
            "completed_count": completed_count,
            "created_at": job["created_at"],
            "started_at": started_at,
            "finished_at": job["finished_at"],
            "updated_at": job["updated_at"],
        })
        for item in items:
            conn.execute(text(
                "INSERT INTO job_stage_items (id, job_stage_id, job_item_id, item_index, input_image_id, "
                "output_image_id, status, engine_job_id, progress, error_type, error_message, retry_count, "
                "created_at, started_at, finished_at, updated_at) "
                "VALUES (:id, :job_stage_id, :job_item_id, :item_index, NULL, :output_image_id, "
                ":status, :engine_job_id, :progress, :error_type, :error_message, :retry_count, "
                ":created_at, :started_at, :finished_at, :updated_at)"
            ), {
                "id": new_id(JOB_STAGE_ITEM),
                "job_stage_id": stage_id,
                "job_item_id": item["id"],
                "item_index": item["item_index"],
                "output_image_id": item["image_id"],
                "status": item["status"],
                "engine_job_id": item["engine_job_id"],
                "progress": item["progress"],
                "error_type": item["error_type"],
                "error_message": item["error_message"],
                "retry_count": item["retry_count"],
                "created_at": item["created_at"],
                "started_at": item["started_at"],
                "finished_at": item["finished_at"],
                "updated_at": item["updated_at"],
            })


MIGRATIONS: tuple[Migration, ...] = (
    Migration(
        migration_id="0001_initial_schema",
        version="0.1.0",
        description="创建 system_info 基础表",
        statements=(
            """
            CREATE TABLE IF NOT EXISTS system_info (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                version      TEXT    NOT NULL,
                created_time TEXT    NOT NULL,
                updated_time TEXT    NOT NULL
            )
            """,
        ),
    ),
    Migration(
        migration_id="0002_prompt",
        version="0.2.0",
        description="Phase 1：prompts / prompt_versions（版本不可变，软删除）",
        statements=(
            """
            CREATE TABLE prompts (
                id                 TEXT PRIMARY KEY,
                name               TEXT    NOT NULL,
                current_version_id TEXT,
                favorite           INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
                archived           INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
                created_at         TEXT    NOT NULL,
                updated_at         TEXT    NOT NULL
            )
            """,
            """
            CREATE TABLE prompt_versions (
                id               TEXT PRIMARY KEY,
                prompt_id        TEXT NOT NULL REFERENCES prompts(id),
                version_no       INTEGER NOT NULL,
                mode             TEXT NOT NULL CHECK (mode IN ('structured', 'full')),
                positive_prompt  TEXT NOT NULL DEFAULT '',
                negative_prompt  TEXT NOT NULL DEFAULT '',
                structured_json  TEXT NOT NULL DEFAULT '{}',
                created_at       TEXT NOT NULL,
                UNIQUE (prompt_id, version_no)
            )
            """,
            "CREATE INDEX idx_prompt_versions_prompt ON prompt_versions(prompt_id)",
            "CREATE INDEX idx_prompts_archived ON prompts(archived)",
        ),
    ),
    Migration(
        migration_id="0003_asset",
        version="0.2.0",
        description="Phase 1：assets / asset_versions（四类素材，版本不可变，软删除）",
        statements=(
            """
            CREATE TABLE assets (
                id                 TEXT PRIMARY KEY,
                type               TEXT NOT NULL CHECK (type IN ('face', 'clothing', 'pose', 'scene')),
                name               TEXT NOT NULL,
                current_version_id TEXT,
                favorite           INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
                archived           INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
                source_image_id    TEXT,
                created_at         TEXT NOT NULL,
                updated_at         TEXT NOT NULL
            )
            """,
            """
            CREATE TABLE asset_versions (
                id                    TEXT PRIMARY KEY,
                asset_id              TEXT NOT NULL REFERENCES assets(id),
                version_no            INTEGER NOT NULL,
                prompt_text           TEXT NOT NULL DEFAULT '',
                notes                 TEXT NOT NULL DEFAULT '',
                preview_path          TEXT,
                reference_images_json TEXT NOT NULL DEFAULT '[]',
                tags_json             TEXT NOT NULL DEFAULT '[]',
                created_at            TEXT NOT NULL,
                UNIQUE (asset_id, version_no)
            )
            """,
            "CREATE INDEX idx_asset_versions_asset ON asset_versions(asset_id)",
            "CREATE INDEX idx_assets_type ON assets(type)",
            "CREATE INDEX idx_assets_archived ON assets(archived)",
        ),
    ),
    Migration(
        migration_id="0004_recipe",
        version="0.2.0",
        description="Phase 1：recipes / recipe_versions / recipe_asset_snapshots（工作台快照）",
        statements=(
            """
            CREATE TABLE recipes (
                id                 TEXT PRIMARY KEY,
                name               TEXT NOT NULL,
                current_version_id TEXT,
                favorite           INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
                archived           INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
                cover_image_id     TEXT,
                created_at         TEXT NOT NULL,
                updated_at         TEXT NOT NULL
            )
            """,
            """
            CREATE TABLE recipe_versions (
                id                        TEXT PRIMARY KEY,
                recipe_id                 TEXT NOT NULL REFERENCES recipes(id),
                version_no                INTEGER NOT NULL,
                prompt_mode               TEXT NOT NULL CHECK (prompt_mode IN ('structured', 'full')),
                positive_prompt_snapshot  TEXT NOT NULL DEFAULT '',
                negative_prompt_snapshot  TEXT NOT NULL DEFAULT '',
                structured_prompt_snapshot TEXT NOT NULL DEFAULT '{}',
                source_prompt_id          TEXT REFERENCES prompts(id),
                source_prompt_version_id  TEXT REFERENCES prompt_versions(id),
                generation_settings_json  TEXT NOT NULL,
                workflow_snapshot_json    TEXT NOT NULL DEFAULT '{"modules":[]}',
                default_count             INTEGER NOT NULL DEFAULT 1 CHECK (default_count >= 1),
                created_at                TEXT NOT NULL,
                UNIQUE (recipe_id, version_no)
            )
            """,
            """
            CREATE TABLE recipe_asset_snapshots (
                id                    TEXT PRIMARY KEY,
                recipe_version_id     TEXT NOT NULL REFERENCES recipe_versions(id),
                slot                  TEXT NOT NULL CHECK (slot IN ('face', 'clothing', 'pose', 'scene')),
                asset_id              TEXT NOT NULL REFERENCES assets(id),
                asset_version_id      TEXT NOT NULL REFERENCES asset_versions(id),
                asset_name_snapshot   TEXT NOT NULL,
                prompt_snapshot       TEXT NOT NULL DEFAULT '',
                preview_path_snapshot TEXT,
                created_at            TEXT NOT NULL,
                UNIQUE (recipe_version_id, slot)
            )
            """,
            "CREATE INDEX idx_recipe_versions_recipe ON recipe_versions(recipe_id)",
            "CREATE INDEX idx_recipe_asset_snapshots_version ON recipe_asset_snapshots(recipe_version_id)",
            "CREATE INDEX idx_recipes_archived ON recipes(archived)",
        ),
    ),
    Migration(
        migration_id="0005_job",
        version="0.3.0",
        description="Phase 2A：jobs / job_items / job_events（单队列执行核心）",
        statements=(
            """
            CREATE TABLE jobs (
                id                         TEXT PRIMARY KEY,
                source                     TEXT NOT NULL CHECK (source IN ('web', 'resume', 'agent', 'doubao')),
                client_request_id          TEXT,
                status                     TEXT NOT NULL CHECK (status IN
                    ('QUEUED', 'RUNNING', 'PAUSED', 'INTERRUPTED', 'COMPLETED', 'FAILED', 'CANCELLED')),
                prompt_mode                TEXT NOT NULL CHECK (prompt_mode IN ('structured', 'full')),
                positive_prompt_snapshot   TEXT NOT NULL DEFAULT '',
                negative_prompt_snapshot   TEXT NOT NULL DEFAULT '',
                structured_prompt_snapshot TEXT NOT NULL DEFAULT '{}',
                workbench_snapshot_json    TEXT NOT NULL,
                generation_settings_json   TEXT NOT NULL,
                workflow_snapshot_json     TEXT NOT NULL DEFAULT '{"modules":[]}',
                module_id                  TEXT,
                module_version             TEXT,
                provider                   TEXT,
                binding_version            TEXT,
                workflow_hash              TEXT,
                requested_count            INTEGER NOT NULL CHECK (requested_count >= 1),
                completed_count            INTEGER NOT NULL DEFAULT 0,
                queue_position             INTEGER,
                priority                   INTEGER NOT NULL DEFAULT 0 CHECK (priority IN (0, 1)),
                resume_of_job_id           TEXT REFERENCES jobs(id),
                pause_requested            INTEGER NOT NULL DEFAULT 0 CHECK (pause_requested IN (0, 1)),
                cancel_requested           INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
                error_type                 TEXT,
                error_message              TEXT,
                created_at                 TEXT NOT NULL,
                started_at                 TEXT,
                finished_at                TEXT,
                updated_at                 TEXT NOT NULL
            )
            """,
            "CREATE UNIQUE INDEX uq_jobs_client_request ON jobs(source, client_request_id) "
            "WHERE client_request_id IS NOT NULL",
            "CREATE INDEX idx_jobs_status ON jobs(status)",
            """
            CREATE TABLE job_items (
                id            TEXT PRIMARY KEY,
                job_id        TEXT NOT NULL REFERENCES jobs(id),
                item_index    INTEGER NOT NULL,
                status        TEXT NOT NULL CHECK (status IN
                    ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED')),
                seed          INTEGER,
                engine_job_id TEXT,
                current_stage TEXT,
                progress      REAL,
                image_id      TEXT,
                error_type    TEXT,
                error_message TEXT,
                retry_count   INTEGER NOT NULL DEFAULT 0,
                created_at    TEXT NOT NULL,
                started_at    TEXT,
                finished_at   TEXT,
                updated_at    TEXT NOT NULL,
                UNIQUE (job_id, item_index)
            )
            """,
            "CREATE INDEX idx_job_items_job ON job_items(job_id)",
            "CREATE INDEX idx_job_items_status ON job_items(status)",
            """
            CREATE TABLE job_events (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                job_id       TEXT NOT NULL REFERENCES jobs(id),
                job_item_id  TEXT,
                event_type   TEXT NOT NULL,
                payload_json TEXT NOT NULL DEFAULT '{}',
                created_at   TEXT NOT NULL
            )
            """,
            "CREATE INDEX idx_job_events_job ON job_events(job_id)",
        ),
    ),
    Migration(
        migration_id="0006_image",
        version="0.3.0",
        description="Phase 2C：images（图库正式资产；文件在 DataRoot/images/originals）",
        statements=(
            """
            CREATE TABLE images (
                id               TEXT PRIMARY KEY,
                job_id           TEXT REFERENCES jobs(id),
                job_item_id      TEXT REFERENCES job_items(id),
                parent_image_id  TEXT REFERENCES images(id),
                kind             TEXT NOT NULL CHECK (kind IN ('original', 'upscaled', 'processed')),
                file_path        TEXT NOT NULL,
                width            INTEGER NOT NULL CHECK (width > 0),
                height           INTEGER NOT NULL CHECK (height > 0),
                seed             INTEGER,
                review_status    TEXT NOT NULL DEFAULT 'UNREVIEWED'
                                 CHECK (review_status IN ('UNREVIEWED', 'KEPT', 'REJECTED')),
                favorite         INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
                source           TEXT NOT NULL,
                metadata_json    TEXT NOT NULL DEFAULT '{}',
                created_at       TEXT NOT NULL,
                updated_at       TEXT NOT NULL
            )
            """,
            "CREATE INDEX idx_images_job ON images(job_id)",
            "CREATE INDEX idx_images_review ON images(review_status)",
            "CREATE INDEX idx_images_created ON images(created_at)",
        ),
    ),
    Migration(
        migration_id="0007_pipeline_stage",
        version="0.4.0",
        description="Phase 3：job_stages / job_stage_items + jobs.job_kind（多阶段管线）",
        statements=(
            "ALTER TABLE jobs ADD COLUMN job_kind TEXT NOT NULL DEFAULT 'generate'",
            """
            CREATE TABLE job_stages (
                id               TEXT PRIMARY KEY,
                job_id           TEXT NOT NULL REFERENCES jobs(id),
                stage_index      INTEGER NOT NULL,
                module_id        TEXT NOT NULL,
                module_version   TEXT NOT NULL,
                provider         TEXT,
                binding_version  TEXT,
                workflow_hash    TEXT,
                status           TEXT NOT NULL DEFAULT 'QUEUED'
                                 CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED','INTERRUPTED')),
                total_count      INTEGER NOT NULL DEFAULT 0,
                completed_count  INTEGER NOT NULL DEFAULT 0,
                config_json      TEXT NOT NULL DEFAULT '{}',
                created_at       TEXT NOT NULL,
                started_at       TEXT,
                finished_at      TEXT,
                updated_at       TEXT NOT NULL
            )
            """,
            "CREATE UNIQUE INDEX uq_job_stages_index ON job_stages(job_id, stage_index)",
            """
            CREATE TABLE job_stage_items (
                id               TEXT PRIMARY KEY,
                job_stage_id     TEXT NOT NULL REFERENCES job_stages(id),
                job_item_id      TEXT NOT NULL REFERENCES job_items(id),
                item_index       INTEGER NOT NULL,
                input_image_id   TEXT,
                output_image_id  TEXT,
                status           TEXT NOT NULL DEFAULT 'QUEUED'
                                 CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED','INTERRUPTED')),
                engine_job_id    TEXT,
                progress         REAL,
                error_type       TEXT,
                error_message    TEXT,
                retry_count      INTEGER NOT NULL DEFAULT 0,
                created_at       TEXT NOT NULL,
                started_at       TEXT,
                finished_at      TEXT,
                updated_at       TEXT NOT NULL
            )
            """,
            "CREATE INDEX idx_stage_items_stage ON job_stage_items(job_stage_id)",
            "CREATE INDEX idx_stage_items_item ON job_stage_items(job_item_id)",
        ),
    ),
    Migration(
        migration_id="0008_pipeline_backfill",
        version="0.5.0",
        description="Phase 4：为已执行过 0007 但没有 Stage 的历史 Job 回填 Stage0/StageItem",
        statements=(
            _backfill_pipeline_stages,
        ),
    ),
    Migration(
        migration_id="0009_execution_fingerprint",
        version="0.5.0",
        description="Phase 4：jobs/job_stages.binding_hash + job_stage_items.seed（执行指纹完整化）",
        statements=(
            # Task 1：binding_hash 与 workflow_hash 并列，完整覆盖 workflow.json + binding.yaml
            "ALTER TABLE jobs ADD COLUMN binding_hash TEXT",
            "ALTER TABLE job_stages ADD COLUMN binding_hash TEXT",
            # Task 3：StageItem 自己的真实 Seed（uses_seed=false 的 Stage 为 NULL）
            "ALTER TABLE job_stage_items ADD COLUMN seed INTEGER",
            # 历史数据修正 1：回填 StageItem.seed（仅 basic_generate Stage——upscale Stage 不使用 seed，
            # 旧版写入 JobItem 的随机数从未被高清模型使用，禁止冒领）
            """
            UPDATE job_stage_items SET seed = (
                SELECT ji.seed FROM job_items ji WHERE ji.id = job_stage_items.job_item_id
            )
            WHERE seed IS NULL
              AND job_stage_id IN (SELECT id FROM job_stages WHERE module_id = 'basic_generate')
              AND EXISTS (
                SELECT 1 FROM job_items ji
                WHERE ji.id = job_stage_items.job_item_id AND ji.seed IS NOT NULL
              )
            """,
            # 历史数据修正 2：upscale Stage 输出的高清图不得携带"假 Seed"（从未被高清模型使用）
            """
            UPDATE images SET seed = NULL
            WHERE seed IS NOT NULL AND id IN (
                SELECT si.output_image_id FROM job_stage_items si
                JOIN job_stages st ON st.id = si.job_stage_id
                WHERE st.module_id = 'upscale' AND si.output_image_id IS NOT NULL
            )
            """,
            # 历史数据修正 3：upscale-only（process）Job 的 JobItem.seed 同样为假 Seed → 清空
            """
            UPDATE job_items SET seed = NULL
            WHERE seed IS NOT NULL
              AND job_id IN (SELECT DISTINCT job_id FROM job_stages WHERE module_id = 'upscale')
              AND job_id NOT IN (SELECT DISTINCT job_id FROM job_stages WHERE module_id = 'basic_generate')
            """,
        ),
    ),
    Migration(
        migration_id="0010_image_inputs",
        version="0.6.0",
        description=(
            "Phase 5：images.sha256/imported_filename（导入去重）+ "
            "recipe_versions.input_images_json（输入图快照）+ asset_reference_images（Face Asset 参考图关系表）"
        ),
        statements=(
            # 外部导入图片来源哈希（Task6：禁止只按文件名去重）
            "ALTER TABLE images ADD COLUMN sha256 TEXT",
            "ALTER TABLE images ADD COLUMN imported_filename TEXT",
            "CREATE INDEX idx_images_sha256 ON images(sha256)",
            # RecipeVersion 输入图快照（Task9：image_id + file hash + role；旧版本为空数组）
            "ALTER TABLE recipe_versions ADD COLUMN input_images_json TEXT NOT NULL DEFAULT '[]'",
            # Face Asset Reference Image 正式关系表（Task12/13：不再把复杂关系长期塞 JSON）
            """
            CREATE TABLE asset_reference_images (
                id               TEXT PRIMARY KEY,
                asset_version_id TEXT NOT NULL REFERENCES asset_versions(id),
                image_id         TEXT NOT NULL REFERENCES images(id),
                role             TEXT NOT NULL,
                sort_order       INTEGER NOT NULL DEFAULT 0,
                created_at       TEXT NOT NULL,
                UNIQUE (asset_version_id, role, sort_order)
            )
            """,
            "CREATE INDEX idx_asset_reference_images_version ON asset_reference_images(asset_version_id)",
            "CREATE INDEX idx_asset_reference_images_image ON asset_reference_images(image_id)",
        ),
    ),
    Migration(
        migration_id="0011_image_import_dedup_unique",
        version="0.7.0",
        description=(
            "Phase 5.1 Task9：images(sha256) 部分唯一索引（source='import'）兜底并发导入竞态"
        ),
        statements=(
            # 防御性去重：唯一索引创建前，把历史重复导入行的 sha256 置空
            # （保留最早一行；不改文件、不删数据——重复行的图片本体仍可正常使用）
            """
            UPDATE images SET sha256 = NULL
            WHERE source = 'import' AND sha256 IS NOT NULL
              AND rowid NOT IN (
                  SELECT MIN(rowid) FROM images
                  WHERE source = 'import' AND sha256 IS NOT NULL
                  GROUP BY sha256
              )
            """,
            # 部分唯一索引：只约束外部导入且非空 hash 的行（引擎生成图 sha256 可为 NULL）
            "CREATE UNIQUE INDEX uq_images_import_sha256 "
            "ON images(sha256) WHERE source = 'import' AND sha256 IS NOT NULL",
        ),
    ),
    Migration(
        migration_id="0012_stage_item_reuse_trace",
        version="0.9.0",
        description=(
            "Phase 7 Task0：job_stage_items.reused_from_stage_item_id"
            "（Stage-aware Resume 溯源：复用自父 Job 的哪个 StageItem）"
        ),
        statements=(
            "ALTER TABLE job_stage_items ADD COLUMN reused_from_stage_item_id TEXT",
        ),
    ),
    Migration(
        migration_id="0013_client_request_fingerprint",
        version="0.9.0",
        description=(
            "Phase 7 Task7：jobs.client_request_fingerprint"
            "（幂等键冲突判定：相同 key + 不同 payload → IDEMPOTENCY_KEY_CONFLICT）"
        ),
        statements=(
            "ALTER TABLE jobs ADD COLUMN client_request_fingerprint TEXT",
        ),
    ),
    Migration(
        migration_id="0014_prompt_preview_image",
        version="1.0.0",
        description="Daily Use：prompts.preview_image_id（封面预览图，属元数据，不产生版本）",
        statements=("ALTER TABLE prompts ADD COLUMN preview_image_id TEXT",),
    ),
    Migration(
        migration_id="0015_image_variant_system",
        version="1.1.0",
        description=(
            "Phase 0.11：image_variants（同一 Image 的 original/thumbnail/未来4K 等都作为 variant；"
            "不污染 images 表）。第一版做 thumbnail，预留 preview/upscaled/processed"
        ),
        statements=(
            """
            CREATE TABLE image_variants (
                id            TEXT PRIMARY KEY,
                image_id      TEXT NOT NULL REFERENCES images(id),
                variant_type  TEXT NOT NULL
                              CHECK (variant_type IN ('thumbnail', 'preview', 'upscaled', 'processed')),
                path          TEXT NOT NULL,
                width         INTEGER,
                height        INTEGER,
                format        TEXT,
                created_at    TEXT NOT NULL
            )
            """,
            "CREATE INDEX idx_image_variants_image ON image_variants(image_id)",
            # 每张 Image 至多一个 thumbnail；其它 variant_type 允许多个（部分唯一索引）
            "CREATE UNIQUE INDEX uq_image_variants_thumbnail "
            "ON image_variants(image_id) WHERE variant_type = 'thumbnail'",
        ),
    ),
    Migration(
        migration_id="0016_image_review_status",
        version="1.1.0",
        description=(
            "Phase 0.11：images.status / reviewed_at / review_note（新审核体系 "
            "NEW/KEEP/FAVORITE/REJECT/ARCHIVED），并从旧 review_status 回填，避免语义丢失"
        ),
        statements=(
            """
            ALTER TABLE images ADD COLUMN status TEXT NOT NULL DEFAULT 'NEW'
            CHECK (status IN ('NEW', 'KEEP', 'FAVORITE', 'REJECT', 'ARCHIVED'))
            """,
            "ALTER TABLE images ADD COLUMN reviewed_at TEXT",
            "ALTER TABLE images ADD COLUMN review_note TEXT NOT NULL DEFAULT ''",
            "CREATE INDEX idx_images_new_status ON images(status)",
            # 旧审核状态 → 新 status 回填（旧列保留不删，避免破坏既有代码）
            "UPDATE images SET status = 'KEEP' WHERE review_status = 'KEPT'",
            "UPDATE images SET status = 'REJECT' WHERE review_status = 'REJECTED'",
        ),
    ),
    Migration(
        migration_id="0017_image_review_semantics",
        version="1.2.0",
        description=(
            "Phase 0.11.1：审核状态语义归一——favorite 恢复为独立 bool，与审核状态解耦；"
            "FAVORITE 不再作为应用层写入的 status（DB CHECK 保留 FAVORITE 兼容历史，不从 CHECK 删除）。"
            "status='FAVORITE' → 'KEEP' 且 favorite=1；历史 favorite=1 AND status='NEW' → 'KEEP'"
            "（已收藏不应仍待审核）；归一后旧 review_status 与新 status 对齐、reviewed_at 对非 NEW 置位"
        ),
        statements=(
            # 1) FAVORITE 行 → KEEP，并保证 favorite=1（旧代码进 FAVORITE 时 favorite 可能未同步）
            "UPDATE images SET status = 'KEEP', favorite = 1 WHERE status = 'FAVORITE'",
            # 2) 历史 favorite=1 AND status='NEW' → KEEP（已收藏不应仍待审核），favorite 保持 1
            "UPDATE images SET status = 'KEEP' WHERE favorite = 1 AND status = 'NEW'",
            # 3) 归一后旧 review_status 与新 status 对齐（KEEP/ARCHIVED→KEPT、REJECT→REJECTED、NEW→UNREVIEWED）
            "UPDATE images SET review_status = 'KEPT' WHERE status IN ('KEEP', 'ARCHIVED')",
            "UPDATE images SET review_status = 'REJECTED' WHERE status = 'REJECT'",
            "UPDATE images SET review_status = 'UNREVIEWED' WHERE status = 'NEW'",
            # 4) reviewed_at：非 NEW 置位（历史可能为 NULL，用 created_at 确定性回填）；NEW 清空
            "UPDATE images SET reviewed_at = created_at WHERE status != 'NEW' AND reviewed_at IS NULL",
            "UPDATE images SET reviewed_at = NULL WHERE status = 'NEW'",
        ),
    ),
    Migration(
        migration_id="0018_mobile_review_bridge",
        version="0.13.0",
        description=(
            "Phase 0.13：Mobile Review Bridge——移动审核设备/配对码/冻结审核会话/会话条目。"
            "device 只存 token SHA-256（绝不存 Bearer 明文）；配对码 6 位数字、一次性、"
            "10 分钟过期、成功即失效且只存 hash；会话创建时冻结符合 filter 的 image_id 顺序。"
        ),
        statements=(
            """
            CREATE TABLE mobile_review_devices (
                id             TEXT PRIMARY KEY,
                installation_id TEXT    NOT NULL,
                name           TEXT    NOT NULL DEFAULT '',
                token_hash     TEXT    NOT NULL,
                paired_at      TEXT    NOT NULL,
                last_seen_at   TEXT,
                revoked        INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
                UNIQUE (installation_id)
            )
            """,
            "CREATE UNIQUE INDEX uq_mobile_devices_token ON mobile_review_devices(token_hash) "
            "WHERE revoked = 0",
            "CREATE INDEX idx_mobile_devices_install ON mobile_review_devices(installation_id)",
            """
            CREATE TABLE mobile_review_pairing_codes (
                id            TEXT PRIMARY KEY,
                code_hash     TEXT    NOT NULL,
                expires_at    TEXT    NOT NULL,
                used          INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
                created_at    TEXT    NOT NULL
            )
            """,
            "CREATE INDEX idx_mobile_pairing_used ON mobile_review_pairing_codes(used)",
            """
            CREATE TABLE mobile_review_sessions (
                id            TEXT PRIMARY KEY,
                filter_json   TEXT    NOT NULL DEFAULT '{}',
                total_count   INTEGER NOT NULL DEFAULT 0,
                seen_count    INTEGER NOT NULL DEFAULT 0,
                status        TEXT    NOT NULL DEFAULT 'ACTIVE'
                              CHECK (status IN ('ACTIVE', 'COMPLETED')),
                current_index INTEGER NOT NULL DEFAULT 0,
                created_at    TEXT    NOT NULL,
                updated_at    TEXT    NOT NULL
            )
            """,
            "CREATE INDEX idx_mobile_sessions_status ON mobile_review_sessions(status)",
            """
            CREATE TABLE mobile_review_session_items (
                id            TEXT PRIMARY KEY,
                session_id    TEXT    NOT NULL REFERENCES mobile_review_sessions(id),
                item_index    INTEGER NOT NULL,
                image_id      TEXT    NOT NULL REFERENCES images(id),
                seen          INTEGER NOT NULL DEFAULT 0 CHECK (seen IN (0, 1)),
                UNIQUE (session_id, item_index),
                UNIQUE (session_id, image_id)
            )
            """,
            "CREATE INDEX idx_mobile_session_items_session ON mobile_review_session_items(session_id)",
            "CREATE INDEX idx_mobile_session_items_image ON mobile_review_session_items(image_id)",
        ),
    ),
    Migration(
        migration_id="0019_prompt_scoring",
        version="0.17.3",
        description="Phase 0.17.3：提示词人工评分与手动保留、候选、淘汰状态",
        statements=(
            """
            CREATE TABLE prompt_evaluations (
                id TEXT PRIMARY KEY,
                prompt_id TEXT NOT NULL REFERENCES prompts(id),
                prompt_version_id TEXT REFERENCES prompt_versions(id),
                overall_score INTEGER NOT NULL CHECK (overall_score BETWEEN 1 AND 5),
                dimension_scores_json TEXT NOT NULL DEFAULT '{}',
                source TEXT NOT NULL DEFAULT 'user',
                notes TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            )
            """,
            "CREATE INDEX idx_prompt_evaluations_prompt_id ON prompt_evaluations(prompt_id)",
            "CREATE INDEX idx_prompt_evaluations_created_at ON prompt_evaluations(created_at)",
            "ALTER TABLE prompts ADD COLUMN status TEXT NOT NULL DEFAULT 'candidate' "
            "CHECK (status IN ('keep', 'candidate', 'eliminated'))",
            "ALTER TABLE prompts ADD COLUMN status_reason TEXT NOT NULL DEFAULT ''",
        ),
    ),
    Migration(
        migration_id="0020_review_session_end_reason",
        version="0.37.0",
        description=(
            "v0.37：审核会话增加结束原因（COMPLETED / ABANDONED / EMPTY）。"
            "status 仍只保留 ACTIVE / COMPLETED 两值，手机端契约不变；"
            "放弃会话 = COMPLETED + ended_reason=ABANDONED，0 张会话 = COMPLETED + EMPTY。"
        ),
        statements=(
            "ALTER TABLE mobile_review_sessions ADD COLUMN ended_reason TEXT",
        ),
    ),
    Migration(
        migration_id="0021_mobile_event_log_mutations",
        version="1.3.0",
        description=(
            "W3.0：mobile_image_events（全局单调 seq 的图片事件日志，不依赖 images 外键，"
            "删除图片后事件仍可读）+ mobile_mutation_receipts（设备级幂等回执唯一约束）。"
            "W3.1：callable 守卫，识别参考分支的同名旧结构，不在 0022 归一前重复建表。"
        ),
        statements=(ensure_mobile_event_log_tables,),
    ),
    Migration(
        migration_id="0022_mobile_v2_compat",
        version="1.3.1",
        description=(
            "W3.1：两套 0021 结构归一——旧分支事件保 seq 转换、历史图片补首同步事件、"
            "旧 mobile_write_receipts 合并到主干回执、移除 images 触发器（唯一事件机制 = 服务显式写入）、"
            "建立 mobile_image_seen。幂等可重试，不删除图片/Job/Prompt/评分/设备。"
        ),
        statements=(migrate_mobile_v2_compat,),
    ),
    Migration(
        migration_id="0023_mobile_event_legacy_repair",
        version="1.4.0",
        description=(
            "W4.1：mobile_image_events 旧结构兼容修复——识别 legacy event 列/缺 event_id/event_type，"
            "重建主干结构，保留全部事件行与 seq，保留索引与唯一约束；已修复库安全跳过。"
            "不修改 0021/0022，不删除任何事件。"
        ),
        statements=(ensure_mobile_events_w41,),
    ),
    Migration(
        migration_id="0024_job_series",
        version="1.5.0",
        description=(
            "图库系列维度：jobs 增加 series 列（可空，自由文本），用于按创作系列"
            "（如「末世后宫」）筛选图库；不改任何既有列/索引，不删除数据。"
        ),
        statements=(
            "ALTER TABLE jobs ADD COLUMN series TEXT",
            "ALTER TABLE jobs ADD COLUMN series_ref TEXT",
        ),
    ),
    Migration(
        migration_id="0025_search_indexes",
        version="1.5.1",
        description=(
            "图库搜索/提示词归属索引：为 Job 快照中的 source_prompt_id、"
            "source_prompt_version_id 与导入图首个 v1_output 提示词建立表达式索引；"
            "只新增索引，不改数据。"
        ),
        statements=(
            "CREATE INDEX IF NOT EXISTS idx_jobs_source_prompt "
            "ON jobs(json_extract(workbench_snapshot_json, '$.source_prompt_id'))",
            "CREATE INDEX IF NOT EXISTS idx_jobs_source_prompt_version "
            "ON jobs(json_extract(workbench_snapshot_json, '$.source_prompt_version_id'))",
            "CREATE INDEX IF NOT EXISTS idx_images_import_prompt "
            "ON images(json_extract(metadata_json, '$.v1_output.prompts[0].prompt_id')) "
            "WHERE source = 'import'",
        ),
    ),
    Migration(
        migration_id="0026_search_multi_prompt_index",
        version="1.5.2",
        description=(
            "导入图多提示词回退索引：只为含多个 v1_output 提示词的导入图建索引，"
            "搜索时可先 O(1) 判断是否需要展开 json_each；通常为空。"
        ),
        statements=(
            "CREATE INDEX IF NOT EXISTS idx_images_import_multi_prompt "
            "ON images(json_array_length(json_extract(metadata_json, '$.v1_output.prompts'))) "
            "WHERE source = 'import' "
            "AND json_array_length(json_extract(metadata_json, '$.v1_output.prompts')) > 1",
        ),
    ),
)


def applied_migration_ids(engine: Engine) -> set[str]:
    """返回已成功完成的迁移 ID 集合（只认 status='applied'）。"""
    with engine.connect() as conn:
        rows = conn.execute(
            text("SELECT migration_id FROM migration WHERE status = 'applied'")
        ).fetchall()
    return {row[0] for row in rows}


def _record(engine: Engine, migration: Migration, status: str) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT OR REPLACE INTO migration (migration_id, version, time, status) "
                "VALUES (:mid, :ver, :time, :status)"
            ),
            {
                "mid": migration.migration_id,
                "ver": migration.version,
                "time": datetime.now().isoformat(timespec="seconds"),
                "status": status,
            },
        )


def apply_pending_migrations(engine: Engine) -> list[Migration]:
    """应用全部待执行迁移，返回本次新应用的迁移列表。失败时记录 failed 并抛出。"""
    done = applied_migration_ids(engine)
    applied_now: list[Migration] = []

    for migration in sorted(MIGRATIONS, key=lambda item: item.migration_id):
        if migration.migration_id in done:
            continue
        try:
            with engine.begin() as conn:
                # SQLite 在写事务中做 DDL / 复杂排序时可能申请临时文件；统一走内存，
                # 避免受限环境（无可用 temp 目录）出现 "unable to open database file"。
                conn.execute(text("PRAGMA temp_store=MEMORY"))
                # 清除该迁移的历史 failed 记录，避免重试成功时主键冲突
                conn.execute(
                    text("DELETE FROM migration WHERE migration_id = :mid"),
                    {"mid": migration.migration_id},
                )
                for statement in migration.statements:
                    if callable(statement):
                        statement(conn)  # 数据回填等程序化迁移（同一事务）
                    else:
                        conn.execute(text(statement))
                conn.execute(
                    text(
                        "INSERT INTO migration (migration_id, version, time, status) "
                        "VALUES (:mid, :ver, :time, 'applied')"
                    ),
                    {
                        "mid": migration.migration_id,
                        "ver": migration.version,
                        "time": datetime.now().isoformat(timespec="seconds"),
                    },
                )
        except Exception:
            _record(engine, migration, "failed")
            raise
        applied_now.append(migration)

    return applied_now
