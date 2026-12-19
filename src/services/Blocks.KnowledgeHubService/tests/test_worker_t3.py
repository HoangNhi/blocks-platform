"""P04 T3 (#10) red tests: the worker claims a Processing Job.

Public boundaries only: the query builders compiled to PostgreSQL SQL,
`claim_job` / `release_job` with a fake session factory, one worker tick,
`run_worker`, and the `python -m knowledgehub.worker` process.

Agreed interface:
- `knowledgehub.worker.jobs`: `ClaimedJob(id, document_id, lease_token, attempt)`,
  `build_claim_job_query(lease_owner, lease_token, lease_seconds)`,
  `build_release_job_query(job_id, lease_token)`,
  `claim_job(session_factory, lease_owner, lease_seconds) -> ClaimedJob | None`,
  `release_job(session_factory, job) -> bool` (False = the lease was lost).
- `knowledgehub.worker`: `create_tick(session_factory, settings, lease_owner,
  stop, work) -> Tick`. A tick returns True after it handled a job, False when idle.
- Until T5, the worker holds one job until it stops, then releases it.
- A release gives the attempt back: a graceful stop is not a failure of the job.
- A claim that raises is logged ("claim failed", error type only) and the tick is idle.
"""

import asyncio
import os
import signal
import socket
import subprocess
import sys
import time
import unittest
from uuid import UUID, uuid4

from sqlalchemy.dialects import postgresql
from sqlalchemy.engine.result import IteratorResult, SimpleResultMetaData

from knowledgehub.config import WorkerSettings

# `unittest discover -s tests` đưa thư mục tests vào sys.path.
from test_worker_t2 import (
    CLIENT_SECRET,
    SERVICE_ROOT,
    LineReader,
    TempCaMixin,
    process_env,
    worker_env,
)

TOKEN = UUID("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")
JOB_ID = UUID("11111111-2222-4333-8444-555555555555")


def compile_pg(stmt) -> str:
    """SQL PostgreSQL trên một dòng, giá trị được in thẳng vào câu lệnh."""
    sql = str(
        stmt.compile(
            dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
        )
    )
    return " ".join(sql.split())


def set_clause(sql: str) -> str:
    return sql.split(" SET ", 1)[1].split(" WHERE ", 1)[0]


DB_NOW = r"(now\(\)|CURRENT_TIMESTAMP)"


class TestClaimSql(unittest.TestCase):
    def claim_sql(self) -> str:
        from knowledgehub.worker.jobs import build_claim_job_query

        return compile_pg(build_claim_job_query("host:1", TOKEN, 77))

    def test_picks_one_due_queued_job_oldest_first(self):
        sql = self.claim_sql()
        self.assertRegex(sql, r"state = 'QUEUED'")
        self.assertRegex(
            sql,
            rf"available_at <= {DB_NOW}",
            "a job is due by the database clock: compare available_at with now(), "
            "not with the worker's datetime.now()",
        )
        self.assertRegex(
            sql, r"ORDER BY [\w.]*available_at(?: ASC)?, [\w.]*created_at"
        )
        self.assertRegex(sql, r"LIMIT 1\b")

    def test_skips_rows_locked_by_another_worker(self):
        self.assertRegex(
            self.claim_sql(),
            r"FOR UPDATE SKIP LOCKED",
            "without SKIP LOCKED a second worker waits for the first one's row",
        )

    def test_marks_the_job_running_with_a_lease(self):
        sql = self.claim_sql()
        self.assertTrue(sql.startswith("UPDATE public.processing_jobs SET "), sql)
        changes = set_clause(sql)
        self.assertIn("state='RUNNING'", changes)
        self.assertRegex(changes, r"\battempt=\(+[\w.]*attempt \+ 1\)")
        self.assertIn("lease_owner='host:1'", changes)
        self.assertIn(f"lease_token='{TOKEN}'", changes)
        self.assertRegex(
            changes,
            rf"lease_until=\(+{DB_NOW} \+ ",
            "lease_until must come from the database clock: now() + lease_seconds",
        )
        self.assertIn("77", changes, "lease_seconds is not used")
        self.assertIn(" RETURNING ", sql)

    def test_keeps_the_first_start_time(self):
        self.assertRegex(
            set_clause(self.claim_sql()),
            rf"started_at=coalesce\([\w.]*started_at, {DB_NOW}\)",
        )


