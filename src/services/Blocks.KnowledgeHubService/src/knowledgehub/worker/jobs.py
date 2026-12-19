from dataclasses import dataclass
from datetime import timedelta
from uuid import UUID, uuid4

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from knowledgehub.models import ProcessingJobModel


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
