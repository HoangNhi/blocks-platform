"""P04 T2 (#9) red tests: the worker starts and stops gracefully.

Public boundaries only: the settings classes, `run_worker`,
`install_stop_handlers`, and the `python -m knowledgehub.worker` process.
They do not fix how you write the internals.

Agreed interface:
- `knowledgehub.config`: `SharedSettings`, `ApiSettings(SharedSettings)`,
  `WorkerSettings(SharedSettings)`. The worker env file is `.env.worker`
  (override: `KNOWLEDGEHUB_WORKER_ENV_FILE`, the value `none` turns it off).
- `knowledgehub.worker`: `run_worker(settings, stop, tick)`,
  `install_stop_handlers(loop, stop) -> restore`, `main() -> int`.
- Log lines contain "worker started" and "worker stopped".
"""

import asyncio
import math
import os
import queue
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from pydantic import ValidationError

from knowledgehub.config import ApiSettings, SharedSettings, WorkerSettings

SERVICE_ROOT = Path(__file__).resolve().parents[1]
FIXTURE_CA = Path(__file__).resolve().parent / "fixtures" / "test_ca.pem"
CLIENT_SECRET = "SYNTHETIC_WORKER_SECRET_0123456789"
JWT_KEY = "SYNTHETIC_JWT_KEY_MUST_NOT_REACH_WORKER_0123"


def worker_env(ca_file: Path) -> dict[str, str]:
    return {
        "KNOWLEDGEHUB_DATABASE_URL": "postgresql+asyncpg://dev:secret@localhost:5432/knowledgehub",
        "KNOWLEDGEHUB_FILE_GRPC_URL": "https://localhost:7074",
        "KNOWLEDGEHUB_FILE_GRPC_CA_FILE": str(ca_file),
        "KNOWLEDGEHUB_SYSTEM_GRPC_URL": "https://localhost:7073",
        "KNOWLEDGEHUB_SYSTEM_GRPC_CA_FILE": str(ca_file),
        "KNOWLEDGEHUB_WORKER_CLIENT_ID": "knowledgehub-worker",
        "KNOWLEDGEHUB_WORKER_CLIENT_SECRET": CLIENT_SECRET,
    }


class TempCaMixin:
    def make_ca(self) -> Path:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        ca_file = Path(self.temp_dir.name) / "ca.pem"
        ca_file.write_text(FIXTURE_CA.read_text(encoding="utf-8"), encoding="utf-8")
        return ca_file


# --------------------------------------------------------------------------- #
# Settings split
# --------------------------------------------------------------------------- #


