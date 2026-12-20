"""P04 T4 (#11) red tests: the worker's service token provider.

Public boundary only: `ServiceTokenProvider.get_token()` with a fake
SystemService stub and a fake clock, plus the error classes it raises.

Agreed interface (`knowledgehub.worker.service_token`):
- `WorkerError(Exception)` with `.code: str` and `.retryable: bool` (T7 reuses it).
- `TokenUnavailableError(WorkerError)`: code `TOKEN_UNAVAILABLE`, retryable.
- `WorkerAuthFailedError(WorkerError)`: code `WORKER_AUTH_FAILED`, retryable
  (spec #6 error table: retried, logged as a configuration problem).
- `ServiceTokenProvider(settings, stub, clock=time)`: `clock` has `.monotonic()`
  and `.time()`; the default is the `time` module. `.time()` is read once when a
  token arrives, to turn `expires_at_unix_seconds` into the time left; the refresh
  deadline is kept on the monotonic clock.
- `async get_token() -> str`: calls `IssueServiceToken` with the client ID, the
  client secret and a timeout; caches the token; refreshes it when less than 60 s
  of lifetime is left; concurrent callers share one RPC (asyncio.Lock).
- UNAUTHENTICATED / PERMISSION_DENIED -> `WORKER_AUTH_FAILED`; any other gRPC
  code, an empty token or an already expired token -> `TOKEN_UNAVAILABLE`.
  Failures are not cached. `CancelledError` propagates unwrapped. The token and
  the client secret never appear in logs or in error text.
- Building the gRPC channel is T5's job: the provider receives a ready stub.
"""

import asyncio
import io
import logging
import math
import unittest

import grpc
from pydantic import SecretStr

from knowledgehub.config import WorkerSettings
from knowledgehub.rpc import system_pb2
from knowledgehub.worker.service_token import (
    ServiceTokenProvider,
    TokenUnavailableError,
    WorkerAuthFailedError,
    WorkerError,
)

CLIENT_ID = "knowledgehub-worker"
CLIENT_SECRET = "t4-client-secret-never-logged"
LIFETIME = 300  # T0: service tokens live 5 minutes.
REFRESH_MARGIN = 60  # Refresh when less than 1 minute is left.
# Wall-clock start: any fixed Unix time works; it is unrelated to monotonic time.
WALL_START = 1_800_000_000.0

# Mỗi test async chạy trong giới hạn này: nếu product code bị treo (vd. chờ
# một lock không bao giờ được nhả) thì test fail thay vì treo cả phiên test.
TEST_TIMEOUT = 5


def worker_settings() -> WorkerSettings:
    # model_construct bỏ qua validation và .env.worker, như trong test T2/T3:
    # test này chỉ cần client ID và secret.
    return WorkerSettings.model_construct(
        worker_client_id=CLIENT_ID,
        worker_client_secret=SecretStr(CLIENT_SECRET),
    )


class FakeClock:
    """Đồng hồ giả: test tự quyết định thời gian trôi bao nhiêu.

    `monotonic()` chỉ tăng khi test gọi `advance`. `time()` là giờ hệ thống
    (wall clock); `jump_wall` mô phỏng giờ máy bị chỉnh (NTP, người dùng đổi giờ)
    mà monotonic không đổi. Code đúng chỉ dựa vào monotonic để biết khi nào refresh.
    """

    def __init__(self):
        self.mono = 1000.0
        self.wall = WALL_START

    def monotonic(self) -> float:
        return self.mono

    def time(self) -> float:
        return self.wall

    def advance(self, seconds: float) -> None:
        self.mono += seconds
        self.wall += seconds

    def jump_wall(self, seconds: float) -> None:
        self.wall += seconds


class FakeRpcError(grpc.RpcError):
    """Lỗi gRPC giả, cùng dạng với prior art trong test_permission.py."""

    def __init__(self, code: grpc.StatusCode, details: str = ""):
        super().__init__()
        self._code = code
        self._details = details

    def code(self) -> grpc.StatusCode:
        return self._code

    def details(self) -> str:
        return self._details


class FakeSystemStub:
    """SystemService giả: ghi lại mọi lời gọi IssueServiceToken.

    - `fail_with`: lỗi sẽ ném ở lần gọi kế tiếp (rồi tự xóa).
    - `gate`: nếu đặt một asyncio.Event, lời gọi đứng chờ cho tới khi test
      `gate.set()`. Nhờ vậy test giữ được nhiều caller "đang refresh cùng lúc".
    - Token trả về có hạn = giờ wall hiện tại + `lifetime`, như SystemService thật.
    """

    def __init__(self, clock: FakeClock):
        self.clock = clock
        self.calls: list[tuple[system_pb2.IssueServiceTokenRequest, float | None]] = []
        self.fail_with: BaseException | None = None
        self.gate: asyncio.Event | None = None
        self.lifetime = LIFETIME
        self.token_override: str | None = None
        self.expires_override: int | None = None

    def token_for(self, n: int) -> str:
        return f"service-token-{n}"

    async def IssueServiceToken(self, request, timeout=None, metadata=None, **kwargs):
        self.calls.append((request, timeout))
        n = len(self.calls)
        if self.gate is not None:
            await self.gate.wait()
        if self.fail_with is not None:
            error, self.fail_with = self.fail_with, None
            raise error
        token = (
            self.token_override
            if self.token_override is not None
            else self.token_for(n)
        )
        expires = (
            self.expires_override
            if self.expires_override is not None
            else int(self.clock.time()) + self.lifetime
        )
        return system_pb2.IssueServiceTokenResponse(
            access_token=token, expires_at_unix_seconds=expires
        )


class ProviderTestCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.stub = FakeSystemStub(self.clock)
        self.provider = ServiceTokenProvider(
            worker_settings(), self.stub, clock=self.clock
        )

    async def get_token(self) -> str:
        return await asyncio.wait_for(self.provider.get_token(), timeout=TEST_TIMEOUT)


class TestCaching(ProviderTestCase):
    async def test_first_call_issues_one_rpc_with_client_credentials_and_deadline(self):
        token = await self.get_token()

        self.assertEqual(token, "service-token-1")
        self.assertEqual(len(self.stub.calls), 1)
        request, timeout = self.stub.calls[0]
        self.assertEqual(request.client_id, CLIENT_ID)
        # SecretStr in ra "**********": cần get_secret_value() để gửi secret thật.
        self.assertEqual(request.client_secret, CLIENT_SECRET)
        self.assertIsNotNone(
            timeout, "IssueServiceToken needs a deadline (timeout=...)"
        )
        self.assertTrue(
            math.isfinite(timeout) and 0 < timeout <= 30,
            f"timeout must be a finite number in (0, 30], got {timeout!r}",
        )

    async def test_calls_before_refresh_point_reuse_the_cached_token(self):
        await self.get_token()

        for _ in range(3):
            self.clock.advance(70)  # 210 s in total: 90 s of lifetime left.
            self.assertEqual(await self.get_token(), "service-token-1")
        self.clock.advance(LIFETIME - REFRESH_MARGIN - 210 - 0.5)  # 60.5 s left.
        self.assertEqual(await self.get_token(), "service-token-1")

        self.assertEqual(
            len(self.stub.calls), 1, "a cached token must not cause an RPC"
        )

    async def test_less_than_one_minute_left_issues_one_new_rpc(self):
        await self.get_token()

        self.clock.advance(LIFETIME - REFRESH_MARGIN + 0.5)  # 59.5 s left.
        self.assertEqual(await self.get_token(), "service-token-2")
        self.assertEqual(await self.get_token(), "service-token-2")

        self.assertEqual(len(self.stub.calls), 2)

    async def test_refresh_follows_the_issued_lifetime_not_a_fixed_five_minutes(self):
        self.stub.lifetime = 120  # SystemService may shorten the lifetime.
        await self.get_token()

        self.clock.advance(120 - REFRESH_MARGIN + 0.5)
        self.assertEqual(await self.get_token(), "service-token-2")


class TestClock(ProviderTestCase):
    async def test_wall_clock_jumping_forward_does_not_force_a_refresh(self):
        await self.get_token()

        # Giờ máy nhảy tới 1 giờ (vd. NTP chỉnh giờ), nhưng thời gian thật chỉ
        # trôi 10 s. Code so expires_at với time() sẽ tưởng token đã hết hạn.
        self.clock.jump_wall(3600)
        self.clock.advance(10)

        self.assertEqual(await self.get_token(), "service-token-1")
        self.assertEqual(
            len(self.stub.calls), 1, "refresh must use the monotonic clock, not time()"
        )

    async def test_wall_clock_jumping_back_does_not_keep_an_old_token(self):
        await self.get_token()

        # Giờ máy lùi 1 giờ: code dựa vào time() sẽ dùng token quá hạn thật.
        self.clock.jump_wall(-3600)
        self.clock.advance(LIFETIME - REFRESH_MARGIN + 0.5)

        self.assertEqual(await self.get_token(), "service-token-2")


class TestConcurrency(ProviderTestCase):
    async def gather_while_rpc_is_held(self, callers: int) -> list[str]:
        # Kỹ thuật "giữ cổng": stub đứng chờ ở gate, nên mọi caller đều đến
        # trong lúc RPC đầu tiên còn đang chạy. Không có lock thì mỗi caller
        # tự gọi một RPC riêng.
        self.stub.gate = asyncio.Event()
        tasks = [asyncio.create_task(self.provider.get_token()) for _ in range(callers)]
        # sleep(0) vài lần: nhường event loop để mọi task chạy tới chỗ chờ.
        for _ in range(5):
            await asyncio.sleep(0)
        self.stub.gate.set()
        return await asyncio.wait_for(asyncio.gather(*tasks), timeout=TEST_TIMEOUT)

    async def test_concurrent_first_callers_share_one_rpc(self):
        tokens = await self.gather_while_rpc_is_held(5)

        self.assertEqual(
            len(self.stub.calls), 1, "concurrent callers need a shared refresh"
        )
        self.assertEqual(tokens, ["service-token-1"] * 5)

    async def test_concurrent_callers_during_a_refresh_share_one_rpc(self):
        await self.get_token()
        self.clock.advance(LIFETIME)  # Fully expired.

        tokens = await self.gather_while_rpc_is_held(5)

        self.assertEqual(
            len(self.stub.calls), 2, "concurrent callers need a shared refresh"
        )
        self.assertEqual(tokens, ["service-token-2"] * 5)


