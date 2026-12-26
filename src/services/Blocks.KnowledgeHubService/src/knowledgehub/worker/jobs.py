from dataclasses import dataclass
from datetime import timedelta
from enum import StrEnum
from uuid import UUID, uuid4

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from knowledgehub.models import CollectionModel, DocumentModel, ProcessingJobModel


@dataclass(frozen=True)
class ClaimedJob:
    id: UUID
    document_id: UUID
    lease_token: UUID
    attempt: int


def build_claim_job_query(lease_owner: str, lease_token: UUID, lease_seconds: int):
    next_job = (
        select(ProcessingJobModel.id)
        .where(
            ProcessingJobModel.state == "QUEUED",
            ProcessingJobModel.available_at <= func.now(),
        )
        .order_by(ProcessingJobModel.available_at, ProcessingJobModel.created_at)
        .limit(1)
        .with_for_update(skip_locked=True)
        .scalar_subquery()
    )
    return (
        update(ProcessingJobModel)
        .where(
            ProcessingJobModel.id == next_job,
        )
        .values(
            state="RUNNING",
            stage="VERIFY_SOURCE",
            attempt=ProcessingJobModel.attempt + 1,
            lease_owner=lease_owner,
            lease_token=lease_token,
            lease_until=func.now() + timedelta(seconds=lease_seconds),
            started_at=func.coalesce(ProcessingJobModel.started_at, func.now()),
        )
        .returning(
            ProcessingJobModel.id,
            ProcessingJobModel.document_id,
            ProcessingJobModel.lease_token,
            ProcessingJobModel.attempt,
        )
        .execution_options(synchronize_session=False)
    )


def build_release_job_query(job_id: UUID, lease_token: UUID):
    return (
        update(ProcessingJobModel)
        .where(
            ProcessingJobModel.id == job_id,
            ProcessingJobModel.lease_token == lease_token,
        )
        .values(
            state="QUEUED",
            attempt=ProcessingJobModel.attempt - 1,
            lease_owner=None,
            lease_token=None,
            lease_until=None,
        )
        .execution_options(synchronize_session=False)
    )


async def claim_job(
    session_factory: async_sessionmaker[AsyncSession],
    lease_owner: str,
    lease_seconds: int,
) -> ClaimedJob | None:
    query = build_claim_job_query(lease_owner, uuid4(), lease_seconds)

    async with session_factory.begin() as session:
        row = (await session.execute(query)).one_or_none()
    if row is None:
        return None
    return ClaimedJob(
        id=row.id,
        document_id=row.document_id,
        lease_token=row.lease_token,
        attempt=row.attempt,
    )


async def release_job(
    session_factory: async_sessionmaker[AsyncSession], job: ClaimedJob
) -> bool:
    async with session_factory.begin() as session:
        result = await session.execute(build_release_job_query(job.id, job.lease_token))
        return result.rowcount == 1


class Outcome(StrEnum):
    """How a job's work ended. None (no Outcome) means: not finished, release it."""

    PUBLISHED = "PUBLISHED"
    CANCELLED = "CANCELLED"
    LEASE_LOST = "LEASE_LOST"


def build_lifecycle_query(document_id: UUID):
    return (
        select(
            DocumentModel.storage_key.label("storage_key"),
            DocumentModel.size_bytes.label("size_bytes"),
            DocumentModel.source_sha256.label("source_sha256"),
            # Why labels: both tables have deleted_at; without a label the row
            # cannot tell which one was deleted
            DocumentModel.deleted_at.label("document_deleted_at"),
            CollectionModel.deleted_at.label("collection_deleted_at"),
        )
        .join(CollectionModel, CollectionModel.id == DocumentModel.collection_id)
        .where(
            DocumentModel.id == document_id,
        )
        # Why FOR SHARE: if a delete is running, we wait for it and then read its
        # result; a delete that starts after us waits until our publish commits.
        # Not SKIP LOCKED: skipping the row would skip the check itself
        .with_for_update(read=True, of=(DocumentModel, CollectionModel))
    )


def build_publish_query(job_id: UUID, lease_token: UUID):
    return (
        update(ProcessingJobModel)
        .where(
            ProcessingJobModel.id == job_id,
            # Why the lease token (fencing): if our lease expired and another
            # worker reclaimed the job, or the owner canceled it, the token in
            # the row is different or NULL, so this matches 0 rows.
            ProcessingJobModel.lease_token == lease_token,
        )
        .values(
            state="SUCCEEDED",
            finished_at=func.now(),
            updated_at=func.now(),
            lease_owner=None,
            lease_token=None,
            lease_until=None,
        )
        # Why RETURNING: we learn which version to publish only if we still
        # held the lease. No row back = nothing to publish
        .returning(
            ProcessingJobModel.document_id, ProcessingJobModel.processing_version
        )
        .execution_options(synchronize_session=False)
    )


def build_set_current_version_query(document_id: UUID, processing_version: int):
    return (
        update(DocumentModel)
        .where(
            DocumentModel.id == document_id,
        )
        .values(
            current_processing_version=processing_version,
            updated_at=func.now(),
        )
        .execution_options(synchronize_session=False)
    )


def build_cancel_claimed_job_query(job_id: UUID, lease_token: UUID, error_code: str):
    return (
        update(ProcessingJobModel)
        .where(
            ProcessingJobModel.id == job_id,
            ProcessingJobModel.lease_token == lease_token,
        )
        .values(
            state="CANCELLED",
            last_error_code=error_code,
            last_error_at=func.now(),
            finished_at=func.now(),
            updated_at=func.now(),
            lease_owner=None,
            lease_token=None,
            lease_until=None,
        )
        .execution_options(synchronize_session=False)
    )
