"""P04 T1 (#8) red tests: Registration queues a Processing Job.

These tests only use public boundaries: the SQLAlchemy mappings, query
builders compiled to PostgreSQL SQL, `commit_finalized_reference`, the DTO
and the HTTP list endpoint. They do not fix how you write the internals.
"""

from datetime import datetime, timezone
from pathlib import Path
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import httpx
import jwt
from pydantic import SecretStr
from sqlalchemy.dialects import postgresql

from knowledgehub.config import ApiSettings
from knowledgehub.database import get_db_session
from knowledgehub.documents import (
    build_list_documents_query,
    build_queue_first_processing_job,
    commit_finalized_reference,
)
from knowledgehub.file_service import get_file_service_client
from knowledgehub.identity import get_settings
from knowledgehub.main import app
from knowledgehub.models import DocumentModel, ProcessingJobModel
from knowledgehub.permission import get_permission_client
from knowledgehub.schemas import DocumentResponse


def _compile_pg(stmt) -> str:
    return str(
        stmt.compile(
            dialect=postgresql.dialect(),
            compile_kwargs={"literal_binds": True},
        )
    )


def _registered_doc(**fields) -> DocumentModel:
    now = datetime.now(timezone.utc)
    values = dict(
        id=uuid4(),
        collection_id=uuid4(),
        upload_session_id=uuid4(),
        title="guide",
        original_filename="guide.pdf",
        file_extension=".pdf",
        content_type="application/pdf",
        declared_size_bytes=512,
        file_id=uuid4(),
        storage_key="KnowledgeHub/Documents/x/y.pdf",
        size_bytes=512,
        source_sha256="a" * 64,
        registration_status="REGISTERED",
        cleanup_status="NOT_REQUESTED",
        created_at=now,
        updated_at=now,
        registered_at=now,
    )
    values.update(fields)
    return DocumentModel(**values)


def _job(document: DocumentModel, **fields) -> ProcessingJobModel:
    now = datetime.now(timezone.utc)
    values = dict(
        id=uuid4(),
        document_id=document.id,
        collection_id=document.collection_id,
        owner_id=uuid4(),
        processing_version=1,
        source_sha256=document.source_sha256,
        state="QUEUED",
        stage=None,
        attempt=0,
        max_attempts=5,
        available_at=now,
        last_error_code=None,
        created_at=now,
        updated_at=now,
    )
    values.update(fields)
    return ProcessingJobModel(**values)


class TestProcessingJobMapping(unittest.TestCase):
    """The mapping must match the reviewed SQL (database-first)."""

    def test_processing_jobs_table_columns(self):
        table = ProcessingJobModel.__table__
        self.assertEqual(table.schema, "public")
        self.assertEqual(table.name, "processing_jobs")
        expected = {
            "id", "document_id", "collection_id", "owner_id",
            "processing_version", "source_sha256",
            "state", "stage", "attempt", "max_attempts", "available_at",
            "lease_owner", "lease_token", "lease_until",
            "last_error_code", "last_error_at",
            "created_at", "updated_at", "started_at", "finished_at",
        }
        self.assertEqual(set(table.columns.keys()), expected)
        self.assertEqual([c.name for c in table.primary_key.columns], ["id"])

    def test_documents_has_p04_columns(self):
        columns = DocumentModel.__table__.columns
        for name in ("current_processing_version", "cleanup_attempts", "cleanup_next_at"):
            self.assertIn(name, columns, name)
        self.assertTrue(columns["current_processing_version"].nullable)
        self.assertFalse(columns["cleanup_attempts"].nullable)


