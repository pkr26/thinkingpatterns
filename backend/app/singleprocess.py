"""Hold a host-local lock for a deployment whose rate limits, user locks and processing
keys live in process memory. PostgreSQL deployments also acquire a database advisory
lock during startup.
"""

from __future__ import annotations

import errno
import fcntl
import hashlib
import logging
import os
import tempfile
from types import TracebackType

from sqlalchemy.engine import URL, make_url

logger = logging.getLogger("mindpattern")

LOCK_DIR_ENV = "MINDPATTERN_LOCK_DIR"

# Track the open descriptor and acquisition count per lock path so overlapping lifespans in
# one process can safely share the lock.
_held: dict[str, tuple[int, int]] = {}


class MultipleWorkersError(RuntimeError):
    """Another process is already serving this deployment."""


class LockPathError(RuntimeError):
    """The lock path exists but is not a safe regular file to lock."""


def _normalized_database_url(database_url: str) -> str:
    """Normalize equivalent database URLs before deriving the deployment lock identity."""
    try:
        url = make_url(database_url)
    except Exception:
        return database_url
    host = url.host
    if host is not None and host in ("localhost", "127.0.0.1", "::1"):
        host = "127.0.0.1"
    port = url.port
    if port is None and url.get_backend_name() == "postgresql":
        port = 5432
    database = url.database
    if url.get_backend_name() == "sqlite" and database:
        database = os.path.normpath(database)
    return URL.create(
        drivername=url.drivername,
        username=url.username,
        password=url.password,
        host=host,
        port=port,
        database=database,
        query=dict(sorted(url.query.items())),
    ).render_as_string(hide_password=False)


def _lock_dir() -> str:
    """A directory only this uid can write to.

    ``MINDPATTERN_LOCK_DIR`` wins when set (deployments on shared hosts
    should point it at a persistent private directory); the default is a
    per-uid 0700 subdir of the temp directory, so other local users can
    neither create nor read the lock file.
    """
    override = os.environ.get(LOCK_DIR_ENV, "").strip()
    if override:
        base = override
        os.makedirs(base, mode=0o700, exist_ok=True)
    else:
        base = os.path.join(tempfile.gettempdir(), f"mindpattern-{os.getuid()}")
        os.makedirs(base, mode=0o700, exist_ok=True)
    # makedirs' mode is only applied at creation: tighten a pre-existing
    # directory too, best-effort (a shared host may have created it looser).
    try:
        os.chmod(base, 0o700)
    except OSError:
        logger.warning("could not tighten permissions on lock dir %r", base)
    return base


def _lock_path(token_secret: str, database_url: str) -> str:
    digest = hashlib.sha256(
        f"mindpattern:{token_secret}:{_normalized_database_url(database_url)}".encode("utf-8")
    ).hexdigest()[:24]
    return os.path.join(_lock_dir(), f"mindpattern-single-{digest}.lock")


def acquire_single_process_lock(token_secret: str, database_url: str) -> str:
    """Raise MultipleWorkersError if another process holds the deployment."""
    path = _lock_path(token_secret, database_url)
    held = _held.get(path)
    if held is not None:
        # Release the process lock only after the last overlapping owner exits.
        _held[path] = (held[0], held[1] + 1)
        return path
    try:
        fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise LockPathError(
                f"single-process lock path {path!r} is a symlink; refusing to "
                "lock or truncate it. Remove the symlink (or set "
                f"{LOCK_DIR_ENV} to a private directory) and restart."
            ) from exc
        raise
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        raise MultipleWorkersError(
            "another worker/process is already serving this deployment: the "
            "rate limiter, per-user locks, and processing-session keystore "
            "are all in-process (see locks.py / cache.py / enclave.py). Run "
            "ONE worker per instance; put shared counters/locks in Redis &c. "
            "before ever scaling horizontally."
        ) from None
    # Unlink detection (best-effort, at boot): if the path no longer leads
    # to our inode somebody removed the lock file after a previous run
    # acquired it — a tmp-cleaner pattern that would let the NEXT boot
    # silently fragment every in-process guarantee. Loud warning, not a
    # crash: this process holds a valid exclusive lock on a live inode.
    try:
        if os.stat(path).st_ino != os.fstat(fd).st_ino:
            logger.warning(
                "single-process lock path %r no longer names the locked "
                "inode; an external unlinked it — a second boot could now "
                "fragment in-process guarantees. Point %s at a persistent "
                "directory.",
                path,
                LOCK_DIR_ENV,
            )
    except OSError:
        pass
    try:
        os.ftruncate(fd, 0)
        identity = f"pid={os.getpid()}\n".encode()
        if os.write(fd, identity) != len(identity):
            raise OSError("could not write complete single-process lock identity")
    except BaseException:
        # The registry takes custody only after the identity is complete.
        # A failed boot must release the kernel lock so a retry can acquire it.
        os.close(fd)
        raise
    _held[path] = (fd, 1)
    return path


def release_single_process_lock(token_secret: str, database_url: str) -> None:
    path = _lock_path(token_secret, database_url)
    held = _held.get(path)
    if held is None:
        return
    fd, refs = held
    if refs > 1:
        # Inner scope of an overlapping acquisition: only drop the count.
        # The flock must outlive every scope that entered under it.
        _held[path] = (fd, refs - 1)
        return
    del _held[path]
    try:
        fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


class single_process_guard:
    """Context manager wrapper for the lifespan."""

    def __init__(self, token_secret: str, database_url: str) -> None:
        self._token_secret = token_secret
        self._database_url = database_url

    def __enter__(self) -> "single_process_guard":
        acquire_single_process_lock(self._token_secret, self._database_url)
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        release_single_process_lock(self._token_secret, self._database_url)
