"""The worker's service token: get it from SystemService, cache it, refresh it.

Why the worker needs its own token: a Processing Job runs long after the
uploading user's JWT has expired, and the worker must never store user JWTs.
SystemService issues a short-lived token from the worker's client credentials.
"""

import asyncio
import logging
import time
from typing import Protocol

import grpc

from knowledgehub.config import WorkerSettings
from knowledgehub.rpc import system_pb2, system_pb2_grpc

logger = logging.getLogger("knowledgehub.worker.service_token")

REFRESH_MARGIN_SECONDS = 60.0
ISSUE_TIMEOUT_SECONDS = 5.0


class Clock(Protocol):
    def monotonic(self) -> float: ...
    def time(self) -> float: ...


class WorkerError(Exception):
    """A failure the worker records as `last_error_code` (T7 build on this)."""

    code = "UNEXPECTED_ERROR"
    retryable = True


class TokenUnavailableError(WorkerError):
    code = "TOKEN_UNAVAILABLE"


class WorkerAuthFailedError(WorkerError):
    # Why still retryable: wrong credentials are a configuration problem an
    # operator can fix (rotate the secret) without the job being lost
    code = "WORKER_AUTH_FAILED"


class ServiceTokenProvider:
    def __init__(
        self,
        settings: WorkerSettings,
        stub: system_pb2_grpc.SystemProtoStub,
        clock: Clock = time,
    ):
        self._settings = settings
        self._stub = stub
        # Why the `time` module works as the default: it has both monotonic()
        # and time(), the two methods the Clock protocol asks for.
        self._clock = clock
        self._token: str | None = None
        # Monotonic time after which the cached token must be refreshed.
        self._refresh_at = 0.0
        # Why a lock: without it, five callers arriving while the token is
        # expired would each send their own RPC.
        self._lock = asyncio.Lock()

    async def get_token(self) -> str:
        if self._is_fresh():
            return self._token
        async with self._lock:
            # Why check again: while we waited for the lock, the caller holding
            # it may already have refreshed the token.
            if self._is_fresh():
                return self._token
            await self._refresh()
            return self._token

    def _is_fresh(self) -> bool:
        return self._token is not None and self._clock.monotonic() < self._refresh_at

    async def _refresh(self) -> None:
        # Why forget the old token first: if the refresh fails, the next call
        # must try again, never fall back to a token we decided was too old.
        self._token = None
        request = system_pb2.IssueServiceTokenRequest(
            client_id=self._settings.worker_client_id,
            client_secret=self._settings.worker_client_secret.get_secret_value(),
        )
        try:
            response = await self._stub.IssueServiceToken(
                request, timeout=ISSUE_TIMEOUT_SECONDS
            )
        except asyncio.CancelledError:
            # A stop request: let it through unchanged.
            raise
        except grpc.RpcError as error:
            code = error.code()
            # Why `from None` below: the gRPC error's details come from the
            # server; dropping them keeps them out of tracebacks and logs.
            # Log only the status name: never the request (it holds the secret).
            logger.warning("service token request failed: %s", code.name)
            if code in (
                grpc.StatusCode.UNAUTHENTICATED,
                grpc.StatusCode.PERMISSION_DENIED,
            ):
                raise WorkerAuthFailedError(
                    "SystemService rejected the worker credentials"
                ) from None

            # Why every other code is "unavailable", never "allowed": a failure
            # must not widen access, it only makes the job try again later.
            raise TokenUnavailableError(
                "SystemService could not issue a token"
            ) from None

        # Why read time() only here: expires_at is a Unix time, so it is compared
        # with the wall clock exactly once, to get the lifetime left. From then on
        # the deadline lives on the monotonic clock, which never jumps.
        lifetime = response.expires_at_unix_seconds - self._clock.time()
        if not response.access_token or lifetime <= 0:
            raise TokenUnavailableError("SystemService returned an unusable token")

        self._token = response.access_token
        self._refresh_at = self._clock.monotonic() + lifetime - REFRESH_MARGIN_SECONDS
        logger.info("service token refreshed, valid for %d s", int(lifetime))