class TestQueueFirstProcessingJob(unittest.IsolatedAsyncioTestCase):
    def test_insert_builds_version_one_queued_job_with_on_conflict(self):
        doc = _registered_doc()
        owner_id = uuid4()

        sql = _compile_pg(build_queue_first_processing_job(doc, owner_id))

        self.assertIn("INSERT INTO public.processing_jobs", sql)
        self.assertIn(str(doc.id), sql)
        self.assertIn(str(doc.collection_id), sql)
        self.assertIn(str(owner_id), sql)
        self.assertIn("'QUEUED'", sql)
        self.assertIn("a" * 64, sql)
        # The job's own id must be a fresh, non-empty UUID.
        self.assertNotIn("00000000-0000-0000-0000-000000000000", sql)
        # Idempotency: a second insert for the same (document, version) does nothing.
        self.assertIn("ON CONFLICT", sql)
        self.assertIn("DO NOTHING", sql)

    def test_version_is_one(self):
        stmt = build_queue_first_processing_job(_registered_doc(), uuid4())
        params = stmt.compile(dialect=postgresql.dialect()).params
        self.assertEqual(params.get("processing_version"), 1)

    # --- commit_finalized_reference: the insert happens in the SAME transaction ---
    # Kỹ thuật: session giả (AsyncMock). Lần execute thứ nhất trả về cặp
    # (document, collection) cho câu SELECT ... FOR UPDATE; các lần sau trả về
    # MagicMock rỗng. Sau đó ta đọc lại các câu lệnh đã được truyền vào execute.

    @staticmethod
    def _session(doc, col):
        session = AsyncMock()
        session.execute = AsyncMock(
            side_effect=[
                MagicMock(one_or_none=MagicMock(return_value=(doc, col))),
                MagicMock(),
                MagicMock(),
            ]
        )
        return session

    @staticmethod
    def _finalized():
        return SimpleNamespace(
            file_id=uuid4(),
            storage_key="KnowledgeHub/Documents/x/y.pdf",
            size_bytes=512,
            source_sha256="B" * 64,
        )

    def _executed_sql(self, session):
        return [_compile_pg(call.args[0]) for call in session.execute.await_args_list]

    async def test_registered_branch_queues_first_job(self):
        attempt_id = uuid4()
        owner_id = uuid4()
        doc = _registered_doc(
            registration_status="REGISTERING",
            registration_attempt_id=attempt_id,
            file_id=None, storage_key=None, size_bytes=None, source_sha256=None,
            registered_at=None,
        )
        col = SimpleNamespace(id=doc.collection_id, deleted_at=None)
        session = self._session(doc, col)

        result = await commit_finalized_reference(
            session, doc.id, owner_id, attempt_id, self._finalized()
        )

        self.assertIs(result, doc)
        self.assertEqual(doc.registration_status, "REGISTERED")
        inserts = [s for s in self._executed_sql(session) if "INSERT INTO public.processing_jobs" in s]
        self.assertEqual(len(inserts), 1)
        # The job records the SHA-256 that Registration just stored (lower case).
        self.assertIn("b" * 64, inserts[0])
        self.assertIn(str(owner_id), inserts[0])
        session.commit.assert_not_called()  # the route commits once, for both changes

    async def test_parent_deleted_branch_queues_nothing(self):
        attempt_id = uuid4()
        doc = _registered_doc(
            registration_status="REGISTERING",
            registration_attempt_id=attempt_id,
            file_id=None, storage_key=None, size_bytes=None, source_sha256=None,
        )
        col = SimpleNamespace(id=doc.collection_id, deleted_at=datetime.now(timezone.utc))
        session = self._session(doc, col)

        await commit_finalized_reference(session, doc.id, uuid4(), attempt_id, self._finalized())

        self.assertEqual(doc.registration_status, "PARENT_DELETED_RETAINED")
        self.assertFalse(
            any("processing_jobs" in s for s in self._executed_sql(session))
        )

    async def test_stale_attempt_queues_nothing(self):
        doc = _registered_doc(
            registration_status="REGISTERING",
            registration_attempt_id=uuid4(),
        )
        col = SimpleNamespace(id=doc.collection_id, deleted_at=None)
        session = self._session(doc, col)

        result = await commit_finalized_reference(
            session, doc.id, uuid4(), uuid4(), self._finalized()
        )

        self.assertIsNone(result)
        self.assertFalse(
            any("processing_jobs" in s for s in self._executed_sql(session))
        )


class TestListAttachesLatestJob(unittest.TestCase):
    def test_list_query_uses_lateral_latest_job_and_keeps_owner_filters(self):
        sql = _compile_pg(build_list_documents_query(uuid4(), uuid4(), page_index=1, page_size=20))

        self.assertIn("LEFT OUTER JOIN LATERAL", sql)
        self.assertIn("public.processing_jobs", sql)
        self.assertIn("processing_version DESC", sql)
        self.assertIn("LIMIT 1", sql)
        # P03 guarantees must stay.
        self.assertIn("public.collections.owner_id =", sql)
        self.assertIn("public.collections.deleted_at IS NULL", sql)
        self.assertIn("public.documents.deleted_at IS NULL", sql)
        self.assertIn(
            "ORDER BY public.documents.created_at DESC, public.documents.id DESC", sql
        )


