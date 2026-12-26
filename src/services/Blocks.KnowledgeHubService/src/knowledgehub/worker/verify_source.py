"""VERIFY_SOURCE: the one Processing stage of P04 (ticket T5, #12).

The worker rechecks that the Document and its Collection are active, reads
the Original File with its service token, checks the size and SHA-256 recorded
at Registration, and publishes with a fenced update in one transaction.
"""

import hashlib
import logging

from knowledgehub.worker.jobs import (
    Outcome,
    build_cancel_claimed_job_query,
    build_lifecycle_query,
    build_publish_query,
    build_set_current_version_query,
)
from knowledgehub.worker.service_token import WorkerError

logger = logging.getLogger("knowledgehub.worker.verify_source")


class SourceMismatchError(WorkerError):
    code = "SOURCE_MISMATCH"
    retryable = False


def check_source(content: bytes, size_bytes: int, source_sha256: str) -> None:
    """Raise SourceMismatchError unless `content` is the file Registration recorded."""
    if len(content) != size_bytes:
        raise SourceMismatchError(
            f"file size mismatch: expected {size_bytes}, got {len(content)}"
        )
    actual_sha256 = hashlib.sha256(content).hexdigest()
    if actual_sha256.lower() != source_sha256.lower():
        raise SourceMismatchError("file SHA-256 mismatch")


def _cancel_code(row) -> str | None:
    if row.document_deleted_at is not None:
        return "DOCUMENT_DELETED"
    if row.collection_deleted_at is not None:
        return "COLLECTION_DELETED"
    return None


def create_verify_source(session_factory, file_client, token_provider):
    async def cancel(session, job, code: str) -> Outcome:
        result = await session.execute(
            build_cancel_claimed_job_query(job.id, job.lease_token, code)
        )
        if result.rowcount != 1:
            # Fenced: someone else owns the job now. It is not ours to cancel.
            logger.warning("lost lease on job %s", job.id)
            return Outcome.LEASE_LOST
        return Outcome.CANCELLED

    async def work(job) -> Outcome:
        # 1. Short check: never read the file of a Deleted Document.
        async with session_factory.begin() as session:
            row = (await session.execute(build_lifecycle_query(job.document_id))).one()
            code = _cancel_code(row)
            if code:
                return await cancel(session, job, code)

        # 2. Slow work with no transaction open: a held connection here would
        # block the pool for as long as FileService takes.
        token = await token_provider.get_token()
        content = await file_client.read_original(token, row.storage_key)
        check_source(content, row.size_bytes, row.source_sha256)

        # 3. Publish: recheck, fenced update and version in ONE transaction.
        # The check in step 1 can be stale by now (deleted during the read).
        async with session_factory.begin() as session:
            row = (await session.execute(build_lifecycle_query(job.document_id))).one()
            code = _cancel_code(row)
            if code:
                return await cancel(session, job, code)

            published = (
                await session.execute(build_publish_query(job.id, job.lease_token))
            ).one_or_none()
            if published is None:
                logger.warning("lost lease on job %s", job.id)
                return Outcome.LEASE_LOST
            await session.execute(
                build_set_current_version_query(
                    published.document_id, published.processing_version
                )
            )
        return Outcome.PUBLISHED

    return work