class TestReleaseSql(unittest.TestCase):
    def release_sql(self) -> str:
        from knowledgehub.worker.jobs import build_release_job_query

        return compile_pg(build_release_job_query(JOB_ID, TOKEN))

    def test_puts_the_job_back_without_a_lease(self):
        changes = set_clause(self.release_sql())
        self.assertIn("state='QUEUED'", changes)
        # ck_processing_jobs_lease: job không RUNNING thì không được giữ lease.
        for column in ("lease_owner", "lease_token", "lease_until"):
            self.assertIn(f"{column}=NULL", changes)

    def test_gives_the_attempt_back(self):
        self.assertRegex(
            set_clause(self.release_sql()),
            r"\battempt=\(+[\w.]*attempt - 1\)",
            "a graceful stop must not use up an attempt",
        )

    def test_is_fenced_by_the_lease_token(self):
        where = self.release_sql().split(" WHERE ", 1)[1]
        self.assertIn(f"id = '{JOB_ID}'", where)
        self.assertIn(
            f"lease_token = '{TOKEN}'",
            where,
            "match the lease token too, or a worker can release a job it has lost",
        )


# --------------------------------------------------------------------------- #
# Fake database
# --------------------------------------------------------------------------- #


class FakeResult(IteratorResult):
    """Result thật của SQLAlchemy (one_or_none, first, mappings...) + rowcount."""

    def __init__(self, keys, rows, rowcount):
        super().__init__(SimpleResultMetaData(keys), iter(rows))
        self.rowcount = rowcount


class FakeDb:
    """Đóng vai `async_sessionmaker`: gọi `db()` để mở một session.

    Không chạy SQL. Nó ghi lại thứ tự sự việc để test trả lời được hai câu:
    "đã commit chưa?" và "lúc này còn session nào đang mở không?".
    """

    def __init__(self, queued: int = 0, release_rowcount: int = 1):
        self.queued = queued
        self.release_rowcount = release_rowcount
        self.open_sessions = 0
        self.claims: list[dict] = []
        self.releases: list[str] = []
        self.committed = 0
        self.claim_error: Exception | None = None

    def __call__(self):
        return FakeSession(self)

    def begin(self):
        return FakeTransaction(FakeSession(self), owns_session=True)


class FakeTransaction:
    def __init__(self, session, owns_session=False):
        self.session = session
        self.owns_session = owns_session

    async def __aenter__(self):
        if self.owns_session:
            await self.session.__aenter__()
        return self.session

    async def __aexit__(self, exc_type, exc, tb):
        if exc_type is None:
            await self.session.commit()
        else:
            await self.session.rollback()
        if self.owns_session:
            await self.session.__aexit__(exc_type, exc, tb)


class FakeSession:
    def __init__(self, db: FakeDb):
        self.db = db
        self.pending = 0
        self.is_open = False

    async def __aenter__(self):
        self.is_open = True
        self.db.open_sessions += 1
        return self

    async def __aexit__(self, *_):
        await self.close()

    async def close(self):
        if self.is_open:
            self.is_open = False
            self.db.open_sessions -= 1

    def begin(self):
        return FakeTransaction(self)

    async def commit(self):
        self.db.committed += self.pending
        self.pending = 0

    async def rollback(self):
        self.pending = 0

    async def execute(self, stmt):
        if not self.is_open:
            raise AssertionError("use the session inside `async with`")
        sql = compile_pg(stmt)
        self.pending += 1
        if "SKIP LOCKED" in sql:
            return self._claim(stmt)
        self.db.releases.append(sql)
        return FakeResult([], [], self.db.release_rowcount)

    def _claim(self, stmt):
        if self.db.claim_error:
            raise self.db.claim_error
        keys = [c["name"] for c in stmt.returning_column_descriptions]
        if not self.db.queued:
            return FakeResult(keys, [], 0)
        self.db.queued -= 1
        params = stmt.compile(dialect=postgresql.dialect()).params
        row = {
            "id": uuid4(),
            "document_id": uuid4(),
            "lease_token": params["lease_token"],
            "attempt": 1,
        }
        self.db.claims.append(row)
        return FakeResult(keys, [tuple(row[key] for key in keys)], 1)