class TestProcessingDto(unittest.TestCase):
    def test_registered_document_with_job(self):
        doc = _registered_doc()
        job = _job(doc, state="RUNNING", stage="VERIFY_SOURCE", attempt=2,
                   processing_version=3, last_error_code="FILE_SERVICE_UNAVAILABLE")

        processing = DocumentResponse.from_model(doc, job).model_dump()["Processing"]

        self.assertEqual(processing["State"], "RUNNING")
        self.assertEqual(processing["Stage"], "VERIFY_SOURCE")
        self.assertEqual(processing["Attempt"], 2)
        self.assertEqual(processing["MaxAttempts"], 5)
        self.assertEqual(processing["ErrorCode"], "FILE_SERVICE_UNAVAILABLE")
        self.assertEqual(processing["Version"], 3)
        self.assertEqual(processing["UpdatedAt"], job.updated_at.isoformat())

    def test_registered_document_without_job_reports_queued(self):
        doc = _registered_doc()

        processing = DocumentResponse.from_model(doc).model_dump()["Processing"]

        self.assertEqual(processing["State"], "QUEUED")
        self.assertIsNone(processing["Stage"])
        self.assertEqual(processing["Attempt"], 0)
        self.assertEqual(processing["MaxAttempts"], 5)
        self.assertIsNone(processing["ErrorCode"])
        self.assertIsNone(processing["Version"])

    def test_document_that_is_not_registered_has_no_processing(self):
        for status in ("AWAITING_UPLOAD", "REGISTERING", "REGISTRATION_FAILED"):
            doc = _registered_doc(registration_status=status)
            self.assertIsNone(
                DocumentResponse.from_model(doc).model_dump()["Processing"], status
            )


class TestListEndpointReturnsProcessing(unittest.IsolatedAsyncioTestCase):
    # Same setup as test_document_endpoints: real ApiSettings, fake permission/DB.
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        ca_file = Path(self.temp_dir.name) / "ca.pem"
        fixture_ca = Path(__file__).resolve().parent / "fixtures" / "test_ca.pem"
        ca_file.write_text(fixture_ca.read_text(encoding="utf-8"), encoding="utf-8")
        self.secret = "12345678901234567890123456789012"
        self.actor = uuid4()
        self.mock_settings = ApiSettings(
            _env_file=None,
            jwt_key=SecretStr(self.secret),
            jwt_issuer="BlocksStudio",
            jwt_audience="BlocksWeb",
            system_grpc_url="https://localhost:7073",
            system_grpc_ca_file=ca_file,
            file_grpc_url="https://localhost:7074",
            file_grpc_ca_file=ca_file,
            permission_timeout_seconds=3.0,
            database_url=SecretStr("postgresql+asyncpg://dev:secret@localhost:5432/knowledgehub"),
        )
        self.mock_perm = MagicMock()
        self.mock_perm.check_permission = AsyncMock(return_value=True)

        async def _override_db():
            yield AsyncMock()

        app.dependency_overrides[get_settings] = lambda: self.mock_settings
        app.dependency_overrides[get_permission_client] = lambda: self.mock_perm
        app.dependency_overrides[get_file_service_client] = lambda: AsyncMock()
        app.dependency_overrides[get_db_session] = _override_db
        self.settings_patcher = patch("knowledgehub.main.get_settings", return_value=self.mock_settings)
        self.settings_patcher.start()

    def tearDown(self):
        self.settings_patcher.stop()
        app.dependency_overrides.clear()
        self.temp_dir.cleanup()

    def _token(self):
        now = int(time.time())
        return jwt.encode(
            {"name": str(self.actor), "unique_name": "user", "iss": "BlocksStudio",
             "aud": "BlocksWeb", "exp": now + 3600, "nbf": now - 10},
            self.secret, algorithm="HS256",
        )

    async def test_list_items_carry_processing_from_latest_job(self):
        col_id = uuid4()
        with_job = _registered_doc(collection_id=col_id)
        without_job = _registered_doc(collection_id=col_id)
        job = _job(with_job, state="RUNNING", stage="VERIFY_SOURCE", attempt=1)

        # list_documents now returns (document, latest job or None) pairs.
        with (
            patch("knowledgehub.collections.get_collection",
                  AsyncMock(return_value=SimpleNamespace(id=col_id))),
            patch("knowledgehub.document_routes.list_documents",
                  AsyncMock(return_value=([(with_job, job), (without_job, None)], 2))),
        ):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                resp = await client.get(
                    f"/api/knowledgehub/collections/{col_id}/documents",
                    headers={"Authorization": f"Bearer {self._token()}"},
                )

        body = resp.json()
        self.assertTrue(body["Success"], body)
        items = body["Data"]["Data"]
        self.assertEqual(items[0]["Processing"]["State"], "RUNNING")
        self.assertEqual(items[0]["Processing"]["Stage"], "VERIFY_SOURCE")
        self.assertEqual(items[1]["Processing"]["State"], "QUEUED")
        UUID(items[0]["Id"])


if __name__ == "__main__":
    unittest.main()
