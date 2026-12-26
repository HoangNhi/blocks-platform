"""P04 T5 (#12) red tests: VERIFY_SOURCE and a fenced publish.

Public boundaries only: the query builders compiled to PostgreSQL SQL,
`FileServiceClient.read_original` with a fake stub, the work function from
`create_verify_source` with a fake session factory / FileService / token
provider, and one worker tick.

Agreed interface:
- `knowledgehub.worker.jobs`:
  - `build_lifecycle_query(document_id)`: SELECT from documents JOIN collections
    with columns labelled `storage_key`, `size_bytes`, `source_sha256`,
    `document_deleted_at`, `collection_deleted_at`, and
    `FOR SHARE OF documents, collections` (wait for a running delete, never skip it).
  - `build_publish_query(job_id, lease_token)`: SUCCEEDED, finished_at = now(),
    lease cleared; fenced on id + lease_token; RETURNING document_id, processing_version.
  - `build_set_current_version_query(document_id, processing_version)`.
  - `build_cancel_claimed_job_query(job_id, lease_token, error_code)`: CANCELLED,
    last_error_code, last_error_at = now(), finished_at = now(), lease cleared; fenced.
  - `Outcome` (StrEnum): PUBLISHED, CANCELLED, LEASE_LOST.
  - The claim also writes stage = 'VERIFY_SOURCE'.
- `knowledgehub.worker.verify_source`:
  - `SourceMismatchError(WorkerError)`: code SOURCE_MISMATCH, not retryable.
  - `create_verify_source(session_factory, file_client, token_provider) -> Work`.
    work(job): lifecycle check (short transaction) -> deleted: fenced CANCELLED
    (DOCUMENT_DELETED before COLLECTION_DELETED), no read -> service token ->
    read with no session open -> size + SHA-256 (any letter case) -> one
    transaction: lifecycle recheck, fenced publish, current version.
    0 rows changed -> LEASE_LOST, "lost lease" logged, nothing else written.
- `FileServiceClient.read_original(token, storage_key) -> bytes`: PreviewFile with
  the service token; `grpc.RpcError` passes through unchanged (T7 classifies it).
- Tick: a work error is logged (job id + code, or the error type) and nothing is
  written; it returns True. On stop, the job is released only when work returned
  no Outcome.
"""

import asyncio
import hashlib
import unittest
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID

import grpc
from fastapi import HTTPException

from knowledgehub.config import SharedSettings
from knowledgehub.rpc import file_pb2

# `unittest discover -s tests` đưa thư mục tests vào sys.path.
from test_worker_t3 import (
    DB_NOW,
    FakeDb,
    FakeResult,
    FakeTransaction,
    compile_pg,
    set_clause,
    tick_settings,
)

JOB_ID = UUID("11111111-2222-4333-8444-555555555555")
DOC_ID = UUID("66666666-7777-4888-8999-aaaaaaaaaaaa")
TOKEN = UUID("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")
STORAGE_KEY = f"KnowledgeHub/Documents/{DOC_ID}/bbbbbbbb-cccc-4ddd-8eee-ffffffffffff.pdf"
CONTENT = b"%PDF-1.7 synthetic original file"
SHA = hashlib.sha256(CONTENT).hexdigest()
SERVICE_TOKEN = "svc.token.value"
VERSION = 3
DELETED = datetime(2026, 12, 20, 9, 0, tzinfo=UTC)
LIFECYCLE_LABELS = {
    "storage_key",
    "size_bytes",
    "source_sha256",
    "document_deleted_at",
    "collection_deleted_at",
}


def where_clause(sql: str) -> str:
    return sql.split(" WHERE ", 1)[1]


# --------------------------------------------------------------------------- #
# Compiled SQL
# --------------------------------------------------------------------------- #


class TestClaimWritesTheStage(unittest.TestCase):
    def test_claim_sets_stage_verify_source(self):
        from knowledgehub.worker.jobs import build_claim_job_query

        changes = set_clause(compile_pg(build_claim_job_query("host:1", TOKEN, 60)))
        self.assertIn(
            "stage='VERIFY_SOURCE'",
            changes,
            "the row must say what it is doing: 'Đang xử lý · Kiểm tra tệp gốc'",
        )