class TestClaimAndRelease(unittest.IsolatedAsyncioTestCase):
    async def test_claim_commits_and_closes_before_it_returns(self):
        from knowledgehub.worker.jobs import claim_job

        db = FakeDb(queued=1)
        job = await claim_job(db, "host:1", 60)

        row = db.claims[0]
        self.assertEqual(
            (job.id, job.document_id, job.lease_token, job.attempt),
            (row["id"], row["document_id"], row["lease_token"], 1),
        )
        self.assertEqual(db.committed, 1, "the claim was never committed")
        self.assertEqual(db.open_sessions, 0, "the session is still open")

    async def test_nothing_claimable_returns_none(self):
        from knowledgehub.worker.jobs import claim_job

        db = FakeDb(queued=0)
        self.assertIsNone(await claim_job(db, "host:1", 60))
        self.assertEqual(db.open_sessions, 0)

    async def test_each_claim_gets_a_new_lease_token(self):
        from knowledgehub.worker.jobs import claim_job

        db = FakeDb(queued=2)
        first = await claim_job(db, "host:1", 60)
        second = await claim_job(db, "host:1", 60)
        self.assertIsInstance(first.lease_token, UUID)
        self.assertNotEqual(first.lease_token, second.lease_token)

    async def test_release_reports_whether_the_lease_was_still_held(self):
        from knowledgehub.worker.jobs import ClaimedJob, release_job

        job = ClaimedJob(id=JOB_ID, document_id=uuid4(), lease_token=TOKEN, attempt=1)
        for rowcount, expected in ((1, True), (0, False)):
            with self.subTest(rows_changed=rowcount):
                db = FakeDb(release_rowcount=rowcount)
                self.assertIs(await release_job(db, job), expected)
                self.assertIn(str(TOKEN), db.releases[0])
                self.assertEqual(db.committed, 1, "the release was never committed")
                self.assertEqual(db.open_sessions, 0)


# --------------------------------------------------------------------------- #
# Worker tick and loop
# --------------------------------------------------------------------------- #


def tick_settings(**values) -> WorkerSettings:
    # model_construct bỏ qua validation, như trong test T2.
    return WorkerSettings.model_construct(
        **{"poll_interval_seconds": 5.0, "lease_seconds": 60, **values}
    )


