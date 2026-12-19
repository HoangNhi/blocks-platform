"""KnowledgeHub background worker. Start it with `python -m knowledgehub.worker`.

Why this module never imports `knowledgehub.main`: the worker is a separate
process with no HTTP server. Importing the FastAPI app would also pull in the
API settings, and the API settings need the JWT key the worker must never hold.
"""

import asyncio
import logging
import os
import signal
import socket
from collections.abc import Awaitable, Callable

from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from knowledgehub.config import WorkerSettings
from knowledgehub.database import create_db_engine, create_session_factory
from knowledgehub.worker.jobs import ClaimedJob, claim_job, release_job

logger = logging.getLogger("knowledgehub.worker")

# One iteration of work: True = handled a job (poll again at once), False = idle.
Tick = Callable[[], Awaitable[bool]]

Work = Callable[[ClaimedJob], Awaitable[None]]

# Why two signals: SIGINT is Ctrl+C in a terminal. On Windows, Aspire stops a
# Python process with CTRL_BREAK, which Python sees as SIGBREAK. SIGBREAK
# exists only on Windows, so look it up with getattr.
STOP_SIGNALS = tuple(
    s for s in (signal.SIGINT, getattr(signal, "SIGBREAK", None)) if s is not None
)


def install_stop_handlers(
    loop: asyncio.AbstractEventLoop, stop: asyncio.Event
) -> Callable[[], None]:
    """Make SIGINT/SIGBREAK set `stop`. Returns a function that undoes it."""
    previous = {}

    def handle(signum, frame):
        # Why not `stop.set()` here: a signal handler can run at any moment,
        # even in the middle of the event loop's own code. asyncio objects are
        # not safe to touch from there. call_soon_threadsafe only queues the
        # call and wakes the loop; the loop then runs stop.set() itself.
        loop.call_soon_threadsafe(stop.set)

    # Why signal.signal and not loop.add_signal_handler: the second one raises
    # NotImplementedError on Windows.
    for signum in STOP_SIGNALS:
        previous[signum] = signal.signal(signum, handle)

    def restore():
        for signum, handler in previous.items():
            signal.signal(signum, handler)

    return restore


async def run_worker(settings: WorkerSettings, stop: asyncio.Event, tick: Tick) -> None:
    """Run `tick` until `stop` is set, idling `poll_interval_seconds` between ticks."""
    while not stop.is_set():
        tick_result = await tick()
        if tick_result:
            continue
        try:
            # Why not asyncio.sleep(poll_interval): a sleep cannot be woken up
            # early, so a stop would wait up to a full interval. Waiting on the
            # event with a timeout returns as soon as stop is set.
            await asyncio.wait_for(stop.wait(), timeout=settings.poll_interval_seconds)
        except TimeoutError:
            pass  # No stop during the idle time: poll again.


def create_tick(
    session_factory: async_sessionmaker[AsyncSession],
    settings: WorkerSettings,
    lease_owner: str,
    stop: asyncio.Event,
    work: Work,
) -> Tick:
    """Build the tick: claim one Processing Job, work on it, release it on stop."""

    async def tick() -> bool:
        try:
            job = await claim_job(session_factory, lease_owner, settings.lease_seconds)
        except Exception as exc:
            logger.warning("KnowledgeHub worker claim failed: %s", type(exc).__name__)
            return False

        if job is None:
            return False
        logger.info(
            "KnowledgeHub worker working on job %s (attempt %d)", job.id, job.attempt
        )
        await work(job)
        if stop.is_set():
            released = await release_job(session_factory, job)
            if not released:
                logger.warning(
                    "KnowledgeHub worker lost lease on job %s while stopping", job.id
                )
        return True

    return tick


async def _run(settings: WorkerSettings) -> None:
    stop = asyncio.Event()
    engine = create_db_engine(settings.database_url.get_secret_value())
    session_factory = create_session_factory(engine)

    lease_owner = f"{socket.gethostname()}:{os.getpid()}"[:100]

    async def hold(job):
        await stop.wait()

    create_tick_func = create_tick(session_factory, settings, lease_owner, stop, hold)
    restore = install_stop_handlers(asyncio.get_running_loop(), stop)
    logger.info(
        "KnowledgeHub worker started (poll every %.1f s)",
        settings.poll_interval_seconds,
    )
    try:
        await run_worker(settings, stop, create_tick_func)
    finally:
        # Why finally: the stop log and handler cleanup must run even if a
        # tick raises. Without a SIGBREAK handler, Aspire's stop would end
        # Python immediately and no finally block would run at all.
        await engine.dispose()
        restore()
        logger.info("KnowledgeHub worker stopped")


def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    try:
        settings = WorkerSettings()
    except ValidationError as exc:
        # Why print the error: misconfiguration must be visible at once.
        # hide_input_in_errors=True keeps values (the secret) out of it; only
        # field names such as worker_client_secret appear.
        logger.error("KnowledgeHub worker refused to start: invalid settings\n%s", exc)
        return 2
    asyncio.run(_run(settings))
    return 0