class TestSettingsSplit(TempCaMixin, unittest.TestCase):
    def setUp(self):
        self.ca_file = self.make_ca()
        self.env = worker_env(self.ca_file)

    def test_both_settings_inherit_shared_settings(self):
        self.assertTrue(issubclass(ApiSettings, SharedSettings))
        self.assertTrue(issubclass(WorkerSettings, SharedSettings))

    def test_worker_starts_without_jwt_values_and_has_defaults(self):
        with patch.dict(os.environ, self.env, clear=True):
            settings = WorkerSettings(_env_file=None)

        self.assertEqual(settings.worker_client_id, "knowledgehub-worker")
        self.assertEqual(
            settings.worker_client_secret.get_secret_value(), CLIENT_SECRET
        )
        self.assertEqual(settings.system_grpc_url, "https://localhost:7073")
        self.assertEqual(settings.poll_interval_seconds, 2.0)
        self.assertEqual(settings.lease_seconds, 60)
        self.assertEqual(settings.max_attempts, 5)
        for field in ("jwt_key", "jwt_issuer", "jwt_audience"):
            self.assertNotIn(field, WorkerSettings.model_fields)

    def test_worker_secret_never_appears_in_repr(self):
        with patch.dict(os.environ, self.env, clear=True):
            settings = WorkerSettings(_env_file=None)
        self.assertNotIn(CLIENT_SECRET, repr(settings))
        self.assertNotIn(CLIENT_SECRET, str(settings))

    def test_worker_refuses_missing_or_blank_required_values(self):
        def without(key):
            return {k: v for k, v in self.env.items() if k != key}

        cases = {
            "missing_secret": without("KNOWLEDGEHUB_WORKER_CLIENT_SECRET"),
            "blank_secret": {**self.env, "KNOWLEDGEHUB_WORKER_CLIENT_SECRET": "   "},
            "missing_client_id": without("KNOWLEDGEHUB_WORKER_CLIENT_ID"),
            "blank_client_id": {**self.env, "KNOWLEDGEHUB_WORKER_CLIENT_ID": " "},
            "missing_database_url": without("KNOWLEDGEHUB_DATABASE_URL"),
            "missing_system_grpc_url": without("KNOWLEDGEHUB_SYSTEM_GRPC_URL"),
            "http_system_grpc_url": {
                **self.env,
                "KNOWLEDGEHUB_SYSTEM_GRPC_URL": "http://localhost:7073",
            },
            "missing_file_grpc_url": without("KNOWLEDGEHUB_FILE_GRPC_URL"),
        }
        for name, env in cases.items():
            with self.subTest(case=name):
                with patch.dict(os.environ, env, clear=True):
                    with self.assertRaises(ValidationError):
                        WorkerSettings(_env_file=None)

    def test_worker_range_limits(self):
        invalid = {
            "poll_zero": ("KNOWLEDGEHUB_POLL_INTERVAL_SECONDS", "0"),
            "poll_negative": ("KNOWLEDGEHUB_POLL_INTERVAL_SECONDS", "-1"),
            "poll_too_large": ("KNOWLEDGEHUB_POLL_INTERVAL_SECONDS", "60.1"),
            "poll_nan": ("KNOWLEDGEHUB_POLL_INTERVAL_SECONDS", "nan"),
            "poll_inf": ("KNOWLEDGEHUB_POLL_INTERVAL_SECONDS", "inf"),
            "lease_too_short": ("KNOWLEDGEHUB_LEASE_SECONDS", "9"),
            "lease_too_long": ("KNOWLEDGEHUB_LEASE_SECONDS", "601"),
            "attempts_zero": ("KNOWLEDGEHUB_MAX_ATTEMPTS", "0"),
            "attempts_too_many": ("KNOWLEDGEHUB_MAX_ATTEMPTS", "21"),
        }
        for name, (key, value) in invalid.items():
            with self.subTest(case=name):
                with patch.dict(os.environ, {**self.env, key: value}, clear=True):
                    with self.assertRaises(ValidationError):
                        WorkerSettings(_env_file=None)

        valid = {
            "poll_upper_bound": (
                "KNOWLEDGEHUB_POLL_INTERVAL_SECONDS",
                "60",
                "poll_interval_seconds",
                60.0,
            ),
            "poll_small": (
                "KNOWLEDGEHUB_POLL_INTERVAL_SECONDS",
                "0.5",
                "poll_interval_seconds",
                0.5,
            ),
            "lease_lower_bound": (
                "KNOWLEDGEHUB_LEASE_SECONDS",
                "10",
                "lease_seconds",
                10,
            ),
            "lease_upper_bound": (
                "KNOWLEDGEHUB_LEASE_SECONDS",
                "600",
                "lease_seconds",
                600,
            ),
            "attempts_lower_bound": (
                "KNOWLEDGEHUB_MAX_ATTEMPTS",
                "1",
                "max_attempts",
                1,
            ),
            "attempts_upper_bound": (
                "KNOWLEDGEHUB_MAX_ATTEMPTS",
                "20",
                "max_attempts",
                20,
            ),
        }
        for name, (key, value, field, expected) in valid.items():
            with self.subTest(case=name):
                with patch.dict(os.environ, {**self.env, key: value}, clear=True):
                    settings = WorkerSettings(_env_file=None)
                self.assertEqual(getattr(settings, field), expected)
                if isinstance(expected, float):
                    self.assertTrue(math.isfinite(getattr(settings, field)))

    def test_jwt_key_in_worker_env_file_is_not_loaded(self):
        env_file = Path(self.temp_dir.name) / ".env.worker"
        lines = [f"{k}={v}" for k, v in self.env.items()]
        lines.append(f"KNOWLEDGEHUB_JWT_KEY={JWT_KEY}")
        env_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

        with patch.dict(os.environ, {}, clear=True):
            settings = WorkerSettings(_env_file=env_file)

        # Giá trị secret được "mở" ra để chắc chắn không có trường nào giữ JWT key.
        dumped = {
            name: (
                value.get_secret_value()
                if hasattr(value, "get_secret_value")
                else value
            )
            for name, value in settings.model_dump().items()
        }
        self.assertNotIn(JWT_KEY, [str(v) for v in dumped.values()])
        self.assertEqual(
            settings.worker_client_secret.get_secret_value(), CLIENT_SECRET
        )

    def test_worker_default_env_file_is_never_the_api_env_file(self):
        worker_file = WorkerSettings.model_config.get("env_file")
        if worker_file is not None:
            self.assertEqual(Path(worker_file).name, ".env.worker")
        api_file = ApiSettings.model_config.get("env_file")
        if api_file is not None and worker_file is not None:
            self.assertNotEqual(Path(api_file).resolve(), Path(worker_file).resolve())

    def test_api_settings_still_require_jwt_and_not_worker_credentials(self):
        with patch.dict(os.environ, self.env, clear=True):
            with self.assertRaises(ValidationError) as ctx:
                ApiSettings(_env_file=None)
        self.assertIn("jwt_key", str(ctx.exception))

        api_env = {
            k: v
            for k, v in self.env.items()
            if not k.startswith("KNOWLEDGEHUB_WORKER_")
        }
        api_env.update(
            {
                "KNOWLEDGEHUB_JWT_KEY": "12345678901234567890123456789012",
                "KNOWLEDGEHUB_JWT_ISSUER": "BlocksStudio",
                "KNOWLEDGEHUB_JWT_AUDIENCE": "BlocksWeb",
            }
        )
        with patch.dict(os.environ, api_env, clear=True):
            settings = ApiSettings(_env_file=None)
        self.assertEqual(settings.jwt_issuer, "BlocksStudio")
        self.assertNotIn("worker_client_secret", ApiSettings.model_fields)