class TestLifecycleSql(unittest.TestCase):
    def query(self):
        from knowledgehub.worker.jobs import build_lifecycle_query

        return build_lifecycle_query(DOC_ID)

    def test_reads_the_document_with_its_collection(self):
        sql = compile_pg(self.query())
        self.assertRegex(
            sql,
            r"FROM public\.documents JOIN public\.collections ON "
            r"(public\.collections\.id = public\.documents\.collection_id"
            r"|public\.documents\.collection_id = public\.collections\.id)",
        )
        self.assertIn(f"public.documents.id = '{DOC_ID}'", where_clause(sql))

    def test_has_the_agreed_column_labels(self):
        # Hai bảng đều có cột deleted_at: phải đặt nhãn (label) riêng, nếu không
        # kết quả chỉ còn một cột "deleted_at" và không biết bảng nào đã bị xóa.
        self.assertEqual(set(self.query().selected_columns.keys()), LIFECYCLE_LABELS)

    def test_locks_both_rows_for_share_and_waits(self):
        sql = compile_pg(self.query())
        self.assertRegex(
            sql,
            # PostgreSQL ghi tên bảng sau "OF" không kèm schema.
            r"FOR SHARE OF (documents, collections|collections, documents)$",
            "FOR SHARE makes a running delete finish first, then we read its result; "
            "and a delete that starts later waits for our publish to commit",
        )
        self.assertNotIn("SKIP LOCKED", sql, "skipping a locked row would skip the check")
        self.assertNotIn("NOWAIT", sql)


class TestPublishSql(unittest.TestCase):
    def sql(self) -> str:
        from knowledgehub.worker.jobs import build_publish_query

        return compile_pg(build_publish_query(JOB_ID, TOKEN))

    def test_marks_the_job_succeeded_without_a_lease(self):
        sql = self.sql()
        self.assertTrue(sql.startswith("UPDATE public.processing_jobs SET "), sql)
        changes = set_clause(sql)
        self.assertIn("state='SUCCEEDED'", changes)
        self.assertRegex(changes, rf"finished_at={DB_NOW}")
        # ck_processing_jobs_lease: job không RUNNING thì không được giữ lease.
        for column in ("lease_owner", "lease_token", "lease_until"):
            self.assertIn(f"{column}=NULL", changes)

    def test_is_fenced_by_the_lease_token(self):
        where = where_clause(self.sql()).split(" RETURNING ", 1)[0]
        self.assertIn(f"id = '{JOB_ID}'", where)
        self.assertIn(
            f"lease_token = '{TOKEN}'",
            where,
            "without the lease token a worker that lost the job could still publish",
        )

    def test_returns_what_to_publish(self):
        returning = self.sql().split(" RETURNING ", 1)[1]
        self.assertIn("document_id", returning)
        self.assertIn("processing_version", returning)


class TestSetCurrentVersionSql(unittest.TestCase):
    def test_moves_the_document_to_this_version(self):
        from knowledgehub.worker.jobs import build_set_current_version_query

        sql = compile_pg(build_set_current_version_query(DOC_ID, VERSION))
        self.assertTrue(sql.startswith("UPDATE public.documents SET "), sql)
        self.assertIn(f"current_processing_version={VERSION}", set_clause(sql))
        self.assertIn(f"id = '{DOC_ID}'", where_clause(sql))


class TestCancelClaimedJobSql(unittest.TestCase):
    def sql(self) -> str:
        from knowledgehub.worker.jobs import build_cancel_claimed_job_query

        return compile_pg(build_cancel_claimed_job_query(JOB_ID, TOKEN, "DOCUMENT_DELETED"))

    def test_marks_the_job_cancelled_with_a_code(self):
        changes = set_clause(self.sql())
        self.assertIn("state='CANCELLED'", changes)
        self.assertIn("last_error_code='DOCUMENT_DELETED'", changes)
        self.assertRegex(changes, rf"last_error_at={DB_NOW}")
        self.assertRegex(changes, rf"finished_at={DB_NOW}")
        for column in ("lease_owner", "lease_token", "lease_until"):
            self.assertIn(f"{column}=NULL", changes)

    def test_is_fenced_by_the_lease_token(self):
        where = where_clause(self.sql())
        self.assertIn(f"id = '{JOB_ID}'", where)
        self.assertIn(f"lease_token = '{TOKEN}'", where)


