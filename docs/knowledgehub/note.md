1. Settings split (level 2)

Write every SCAFFOLD: line in config.py, then delete the old Settings class and point its callers at the new names. When you're done, test_config.py, TestSettingsSplit and the older suites should all be green.

Create .env.worker next to .env with these keys (values are yours; don't share them):
KNOWLEDGEHUB_DATABASE_URL, KNOWLEDGEHUB_SYSTEM_GRPC_URL, KNOWLEDGEHUB_SYSTEM_GRPC_CA_FILE, KNOWLEDGEHUB_FILE_GRPC_URL, KNOWLEDGEHUB_FILE_GRPC_CA_FILE, KNOWLEDGEHUB_WORKER_CLIENT_ID, KNOWLEDGEHUB_WORKER_CLIENT_SECRET. Don't put the JWT key in it.

2. Worker package (level 1: type it, don't paste)

src/knowledgehub/worker/__init__.py:
"""KnowledgeHub background worker. Start it with `python -m knowledgehub.worker`.

Why this module never imports `knowledgehub.main`: the worker is a separate
process with no HTTP server. Importing the FastAPI app would also pull in the
API settings, and the API settings need the JWT key the worker must never hold.
"""

import asyncio
import logging
import signal
from collections.abc import Awaitable, Callable

from pydantic import ValidationError

from knowledgehub.config import WorkerSettings

logger = logging.getLogger("knowledgehub.worker")

# One iteration of work. T2: does nothing. T3: claims one Processing Job.
Tick = Callable[[], Awaitable[None]]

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
            signal.signal(signum, handler)

    return restore


async def run_worker(
    settings: WorkerSettings, stop: asyncio.Event, tick: Tick
) -> None:
    """Run `tick` until `stop` is set, idling `poll_interval_seconds` between ticks."""
    while not stop.is_set():
        await tick()
        try:
            # Why not asyncio.sleep(poll_interval): a sleep cannot be woken up
            # early, so a stop would wait up to a full interval. Waiting on the
            # event with a timeout returns as soon as stop is set.
            await asyncio.wait_for(stop.wait(), timeout=settings.poll_interval_seconds)
        except TimeoutError:
            pass  # No stop during the idle time: poll again.


async def _idle_tick() -> None:
    # T3 replaces this with "claim one Processing Job".
    return None


async def _run(settings: WorkerSettings) -> None:
    stop = asyncio.Event()
    restore = install_stop_handlers(asyncio.get_running_loop(), stop)
    logger.info(
        "KnowledgeHub worker started (poll every %.1f s)", settings.poll_interval_seconds
    )
    try:
        await run_worker(settings, stop, _idle_tick)
    finally:
        # Why finally: the stop log and handler cleanup must run even if a
        # tick raises. Without a SIGBREAK handler, Aspire's stop would end
        # Python immediately and no finally block would run at all.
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

src/knowledgehub/worker/__main__.py:
# `python -m knowledgehub.worker` runs this file.
from knowledgehub.worker import main

raise SystemExit(main())

Break one line: once everything is green, change loop.call_soon_threadsafe(stop.set) to stop.set(). test_handler_sets_stop_on_the_loop_thread should go red with "stop.set() ran on the signal thread". Then restore the line.

Answer these in your own words:
1. Why does run_worker wait on stop.wait() with a timeout instead of asyncio.sleep?
2. What would happen on an Aspire stop if there were only a SIGINT handler and no SIGBREAK handler?
3. Why must the worker never load .env?

3. Checks

uv run --locked --project src/services/Blocks.KnowledgeHubService python -m unittest discover -s src/services/Blocks.KnowledgeHubService/tests -v   # expected: all OK
uv run --locked --project src/services/Blocks.KnowledgeHubService python -m knowledgehub.worker   # "worker started" → Ctrl+C → "worker stopped", exit 0
& ./test/KnowledgeHub.Check.ps1   # expected: PASSED (no SCAFFOLD: left)

Tell me when it's green. I'll then remove .WithExplicitStart() from the AppHost worker resource. After that you run the live check: start and stop the worker from the Aspire dashboard, record what you see in the log, and watch for both Python resources running uv sync at the same moment. We'll record your 2–3 sentence explanation on #9 and move to T3 (#10).