class TestErrors(ProviderTestCase):
    async def assert_raises_code(self, error_type, code: str) -> WorkerError:
        with self.assertRaises(error_type) as ctx:
            await self.get_token()
        error = ctx.exception
        self.assertIsInstance(error, WorkerError)
        self.assertEqual(error.code, code)
        self.assertTrue(error.retryable)
        return error

    async def test_unavailable_and_other_rpc_failures_are_retryable_token_unavailable(
        self,
    ):
        for status in (
            grpc.StatusCode.UNAVAILABLE,
            grpc.StatusCode.DEADLINE_EXCEEDED,
            grpc.StatusCode.INTERNAL,
            grpc.StatusCode.UNKNOWN,
        ):
            with self.subTest(status=status.name):
                self.stub.fail_with = FakeRpcError(status, "boom")
                await self.assert_raises_code(
                    TokenUnavailableError, "TOKEN_UNAVAILABLE"
                )

    async def test_rejected_credentials_are_worker_auth_failed(self):
        for status in (
            grpc.StatusCode.UNAUTHENTICATED,
            grpc.StatusCode.PERMISSION_DENIED,
        ):
            with self.subTest(status=status.name):
                self.stub.fail_with = FakeRpcError(
                    status, "Invalid service credentials"
                )
                await self.assert_raises_code(
                    WorkerAuthFailedError, "WORKER_AUTH_FAILED"
                )

    async def test_empty_token_is_never_returned(self):
        self.stub.token_override = ""
        await self.assert_raises_code(TokenUnavailableError, "TOKEN_UNAVAILABLE")

    async def test_already_expired_token_is_never_returned(self):
        self.stub.expires_override = int(WALL_START) - 1
        await self.assert_raises_code(TokenUnavailableError, "TOKEN_UNAVAILABLE")

    async def test_a_failure_is_not_cached(self):
        self.stub.fail_with = FakeRpcError(grpc.StatusCode.UNAVAILABLE)
        with self.assertRaises(TokenUnavailableError):
            await self.get_token()

        self.assertEqual(await self.get_token(), "service-token-2")
        self.assertEqual(len(self.stub.calls), 2)

    async def test_a_failed_refresh_raises_instead_of_returning_the_old_token(self):
        await self.get_token()
        self.clock.advance(LIFETIME)  # The cached token has expired.
        self.stub.fail_with = FakeRpcError(grpc.StatusCode.UNAVAILABLE)

        with self.assertRaises(TokenUnavailableError):
            await self.get_token()

    async def test_cancellation_propagates_and_releases_the_lock(self):
        self.stub.gate = asyncio.Event()
        task = asyncio.create_task(self.provider.get_token())
        for _ in range(5):
            await asyncio.sleep(0)

        # Hủy task khi RPC đang chạy (như khi worker nhận lệnh dừng). CancelledError
        # phải đi tiếp lên trên; bọc nó thành TokenUnavailableError sẽ làm
        # graceful stop không dừng được.
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=TEST_TIMEOUT)

        # Lock phải được nhả: lời gọi sau vẫn lấy được token (không treo).
        self.stub.gate = None
        self.assertEqual(await self.get_token(), "service-token-2")


class TestSecretsNeverLogged(ProviderTestCase):
    def setUp(self):
        super().setUp()
        # Gắn handler ở root logger, mức DEBUG: bắt mọi dòng log của mọi logger.
        self.stream = io.StringIO()
        self.handler = logging.StreamHandler(self.stream)
        self.handler.setLevel(logging.DEBUG)
        root = logging.getLogger()
        self.previous_level = root.level
        root.addHandler(self.handler)
        root.setLevel(logging.DEBUG)

    def tearDown(self):
        root = logging.getLogger()
        root.removeHandler(self.handler)
        root.setLevel(self.previous_level)

    async def test_token_and_secret_never_appear_in_logs_or_errors(self):
        errors: list[BaseException] = []
        await self.get_token()
        self.clock.advance(LIFETIME)
        await self.get_token()
        for status in (grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.UNAUTHENTICATED):
            self.stub.fail_with = FakeRpcError(status, "details from server")
            self.clock.advance(LIFETIME)
            with self.assertRaises(WorkerError) as ctx:
                await self.get_token()
            errors.append(ctx.exception)

        log_text = self.stream.getvalue()
        error_text = " ".join(f"{e!s} {e!r}" for e in errors)
        for secret in (CLIENT_SECRET, self.stub.token_for(1), self.stub.token_for(2)):
            self.assertNotIn(secret, log_text)
            self.assertNotIn(secret, error_text)


if __name__ == "__main__":
    unittest.main()
