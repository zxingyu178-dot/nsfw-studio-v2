"""图库文本搜索的统一口径：提示词库 / Job 提示词快照 / 导入文件名。

桌面图库与手机桥共用同一实现，避免两端搜索命中的图片不一致。

性能约定（2026-11-28）：
- 不再把 Job 归属与导入归属拼成整表 UNION 后再过滤：那样会对全部图片展开
  JSON 并物化中间结果；
- 调用方传入 session 时，先解析命中的 Prompt ID 并用字面量 IN 查询，让
  `jobs.source_prompt_id` / 导入图提示词的表达式索引真正生效；Prompt 命中
  超过 500 个时回退子查询，避免 SQL 变量膨胀；
- 导入图首个提示词走 `prompts[0]` 直接提取（历史 3460 张导入图均最多一个），
  多提示词导入仍保留 `json_each` 回退，保证口径不丢。
"""
from __future__ import annotations

from sqlalchemy import and_, func, or_, select, true

from app.models import Image, Job, Prompt, PromptVersion

# 字面量 Prompt ID 上限：超过后回退子查询，避免 SQLite 变量数限制。
MAX_LITERAL_PROMPTS = 500


def _resolve_prompt_ids(session, matching_prompts) -> list[str] | None:
    """把命中提示词解析成字面量 ID 列表；没有 session / 太多时返回 None 走子查询。"""
    if session is None:
        return None
    ids = list(session.scalars(matching_prompts.limit(MAX_LITERAL_PROMPTS + 1)).all())
    return ids if len(ids) <= MAX_LITERAL_PROMPTS else None


def _has_multi_prompt_imports(session) -> bool:
    """是否存在含多个提示词的导入图；通常为空，走 0026 的部分索引（O(1)）。"""
    if session is None:
        return True
    return session.scalar(
        select(Image.id).where(
            Image.source == "import",
            func.json_array_length(func.json_extract(Image.metadata_json, "$.v1_output.prompts")) > 1,
        ).limit(1),
    ) is not None


def apply_image_search(statement, search: str, session=None):
    """把文本搜索条件叠加到 select(Image) 或按 Image 聚合的查询上。

    命中范围与手机图库一致：
    - 导入文件名；
    - Prompt 名称与任意 PromptVersion 的正/负提示词；
    - 生成 Job 的正/负提示词快照。

    提示词命中后的图片归属：
    - Job 快照 ``workbench.source_prompt_id`` 命中（含历史任务）；
    - V1 导入元数据 ``v1_output.prompts[].prompt_id`` 命中（只扫描导入图）。
    """
    term = search.strip()
    if not term:
        return statement
    version_prompt_ids = select(PromptVersion.prompt_id).where(or_(
        PromptVersion.positive_prompt.contains(term, autoescape=True),
        PromptVersion.negative_prompt.contains(term, autoescape=True),
    ))
    matching_prompts = select(Prompt.id).where(or_(
        Prompt.name.contains(term, autoescape=True),
        Prompt.id.in_(version_prompt_ids),
    ))
    matching_jobs = select(Job.id).where(or_(
        Job.positive_prompt_snapshot.contains(term, autoescape=True),
        Job.negative_prompt_snapshot.contains(term, autoescape=True),
    ))

    prompt_ids = _resolve_prompt_ids(session, matching_prompts)
    # 没有任何提示词命中：提示词归属分支可整体跳过，避免 15.8k Job JSON 扫描。
    if prompt_ids == []:
        return statement.where(or_(
            Image.imported_filename.contains(term, autoescape=True),
            Image.job_id.in_(matching_jobs),
        ))

    prompt_ref = prompt_ids if prompt_ids is not None else matching_prompts
    linked_jobs = select(Job.id).where(
        func.json_extract(Job.workbench_snapshot_json, "$.source_prompt_id").in_(prompt_ref),
    )

    if prompt_ids is not None:
        # 导入图首个提示词直接提取；多提示词导入（罕见）保留 json_each 回退。
        first_prompt = func.json_extract(Image.metadata_json, "$.v1_output.prompts[0].prompt_id")
        if _has_multi_prompt_imports(session):
            imported_condition = or_(
                and_(Image.source == "import", first_prompt.in_(prompt_ref)),
                Image.id.in_(_multi_prompt_import_links(prompt_ids)),
            )
        else:
            imported_condition = and_(Image.source == "import", first_prompt.in_(prompt_ref))
    else:
        imported_prompt = func.json_each(
            Image.metadata_json, "$.v1_output.prompts",
        ).table_valued("key", "value").alias("imported_prompt")
        imported_links = (
            select(Image.id)
            .select_from(Image)
            .join(imported_prompt, true())
            .where(
                Image.source == "import",
                func.json_extract(imported_prompt.c.value, "$.prompt_id").in_(prompt_ref),
            )
            .distinct()
        )
        imported_condition = Image.id.in_(imported_links)

    return statement.where(or_(
        Image.imported_filename.contains(term, autoescape=True),
        Image.job_id.in_(matching_jobs),
        Image.job_id.in_(linked_jobs),
        imported_condition,
    ))


def _multi_prompt_import_links(prompt_ids: list[str]):
    """只对含多个提示词的导入图展开 json_each；当前数据通常为空。"""
    imported_prompt = func.json_each(
        Image.metadata_json, "$.v1_output.prompts",
    ).table_valued("key", "value").alias("imported_prompt")
    return (
        select(Image.id)
        .select_from(Image)
        .join(imported_prompt, true())
        .where(
            Image.source == "import",
            func.json_array_length(func.json_extract(Image.metadata_json, "$.v1_output.prompts")) > 1,
            func.json_extract(imported_prompt.c.value, "$.prompt_id").in_(prompt_ids),
        )
        .distinct()
    )