# --------------------------------------------------------------------------- #
# Run loop and stop handlers (in-process)
# --------------------------------------------------------------------------- #


def loop_settings(poll_interval_seconds: float) -> WorkerSettings:
    # model_construct bỏ qua validation: run_worker chỉ cần poll_interval_seconds,
    # nên test không phải dựng đủ URL/CA/secret.
    return WorkerSettings.model_construct(poll_interval_seconds=poll_interval_seconds)


class TestRunWorker(unittest.IsolatedAsyncioTestCase):
    async def test_stop_during_idle_wait_ends_loop_without_waiting_full_interval(self):
        from knowledgehub.worker import run_worker

        stop = asyncio.Event()
        ticks = 0

        async def tick():
            nonlocal ticks
            ticks += 1
            # Hẹn giờ đặt stop sau 50 ms, tức là lúc worker đang "ngủ" giữa hai lần poll.
            asyncio.get_running_loop().call_later(0.05, stop.set)

        started = time.monotonic()
        await asyncio.wait_for(run_worker(loop_settings(5.0), stop, tick), timeout=3)
        elapsed = time.monotonic() - started

        self.assertEqual(ticks, 1)
        # Poll interval là 5 s; dừng phải gần như ngay lập tức, không đợi hết 5 s.
        self.assertLess(elapsed, 1.0)

    async def test_polls_again_after_each_interval(self):
        from knowledgehub.worker import run_worker

        stop = asyncio.Event()
        ticks = 0

        async def tick():
            nonlocal ticks
            ticks += 1
            if ticks == 3:
                stop.set()

        await asyncio.wait_for(run_worker(loop_settings(0.05), stop, tick), timeout=3)
        self.assertEqual(ticks, 3)

    async def test_stop_set_before_start_claims_nothing(self):
        from knowledgehub.worker import run_worker

        stop = asyncio.Event()
        stop.set()
        ticks = 0

        async def tick():
            nonlocal ticks
            ticks += 1

        await asyncio.wait_for(run_worker(loop_settings(5.0), stop, tick), timeout=3)
        self.assertEqual(ticks, 0)


