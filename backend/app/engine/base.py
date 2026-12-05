"""EngineAdapter 接口规范（Phase 0.1 收口）。

流水线（Pipeline → WorkflowModule → EngineAdapter → 具体引擎）中，
**唯一允许调用具体引擎的位置**。未来 ``ComfyUIAdapter`` 等实现放在
``engine/adapters/``，通过 configs 选择，新增适配器不修改核心代码。
本阶段仍然不创建任何具体适配器。
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Mapping


@dataclass(frozen=True)
class EngineStatus:
    """引擎健康状态。"""

    online: bool
    detail: str = ""
    engine_name: str = ""
    engine_version: str = ""


@dataclass(frozen=True)
class EngineBindingRef:
    """引擎任务要使用的 provider binding 身份（Phase 3 §0.2；Phase 4 Task1 增加 binding_hash）。

    绑定属于**每次请求**，不属于 Adapter 实例——同一个 Adapter 可以交替执行
    basic_generate/v1、img2img/v1、reference_generate/v1 而不需要多套 Adapter。
    执行指纹 = workflow_hash（workflow.json）+ binding_hash（binding.yaml，覆盖
    inputs/defaults/save_image_node/save_image_prefix 等一切执行相关配置）。
    """

    module_id: str
    module_version: str = "v1"
    provider: str = "unbound"
    binding_version: str = "v1"
    workflow_hash: str | None = None
    binding_hash: str | None = None


@dataclass(frozen=True)
class EngineJobRequest:
    """引擎无关的生成请求：由 WorkflowModule 从 WorkflowInput 转换而来。"""

    binding: EngineBindingRef
    parameters: Mapping[str, Any] = field(default_factory=dict)
    metadata: Mapping[str, Any] = field(default_factory=dict)

    @property
    def job_type(self) -> str:
        """兼容性别名：等同 binding.module_id（旧代码/测试仍可用）。"""
        return self.binding.module_id


@dataclass(frozen=True)
class EngineJobStatus:
    """引擎侧任务状态（含进度能力：引擎不支持时 progress 为 None）。

    v0.15 真实采样 Step：
    - ``step`` / ``max_step`` 表示采样型工作流当前/总步数（如 ComfyUI KSampler 17/30）；
    - 仅在引擎明确报告时有值；非采样阶段（如图片保存、后处理）必须为 None，
      上层据此显示"处理中…"，**绝不允许伪造 Step**；
    - 任务成功/失败进入终态时 step/max_step 必须清空，避免 UI 停在 25/25。
    - ``progress`` 仍为 0.0~1.0 归一化进度（step 存在时 = step/max_step）。
    """

    state: str  # queued | running | succeeded | failed | canceled | unknown
    progress: float | None = None  # 0.0 ~ 1.0
    message: str = ""
    stage: str = ""
    error_type: str = ""  # 失败时的分类（规范 §三十五）；空则由 Worker 按消息归类
    step: int | None = None  # v0.15：采样当前步数（仅采样阶段有值）
    max_step: int | None = None  # v0.15：采样总步数（仅采样阶段有值）


@dataclass(frozen=True)
class EngineOutputFile:
    """引擎产出的单个输出文件（数据在内存中，由 Worker 负责导入 DataRoot）。"""

    filename: str
    data: bytes


class EngineError(Exception):
    """引擎侧错误（带分类，Phase 2 规范 §三十五）。"""

    def __init__(self, error_type: str, message: str, *, transient: bool = False) -> None:
        super().__init__(message)
        self.error_type = error_type
        self.message = message
        self.transient = transient  # 仅瞬态网络错误允许自动重试（规范 §三十六）


class EngineAdapter(ABC):
    """生成引擎适配器接口。上层（workers / services）只依赖本接口。"""

    name: str = "base"
    version: str = "0.0.0"

    @abstractmethod
    async def health(self) -> EngineStatus:
        """探测引擎是否可用。"""

    @abstractmethod
    async def submit_job(self, request: EngineJobRequest) -> str:
        """提交生成任务，返回 engine_job_id。"""

    @abstractmethod
    async def get_job_status(self, engine_job_id: str) -> EngineJobStatus:
        """查询引擎侧任务状态与进度。"""

    @abstractmethod
    async def get_job_outputs(self, engine_job_id: str) -> list[EngineOutputFile]:
        """任务成功后取回输出文件（规范 §三十三：导入 DataRoot，不直接引用引擎目录）。"""

    @abstractmethod
    async def cancel_job(self, engine_job_id: str) -> bool:
        """取消引擎侧任务（仅在安全支持时实现；返回是否已请求）。"""

    async def upload_input_image(self, *, image_id: str, file_name: str, data: bytes) -> str:
        """输入图片资产契约（Phase 4 Task4）：把待处理图片上传到引擎侧，返回引擎侧引用名。

        处理型模块（img2img / reference / inpaint 及未来处理模块）统一通过本方法上传输入图片，
        禁止再依赖 ``getattr(engine, "upload_image")`` 之类的 duck typing。
        默认实现明确拒绝（ENGINE_INPUT_UNSUPPORTED）——不支持输入图片的 Adapter 无需覆写；
        支持处理型模块的 Adapter（ComfyUI / Mock）必须覆写。
        """
        raise EngineError(
            "ENGINE_INPUT_UNSUPPORTED",
            f"{self.name} 引擎不支持输入图片（upload_input_image）",
        )
