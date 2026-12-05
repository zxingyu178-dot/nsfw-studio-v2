"""Isolated filter API. Mount behind a same-origin proxy with access/body logging off.

Production supplies a trusted session resolver and a service running as the only
account allowed to access the libraries. Studio does not import this module.
The adapter's receive operation stores an inbox item only. It must not call
the manual filter, generation service, or legacy submission endpoints.
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import logging
from typing import Literal, Protocol
from uuid import UUID, uuid4

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException


Role = Literal["submitter", "operator"]
Library = Literal["age", "characters"]
ReceiptStatus = Literal["received", "processing", "needs_correction", "processed"]
audit = logging.getLogger("filter.audit")


@dataclass(frozen=True)
class Principal:
    subject: str
    role: Role


class Receipt(BaseModel):
    request_id: UUID
    status: ReceiptStatus
    updated_at: AwareDatetime


@dataclass(frozen=True)
class OwnedReceipt:
    owner: str
    receipt: Receipt


class FilterService(Protocol):
    def receive(self, owner: str, text: str) -> Receipt: ...
    def get_receipt(self, request_id: UUID) -> OwnedReceipt | None: ...
    def manual_filter(self, text: str) -> str: ...
    def lookup(self, library: Library, query: str) -> list[str]: ...


class TextInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1)


class LookupInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: str = Field(min_length=1)


def create_filter_app(
    resolve_session: Callable[[Request], Principal | None] | None = None,
    service: FilterService | None = None,
) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    prefix = "/api/filter"

    @app.middleware("http")
    async def private_response(request: Request, call_next):
        request_id = str(uuid4())
        try:
            origin = request.headers.get("origin")
            if request.method == "POST" and origin and origin != f"{request.url.scheme}://{request.url.netloc}":
                response = JSONResponse({"detail": "来源不允许"}, status_code=403)
            elif request.method == "POST" and request.headers.get("content-type", "").partition(";")[0].lower() != "application/json":
                response = JSONResponse({"detail": "需要 JSON 请求"}, status_code=415)
            else:
                response = await call_next(request)
        except Exception:
            # Adapter exceptions may contain submitted text or library data.
            response = JSONResponse({"detail": "过滤服务暂不可用"}, status_code=503)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Request-ID"] = request_id
        audit.info(json.dumps({"request_id": request_id, "status": response.status_code,
                               "time": datetime.now(timezone.utc).isoformat()}))
        return response

    @app.exception_handler(StarletteHTTPException)
    async def safe_http_error(_request, error):
        # A remote identity provider or adapter can include private details in HTTPException.
        messages = {401: "需要登录", 403: "无权访问", 404: "未找到", 405: "方法不允许",
                    422: "请求格式无效", 503: "过滤服务暂不可用"}
        status = error.status_code if error.status_code in messages else 503
        return JSONResponse({"detail": messages[status]}, status_code=status)

    @app.exception_handler(RequestValidationError)
    async def invalid_input(_request, _error):
        return JSONResponse({"detail": "请求格式无效"}, status_code=422)

    def identity(request: Request) -> Principal:
        if resolve_session is None or service is None:
            raise HTTPException(503, "过滤服务未接通")
        principal = resolve_session(request)
        if principal is None or not principal.subject:
            raise HTTPException(401, "需要登录")
        if principal.role not in ("submitter", "operator"):
            raise HTTPException(403, "无权访问")
        return principal

    def require(role: Role):
        def authorize(principal: Principal = Depends(identity)) -> Principal:
            if principal.role != role:
                raise HTTPException(403, "无权访问")
            return principal
        return authorize

    submitter = Depends(require("submitter"))
    operator = Depends(require("operator"))

    @app.get(prefix + "/session")
    def session(principal: Principal = Depends(identity)):
        return {"role": principal.role}

    @app.post(prefix + "/submissions", status_code=201, response_model=Receipt)
    def submit(body: TextInput, principal: Principal = submitter):
        return service.receive(principal.subject, body.text)

    @app.get(prefix + "/receipts/{request_id}", response_model=Receipt)
    def receipt(request_id: UUID, principal: Principal = submitter):
        entry = service.get_receipt(request_id)
        if entry is None or entry.owner != principal.subject:
            raise HTTPException(404, "未找到回执")
        return entry.receipt

    @app.post(prefix + "/operator/filter")
    def manual_filter(body: TextInput, _principal: Principal = operator):
        return {"result": service.manual_filter(body.text)}

    @app.post(prefix + "/operator/libraries/{library}")
    def lookup(library: Library, body: LookupInput, _principal: Principal = operator):
        return {"items": service.lookup(library, body.query)}

    return app