class RecordingEvent(asyncio.Event):
    """asyncio.Event ghi lại thread nào đã gọi set().

    asyncio không an toàn khi bị gọi từ thread khác: set() phải chạy trên thread
    của event loop. Test đọc `set_thread` để biết handler có đi qua
    loop.call_soon_threadsafe hay gọi stop.set() thẳng từ thread "tín hiệu".
    """

    set_thread: int | None = None

    def set(self):
        self.set_thread = threading.get_ident()
        super().set()


class TestStopHandlers(unittest.IsolatedAsyncioTestCase):
    def stop_signals(self):
        signals = [signal.SIGINT]
        if hasattr(signal, "SIGBREAK"):  # chỉ có trên Windows
            signals.append(signal.SIGBREAK)
        return signals

    async def test_handler_sets_stop_on_the_loop_thread(self):
        from knowledgehub.worker import install_stop_handlers

        loop = asyncio.get_running_loop()
        loop_thread = threading.get_ident()
        for signum in self.stop_signals():
            with self.subTest(signal=signum):
                stop = RecordingEvent()
                previous = signal.getsignal(signum)
                restore = install_stop_handlers(loop, stop)
                try:
                    handler = signal.getsignal(signum)
                    self.assertTrue(callable(handler))
                    self.assertIsNot(handler, previous)

                    # Gọi handler từ một thread khác để mô phỏng tín hiệu đến
                    # "từ bên ngoài" event loop (đó là lý do cần call_soon_threadsafe).
                    errors: list[BaseException] = []

                    def fire():
                        try:
                            handler(signum, None)
                        except BaseException as exc:
                            errors.append(exc)

                    thread = threading.Thread(target=fire)
                    thread.start()
                    thread.join(timeout=2)
                    self.assertEqual(errors, [])

                    # Nhường event loop cho tới khi callback đã xếp hàng chạy xong.
                    for _ in range(100):
                        if stop.is_set():
                            break
                        await asyncio.sleep(0.01)
                    self.assertTrue(stop.is_set(), "the handler never set stop")
                    self.assertEqual(
                        stop.set_thread,
                        loop_thread,
                        "stop.set() ran on the signal thread; route it through "
                        "loop.call_soon_threadsafe",
                    )
                finally:
                    restore()
                self.assertIs(signal.getsignal(signum), previous)


# --------------------------------------------------------------------------- #
# The real process: python -m knowledgehub.worker
# --------------------------------------------------------------------------- #


def process_env(extra: dict[str, str]) -> dict[str, str]:
    # Chỉ giữ biến hệ thống cần để Python chạy; bỏ mọi KNOWLEDGEHUB_* của máy dev
    # (nhất là JWT key) để process test không "vô tình" chạy được nhờ chúng.
    env = {
        k: v for k, v in os.environ.items() if not k.upper().startswith("KNOWLEDGEHUB_")
    }
    env.update(
        {
            "PYTHONUNBUFFERED": "1",
            "PYTHONIOENCODING": "utf-8",
            "KNOWLEDGEHUB_ENV_FILE": "none",
            "KNOWLEDGEHUB_WORKER_ENV_FILE": "none",
        }
    )
    env.update(extra)
    return env