# --------------------------------------------------------------------------- #
# FileService read with the service token
# --------------------------------------------------------------------------- #


class _FakeRpcError(grpc.RpcError):
    def __init__(self, code: grpc.StatusCode):
        super().__init__()
        self._code = code

    def code(self) -> grpc.StatusCode:
        return self._code

    def details(self) -> str:
        return "details from the server"


class TestReadOriginal(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        from knowledgehub.file_service import FileServiceClient

        # model_construct bỏ qua validation (không cần CA hay URL thật cho một stub giả).
        settings = SharedSettings.model_construct(
            file_rpc_timeout_seconds=12.5, file_download_timeout_seconds=45.0
        )
        self.stub = MagicMock()
        self.stub.PreviewFile = AsyncMock(
            return_value=file_pb2.PreviewFileResponse(
                file_content=CONTENT, file_name="a.pdf", content_type="application/pdf"
            )
        )
        self.client = FileServiceClient(settings=settings, stub=self.stub)

    async def test_reads_with_the_service_token(self):
        content = await self.client.read_original(SERVICE_TOKEN, STORAGE_KEY)

        self.assertEqual(content, CONTENT)
        self.assertIsInstance(content, bytes)
        call = self.stub.PreviewFile.await_args
        self.assertEqual(call.args[0].file_url, STORAGE_KEY)
        self.assertIn(
            ("x-service-authorization", "Bearer " + SERVICE_TOKEN),
            tuple(call.kwargs["metadata"]),
        )
        self.assertEqual(call.kwargs["timeout"], 45.0, "use the download timeout")

    async def test_rpc_errors_pass_through_unchanged(self):
        self.stub.PreviewFile.side_effect = _FakeRpcError(grpc.StatusCode.NOT_FOUND)
        try:
            await self.client.read_original(SERVICE_TOKEN, STORAGE_KEY)
        except HTTPException:
            self.fail("HTTPException belongs to the API; the worker gets the gRPC error")
        except grpc.RpcError as error:
            self.assertEqual(error.code(), grpc.StatusCode.NOT_FOUND)
        else:
            self.fail("the gRPC error was swallowed")


# --------------------------------------------------------------------------- #
# Fake database for VERIFY_SOURCE
# --------------------------------------------------------------------------- #


class VerifyDb:
    """Đóng vai `async_sessionmaker`, giống FakeDb của T3 nhưng ghi lại từng transaction.

    `committed` là danh sách transaction đã commit; mỗi transaction là danh sách
    SQL theo thứ tự chạy. Nhờ đó test hỏi được: "kiểm tra lifecycle và publish
    có nằm chung một transaction không?". Transaction bị rollback thì không vào đây.
    """

    def __init__(self, publish_rows: int = 1, cancel_rows: int = 1, **document):
        self.document = {
            "storage_key": STORAGE_KEY,
            "size_bytes": len(CONTENT),
            "source_sha256": SHA,
            "document_deleted_at": None,
            "collection_deleted_at": None,
            **document,
        }
        self.publish_rows = publish_rows
        self.cancel_rows = cancel_rows
        self.open_sessions = 0
        self.executed: list[str] = []
        self.committed: list[list[str]] = []

    def __call__(self):
        return VerifySession(self)

    def begin(self):
        return FakeTransaction(VerifySession(self), owns_session=True)

    # Câu hỏi cho test --------------------------------------------------------

    def ran(self, fragment: str) -> list[str]:
        return [sql for sql in self.executed if fragment in sql]

    def committed_with(self, fragment: str) -> list[str] | None:
        for transaction in self.committed:
            if any(fragment in sql for sql in transaction):
                return transaction
        return None


class VerifySession:
    def __init__(self, db: VerifyDb):
        self.db = db
        self.pending: list[str] = []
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
            self.pending = []  # đóng session khi chưa commit = rollback

    def begin(self):
        return FakeTransaction(self)

    async def commit(self):
        if self.pending:
            self.db.committed.append(self.pending)
        self.pending = []

    async def rollback(self):
        self.pending = []

    async def execute(self, stmt):
        if not self.is_open:
            raise AssertionError("use the session inside `async with`")
        sql = compile_pg(stmt)
        self.db.executed.append(sql)
        self.pending.append(sql)

        if sql.startswith("SELECT") and "FOR SHARE" in sql:
            keys = list(stmt.selected_columns.keys())
            missing = set(keys) - set(self.db.document)
            if missing:
                raise AssertionError(f"unexpected column labels {missing}; use {LIFECYCLE_LABELS}")
            return FakeResult(keys, [tuple(self.db.document[k] for k in keys)], 1)
        if sql.startswith("UPDATE public.processing_jobs") and "state='SUCCEEDED'" in sql:
            keys = [c["name"] for c in stmt.returning_column_descriptions]
            values = {"id": JOB_ID, "document_id": DOC_ID, "processing_version": VERSION}
            rows = [tuple(values[k] for k in keys)] if self.db.publish_rows else []
            return FakeResult(keys, rows, self.db.publish_rows)
        if sql.startswith("UPDATE public.processing_jobs") and "state='CANCELLED'" in sql:
            return FakeResult([], [], self.db.cancel_rows)
        if sql.startswith("UPDATE public.documents"):
            return FakeResult([], [], 1)
        raise AssertionError(f"unexpected statement: {sql}")


class FakeFiles:
    def __init__(self, db: VerifyDb, content: bytes = CONTENT, on_read=None):
        self.db = db
        self.content = content
        self.on_read = on_read
        self.calls: list[tuple[str, str]] = []
        self.open_sessions_during_read: int | None = None

    async def read_original(self, token: str, storage_key: str) -> bytes:
        self.calls.append((token, storage_key))
        # Chụp lại số session đang mở đúng lúc "gọi mạng".
        self.open_sessions_during_read = self.db.open_sessions
        if self.on_read:
            self.on_read()  # ví dụ: người dùng xóa Document trong lúc worker đang đọc
        return self.content


class FakeTokens:
    def __init__(self):
        self.calls = 0

    async def get_token(self) -> str:
        self.calls += 1
        return SERVICE_TOKEN


def claimed_job():
    from knowledgehub.worker.jobs import ClaimedJob

    return ClaimedJob(id=JOB_ID, document_id=DOC_ID, lease_token=TOKEN, attempt=1)


class VerifyCase(unittest.IsolatedAsyncioTestCase):
    async def run_work(self, db: VerifyDb, files: FakeFiles | None = None):
        from knowledgehub.worker.verify_source import create_verify_source

        self.files = files or FakeFiles(db)
        self.tokens = FakeTokens()
        work = create_verify_source(db, self.files, self.tokens)
        return await work(claimed_job())


# --------------------------------------------------------------------------- #
# VERIFY_SOURCE: success
# --------------------------------------------------------------------------- #


class TestVerifySourceSuccess(VerifyCase):
    async def test_publishes_when_size_and_hash_match(self):
        from knowledgehub.worker.jobs import Outcome

        db = VerifyDb()
        outcome = await self.run_work(db)

        self.assertEqual(outcome, Outcome.PUBLISHED)
        self.assertEqual(self.files.calls, [(SERVICE_TOKEN, STORAGE_KEY)])
        publish = db.committed_with("state='SUCCEEDED'")
        self.assertIsNotNone(publish, "the publish was never committed")
        self.assertTrue(
            any(f"current_processing_version={VERSION}" in sql for sql in publish),
            "current_processing_version must move to the version RETURNING gave back",
        )
        self.assertEqual(db.open_sessions, 0)

    async def test_publish_and_lifecycle_recheck_are_one_transaction(self):
        db = VerifyDb()
        await self.run_work(db)

        publish = db.committed_with("state='SUCCEEDED'")
        self.assertIsNotNone(publish, "the publish was never committed")
        position = next(i for i, sql in enumerate(publish) if "state='SUCCEEDED'" in sql)
        self.assertTrue(
            any("FOR SHARE" in sql for sql in publish[:position]),
            "race window: recheck the lifecycle in the SAME transaction, before the "
            "publish; a check in an earlier transaction can be stale by publish time",
        )
        self.assertTrue(
            any("current_processing_version" in sql for sql in publish[position + 1 :]),
            "set current_processing_version in the same transaction, after the publish",
        )

    async def test_reads_the_file_with_no_session_open(self):
        db = VerifyDb()
        await self.run_work(db)
        self.assertEqual(
            self.files.open_sessions_during_read,
            0,
            "no transaction may stay open while FileService is called",
        )
        self.assertGreaterEqual(
            len(db.committed), 2, "check before the read, publish after it: two transactions"
        )

    async def test_hash_letter_case_does_not_matter(self):
        from knowledgehub.worker.jobs import Outcome
        from knowledgehub.worker.verify_source import SourceMismatchError

        db = VerifyDb(source_sha256=SHA.upper())
        message = (
            "hexdigest() is lower case, the stored SHA-256 may be upper case: "
            "compare them in the same letter case"
        )
        try:
            outcome = await self.run_work(db)
        except SourceMismatchError:
            self.fail(message)
        self.assertEqual(outcome, Outcome.PUBLISHED, message)


# --------------------------------------------------------------------------- #
# VERIFY_SOURCE: the file does not match
# --------------------------------------------------------------------------- #


class TestVerifySourceMismatch(VerifyCase):
    def test_error_class(self):
        from knowledgehub.worker.service_token import WorkerError
        from knowledgehub.worker.verify_source import SourceMismatchError

        self.assertTrue(issubclass(SourceMismatchError, WorkerError))
        self.assertEqual(SourceMismatchError.code, "SOURCE_MISMATCH")
        self.assertIs(SourceMismatchError.retryable, False, "a changed file stays changed")

    async def assert_mismatch(self, db: VerifyDb, files: FakeFiles | None = None):
        from knowledgehub.worker.verify_source import SourceMismatchError

        with self.assertRaises(SourceMismatchError):
            await self.run_work(db, files)
        self.assertEqual(db.ran("state='SUCCEEDED'"), [], "a mismatch must not publish")
        self.assertEqual(db.ran("current_processing_version"), [])
        self.assertEqual(db.open_sessions, 0)

    async def test_different_hash(self):
        db = VerifyDb()
        await self.assert_mismatch(db, FakeFiles(db, content=CONTENT[:-1] + b"X"))

    async def test_different_size(self):
        # Cùng nội dung (SHA khớp) nhưng Registration ghi kích thước khác.
        await self.assert_mismatch(VerifyDb(size_bytes=len(CONTENT) + 1))


# --------------------------------------------------------------------------- #
# VERIFY_SOURCE: lifecycle and lost lease
# --------------------------------------------------------------------------- #


class TestVerifySourceLifecycle(VerifyCase):
    async def test_deleted_document_is_cancelled_without_reading(self):
        from knowledgehub.worker.jobs import Outcome

        db = VerifyDb(document_deleted_at=DELETED)
        outcome = await self.run_work(db)

        self.assertEqual(outcome, Outcome.CANCELLED)
        self.assertEqual(self.files.calls, [], "do not read the file of a Deleted Document")
        cancel = db.committed_with("state='CANCELLED'")
        self.assertIsNotNone(cancel, "the cancel was never committed")
        self.assertTrue(any("last_error_code='DOCUMENT_DELETED'" in sql for sql in cancel))
        self.assertTrue(any(f"lease_token = '{TOKEN}'" in sql for sql in cancel))
        self.assertEqual(db.ran("state='SUCCEEDED'"), [])
        self.assertEqual(db.ran("current_processing_version"), [])

    async def test_deleted_collection_is_cancelled_without_reading(self):
        from knowledgehub.worker.jobs import Outcome

        db = VerifyDb(collection_deleted_at=DELETED)
        outcome = await self.run_work(db)

        self.assertEqual(outcome, Outcome.CANCELLED)
        self.assertEqual(self.files.calls, [])
        self.assertTrue(db.ran("last_error_code='COLLECTION_DELETED'"))
        self.assertEqual(db.ran("state='SUCCEEDED'"), [])

    async def test_deleted_during_the_read_is_cancelled_not_published(self):
        from knowledgehub.worker.jobs import Outcome

        db = VerifyDb()

        def delete_now():
            db.document["document_deleted_at"] = DELETED

        outcome = await self.run_work(db, FakeFiles(db, on_read=delete_now))

        self.assertEqual(outcome, Outcome.CANCELLED)
        self.assertEqual(
            db.ran("state='SUCCEEDED'"),
            [],
            "the Document was deleted after the first check: recheck before publishing",
        )
        self.assertEqual(db.ran("current_processing_version"), [])
        self.assertIsNotNone(db.committed_with("last_error_code='DOCUMENT_DELETED'"))

    async def test_lost_lease_at_publish_writes_nothing_more(self):
        from knowledgehub.worker.jobs import Outcome

        db = VerifyDb(publish_rows=0)
        with self.assertLogs("knowledgehub.worker", level="WARNING") as logs:
            outcome = await self.run_work(db)

        self.assertEqual(outcome, Outcome.LEASE_LOST)
        self.assertEqual(
            db.ran("current_processing_version"),
            [],
            "0 rows changed means another worker or a cancel owns the job: publish nothing",
        )
        self.assertEqual(db.ran("state='CANCELLED'"), [], "a lost job is not ours to cancel")
        self.assertIn("lost lease", "\n".join(logs.output).lower())
        self.assertEqual(db.open_sessions, 0)

    async def test_lost_lease_at_cancel_is_lease_lost(self):
        from knowledgehub.worker.jobs import Outcome

        db = VerifyDb(document_deleted_at=DELETED, cancel_rows=0)
        with self.assertLogs("knowledgehub.worker", level="WARNING"):
            outcome = await self.run_work(db)
        self.assertEqual(outcome, Outcome.LEASE_LOST)


# --------------------------------------------------------------------------- #
# Worker tick around the work
# --------------------------------------------------------------------------- #


class TestTickAroundWork(unittest.IsolatedAsyncioTestCase):
    def make_tick(self, db, work, stop=None):
        from knowledgehub.worker import create_tick

        return create_tick(db, tick_settings(), "host:1", stop or asyncio.Event(), work)

    async def test_worker_error_is_logged_with_its_code_and_nothing_is_written(self):
        from knowledgehub.worker.verify_source import SourceMismatchError

        db = FakeDb(queued=1)

        async def work(job):
            raise SourceMismatchError("size or SHA-256 differs from Registration")

        with self.assertLogs("knowledgehub.worker", level="WARNING") as logs:
            result = await self.make_tick(db, work)()

        self.assertIs(result, True, "the tick handled a job; poll again at once")
        output = "\n".join(logs.output)
        self.assertIn(str(db.claims[0]["id"]), output)
        self.assertIn("SOURCE_MISMATCH", output)
        self.assertEqual(db.releases, [], "T5 writes no failure (T7 does), and no release")

    async def test_unexpected_error_logs_its_type_not_its_message(self):
        db = FakeDb(queued=1)

        async def work(job):
            raise ValueError("C:/storage/KnowledgeHub/secret-path.pdf")

        with self.assertLogs("knowledgehub.worker", level="WARNING") as logs:
            result = await self.make_tick(db, work)()

        self.assertIs(result, True, "an error in the work must not crash the worker")
        output = "\n".join(logs.output)
        self.assertIn("ValueError", output)
        self.assertNotIn("secret-path", output, "messages can hold paths: log the type only")

    async def test_stop_after_a_finished_job_does_not_release_it(self):
        from knowledgehub.worker.jobs import Outcome

        db = FakeDb(queued=1)
        stop = asyncio.Event()

        async def work(job):
            stop.set()  # Ctrl+C đến đúng lúc job vừa publish xong
            return Outcome.PUBLISHED

        await self.make_tick(db, work, stop)()
        self.assertEqual(
            db.releases,
            [],
            "the job already has a final state: release only when work returned no Outcome",
        )


if __name__ == "__main__":
    unittest.main()
