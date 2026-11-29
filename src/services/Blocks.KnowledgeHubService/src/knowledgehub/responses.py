import logging
from typing import Any, Generic, TypeVar

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy.exc import DBAPIError, OperationalError
from starlette.exceptions import HTTPException as StarletteHTTPException

T = TypeVar("T")

logger = logging.getLogger("knowledgehub.database")


class ApiResponse(BaseModel, Generic[T]):
    Success: bool
    StatusCode: int
    Data: T | None = None
    Message: str | None = None


def success_response(data: Any = None, message: str | None = None) -> JSONResponse:
    payload = {
        "Success": True,
        "StatusCode": 200,
        "Data": data,
        "Message": message,
    }
    return JSONResponse(content=payload, status_code=200)


def error_response(status_code: int, message: str) -> JSONResponse:
    payload = {
        "Success": False,
        "StatusCode": status_code,
        "Data": None,
        "Message": message,
    }
    return JSONResponse(content=payload, status_code=200)


def setup_exception_handlers(app: FastAPI) -> None:
    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(
        request: Request, exc: RequestValidationError
    ):
        return error_response(400, "Dữ liệu yêu cầu không hợp lệ")

    @app.exception_handler(StarletteHTTPException)
    async def http_exception_handler(request: Request, exc: StarletteHTTPException):
        msg = "Yêu cầu không hợp lệ"
        if exc.status_code == 404:
            msg = "Không tìm thấy tài nguyên"
        elif exc.status_code == 405:
            msg = "Phương thức không được hỗ trợ"
        elif isinstance(exc.detail, str) and exc.detail:
            msg = exc.detail
        return error_response(exc.status_code, msg)

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(
        request: Request, exc: Exception
    ) -> JSONResponse:
        payload = {
            "Success": False,
            "StatusCode": 500,
            "Data": None,
            "Message": "Đã xảy ra lỗi hệ thống",
        }
        return JSONResponse(content=payload, status_code=500)

    @app.exception_handler(OperationalError)
    @app.exception_handler(DBAPIError)
    async def db_connnection_exception_handler(
        request: Request, exc: Exception
    ) -> JSONResponse:
        # DBAPIError also covers ProgrammingError/IntegrityError (missing table,
        # missing GRANT, constraint). Log the driver error class and SQLSTATE
        # only; never the statement or bound parameters.
        orig = getattr(exc, "orig", None)
        cause = getattr(orig, "__cause__", None)
        logger.error(
            "Database error on %s %s: %s (driver=%s, sqlstate=%s)",
            request.method,
            request.url.path,
            type(exc).__name__,
            type(cause or orig).__name__ if orig is not None else None,
            getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None),
        )
        return error_response(503, "Dịch vụ cơ sở dữ liệu tạm thời không khả dụng")