class LineReader:
    """Đọc stdout của process con trong một thread riêng.

    `readline()` chặn mãi nếu process không in gì; đọc qua thread + queue cho
    phép test chờ có timeout.
    """

    def __init__(self, stream):
        self.lines: queue.Queue[str] = queue.Queue()
        self.seen: list[str] = []
        self.thread = threading.Thread(target=self._pump, args=(stream,), daemon=True)
        self.thread.start()

    def _pump(self, stream):
        for line in stream:
            self.lines.put(line)

    def wait_for(self, text: str, timeout: float) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                line = self.lines.get(timeout=0.1)
            except queue.Empty:
                continue
            self.seen.append(line)
            if text in line.lower():
                return True
        return False

    def drain(self) -> str:
        self.thread.join(timeout=2)
        while not self.lines.empty():
            self.seen.append(self.lines.get_nowait())
        return "".join(self.seen)


class TestWorkerProcess(TempCaMixin, unittest.TestCase):
    def setUp(self):
        self.ca_file = self.make_ca()

    def start_worker(self, env: dict[str, str]) -> subprocess.Popen:
        creationflags = 0
        if os.name == "nt":
            # Process group riêng: CTRL_BREAK chỉ gửi tới worker, không tới test runner.
            creationflags = subprocess.CREATE_NEW_PROCESS_GROUP
        proc = subprocess.Popen(
            [sys.executable, "-m", "knowledgehub.worker"],
            cwd=SERVICE_ROOT,
            env=process_env(env),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creationflags,
        )
        self.addCleanup(self._kill, proc)
        return proc

    @staticmethod
    def _kill(proc: subprocess.Popen):
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        if proc.stdout:
            proc.stdout.close()

    def assert_graceful_stop(self, stop_signal):
        proc = self.start_worker(worker_env(self.ca_file))
        reader = LineReader(proc.stdout)
        self.assertTrue(
            reader.wait_for("worker started", timeout=20),
            f"worker never logged start:\n{reader.drain()}",
        )

        sent_at = time.monotonic()
        proc.send_signal(stop_signal)
        try:
            code = proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.fail(f"worker did not stop within 10 s:\n{reader.drain()}")
        elapsed = time.monotonic() - sent_at
        output = reader.drain()

        self.assertEqual(code, 0, output)
        self.assertIn("worker stopped", output.lower())
        self.assertLess(elapsed, 10)
        self.assertNotIn(CLIENT_SECRET, output)

    @unittest.skipUnless(os.name == "nt", "CTRL_BREAK is the Aspire stop on Windows")
    def test_ctrl_break_stops_worker_cleanly(self):
        # Aspire (DCP) dừng process Python trên Windows bằng CTRL_BREAK -> SIGBREAK.
        self.assert_graceful_stop(signal.CTRL_BREAK_EVENT)

    @unittest.skipIf(
        os.name == "nt", "On Windows Ctrl+C cannot target one process group"
    )
    def test_sigint_stops_worker_cleanly(self):
        self.assert_graceful_stop(signal.SIGINT)

    def test_missing_client_secret_refuses_to_start(self):
        env = worker_env(self.ca_file)
        del env["KNOWLEDGEHUB_WORKER_CLIENT_SECRET"]
        proc = self.start_worker(env)
        try:
            output, _ = proc.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            self.fail("worker kept running without its client secret")

        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("worker_client_secret", output.lower())
        self.assertNotIn("worker started", output.lower())

    def test_worker_package_does_not_import_the_api_app(self):
        code = (
            "import sys, knowledgehub.worker; "
            "print('knowledgehub.main' in sys.modules, 'uvicorn' in sys.modules)"
        )
        result = subprocess.run(
            [sys.executable, "-c", code],
            cwd=SERVICE_ROOT,
            env=process_env(worker_env(self.ca_file)),
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.split(), ["False", "False"])


if __name__ == "__main__":
    unittest.main()
