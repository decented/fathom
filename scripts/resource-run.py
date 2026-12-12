#!/usr/bin/env python3
"""Run one serialized development job with workload-specific resource limits."""
import argparse
from contextlib import ExitStack
import ctypes
import fcntl
import json
import math
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

GIB = 1024 ** 3
DISK_FLOOR = 2 * GIB
MEMORY_FLOOR = 4 * GIB
# Disk entry, memory entry, maximum global net disk decline, timeout seconds.
# These are planning allowances, not measurements of this process's ownership.
PROFILES = {
    'checks': (3, 5, 1, 600),
    'browser': (3, 7.5, 1, 1200),
    'android': (4, 6, 2, 1800),
    'desktop': (10, 6, 8, 3600),
}


def resources():
    disk = os.statvfs('.')
    memory = next(line.split()[1] for line in Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemAvailable:'))
    return disk.f_bavail * disk.f_frsize, int(memory) * 1024


def emit(event, **fields):
    print(json.dumps({'resourceRun': event, **fields}), file=sys.stderr, flush=True)


def positive(value):
    result = float(value)
    if not math.isfinite(result) or result <= 0:
        raise argparse.ArgumentTypeError('must be a finite positive number')
    return result


def reap_descendants():
    # As a Linux subreaper, this runner adopts orphaned descendants even when
    # a browser launches in a different session/group. Only our own unreaped
    # children are signaled: their numeric PIDs cannot yet have been reused.
    children_file = Path(f'/proc/self/task/{os.getpid()}/children')
    count = 0
    while children := children_file.read_text().split():
        for value in children:
            pid = int(value)
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)
            count += 1
    # ECHILD is authoritative even when every adopted child was already a zombie.
    try:
        os.waitpid(-1, os.WNOHANG)
    except ChildProcessError:
        return count
    raise RuntimeError('owned children remain after retirement')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--profile', choices=PROFILES, required=True)
    parser.add_argument('--lock', required=True, help='existing shared heavy-work lock')
    parser.add_argument('--native-lock', help='existing shared native-build lock; required for native profiles')
    parser.add_argument('--timeout', type=positive)
    parser.add_argument('--disk-entry-gib', type=positive, help='increase the profile entry requirement')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command:
        parser.error('a command after -- is required')
    if args.profile in ('android', 'desktop') and not args.native_lock:
        parser.error('native profiles require --native-lock')
    disk_entry, memory_entry, growth_limit, timeout = PROFILES[args.profile]
    disk_entry = max(disk_entry, args.disk_entry_gib or disk_entry) * GIB
    memory_entry *= GIB
    growth_limit *= GIB
    timeout = args.timeout or timeout
    # PR_SET_CHILD_SUBREAPER; fail before admission if ownership cannot be kept.
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'cannot enable child subreaping')
    with ExitStack() as stack:
        # Open existing lock files only: a typo must not create an unrelated lock.
        paths = [args.lock] + ([args.native_lock] if args.native_lock else [])
        for path in paths:
            lock = stack.enter_context(open(path, 'r+'))
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                emit('held', reason='lock-busy')
                return 75
        initial_disk, initial_memory = resources()
        if initial_disk < disk_entry or initial_memory < memory_entry:
            emit('held', reason='admission', disk=initial_disk, memory=initial_memory,
                 diskRequired=disk_entry, memoryRequired=memory_entry)
            return 75
        emit('start', profile=args.profile, disk=initial_disk, memory=initial_memory,
             diskFloor=DISK_FLOOR, memoryFloor=MEMORY_FLOOR, maxNetDiskDecline=growth_limit,
             timeout=timeout)
        interrupted = []
        handlers = {}
        # A closed terminal or coordinating session (SIGHUP) and SIGQUIT are interruptions
        # too: by default they would end this runner, release the lock and leave the
        # command running in its own session. SIGKILL cannot be handled (docs/resource-limits.md).
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT):
            handlers[sig] = signal.signal(sig, lambda number, _frame: interrupted.append(number))
        child = None
        try:
            child = subprocess.Popen(command, start_new_session=True)
            started = time.monotonic()
            reason = None
            while True:
                # Keep the direct child unreaped until all decisions to signal
                # its process group are over. Its PID cannot be reused meanwhile.
                exited = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                disk, memory = resources()
                if interrupted:
                    reason = 'interrupted'
                elif disk < DISK_FLOOR:
                    reason = 'disk-floor'
                elif memory < MEMORY_FLOOR:
                    reason = 'memory-floor'
                elif initial_disk - disk > growth_limit:
                    reason = 'global-net-disk-decline'
                elif time.monotonic() - started >= timeout:
                    reason = 'timeout'
                if reason or exited is not None:
                    break
                time.sleep(1)
            # Retire this command's process group on success too: a command
            # returning must not leave an owned preview server behind the lock.
            # The unreaped leader reserves the group id throughout retirement.
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            retirement = time.monotonic() + 5
            while os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None and time.monotonic() < retirement:
                time.sleep(0.05)
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            code = child.wait()
            reaped = reap_descendants()
            result = (128 + interrupted[0]) if interrupted else 124 if reason == 'timeout' else 75 if reason else code if code >= 0 else 128 - code
            emit('stop' if reason else 'finish', reason=reason, exit=result, commandExit=code,
                 disk=disk, memory=memory, adoptedChildrenReaped=reaped,
                 seconds=round(time.monotonic() - started, 3))
            return result
        finally:
            # An unexpected monitor/read error must also stop the child started here.
            if child is not None and child.returncode is None:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()
            if child is not None:
                reap_descendants()
            for sig, handler in handlers.items():
                signal.signal(sig, handler)


if __name__ == '__main__':
    sys.exit(main())