class TestTick(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.stop = asyncio.Event()
        self.worked = []

    def make_tick(self, db, work=None):
        from knowledgehub.worker import create_tick

        async def record(job):
            self.worked.append(job)

        return create_tick(db, tick_settings(), "host:1", self.stop, work or record)

    async def test_idle_when_nothing_is_claimable(self):
        tick = self.make_tick(FakeDb(queued=0))
        self.assertIs(await tick(), False)
        self.assertEqual(self.worked, [])

    async def test_works_on_the_claimed_job_with_no_session_open(self):
        db = FakeDb(queued=1)
        seen = {}

        async def work(job):
            # Chụp trạng thái database đúng lúc "việc chậm" đang chạy.
            seen.update(job=job, open=db.open_sessions, committed=db.committed)

        self.assertIs(await self.make_tick(db, work)(), True)
        self.assertEqual(seen["job"].id, db.claims[0]["id"])
        self.assertEqual(seen["committed"], 1, "commit the claim before the slow work")
        self.assertEqual(
            seen["open"], 0, "no session may stay open during the slow work"
        )

    async def test_finished_work_is_not_released(self):
        db = FakeDb(queued=1)
        await self.make_tick(db)()
        self.assertEqual(len(self.worked), 1)
        self.assertEqual(db.releases, [])

    async def test_stop_while_holding_a_job_releases_it(self):
        db = FakeDb(queued=1)

        async def hold(job):
            await self.stop.wait()

        # create_task cho tick chạy "song song", để test đặt stop lúc job đang bị giữ.
        running = asyncio.create_task(self.make_tick(db, hold)())
        for _ in range(100):
            if db.claims or running.done():
                break
            await asyncio.sleep(0.01)
        self.assertEqual(db.releases, [])
        self.stop.set()
        await asyncio.wait_for(running, timeout=3)

        self.assertEqual(len(db.releases), 1, "the held job was not released")
        self.assertIn(str(db.claims[0]["id"]), db.releases[0])
        self.assertIn(str(db.claims[0]["lease_token"]), db.releases[0])
        self.assertEqual(db.committed, 2)

    async def test_failed_claim_is_logged_and_idle(self):
        db = FakeDb(queued=1)
        db.claim_error = ConnectionRefusedError("postgresql://dev:secret@db")

        with self.assertLogs("knowledgehub.worker", level="WARNING") as logs:
            result = await self.make_tick(db)()

        self.assertIs(result, False)
        output = "\n".join(logs.output)
        self.assertIn("claim failed", output.lower())
        self.assertIn("ConnectionRefusedError", output)
        self.assertNotIn("secret", output, "log the error type, not its message")


class TestRunWorkerAfterWork(unittest.IsolatedAsyncioTestCase):
    async def test_polls_again_at_once_after_a_job(self):
        from knowledgehub.worker import run_worker

        stop = asyncio.Event()
        ticks = 0

        async def tick():
            nonlocal ticks
            ticks += 1
            if ticks == 3:
                stop.set()
            return True

        started = time.monotonic()
        try:
            await asyncio.wait_for(run_worker(tick_settings(), stop, tick), timeout=2)
        except TimeoutError:
            self.fail("the worker idled although the tick had just handled a job")
        self.assertEqual(ticks, 3)
        self.assertLess(time.monotonic() - started, 1.0)


class TestWorkerProcessClaims(TempCaMixin, unittest.TestCase):
    def test_database_down_is_logged_and_the_worker_keeps_running(self):
        # Xin hệ điều hành một cổng trống rồi trả lại: chắc chắn không có database ở đó.
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        env = worker_env(self.make_ca())
        env["KNOWLEDGEHUB_DATABASE_URL"] = (
            f"postgresql+asyncpg://dev:secret@127.0.0.1:{port}/knowledgehub"
        )
        windows = os.name == "nt"
        proc = subprocess.Popen(
            [sys.executable, "-m", "knowledgehub.worker"],
            cwd=SERVICE_ROOT,
            env=process_env(env),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if windows else 0,
        )
        self.addCleanup(proc.stdout.close)
        self.addCleanup(proc.wait, 5)
        self.addCleanup(proc.kill)
        reader = LineReader(proc.stdout)

        self.assertTrue(
            reader.wait_for("claim failed", timeout=15),
            f"the worker never tried to claim:\n{reader.drain() if proc.poll() is not None else ''.join(reader.seen)}",
        )
        self.assertIsNone(proc.poll(), "the worker died because the database is down")

        proc.send_signal(signal.CTRL_BREAK_EVENT if windows else signal.SIGINT)
        code = proc.wait(timeout=10)
        output = reader.drain()
        self.assertEqual(code, 0, output)
        self.assertNotIn(CLIENT_SECRET, output)
        self.assertNotIn("dev:secret", output)


if __name__ == "__main__":
    unittest.main()
