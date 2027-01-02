#!/bin/sh
# Hardened host adapter for the Redblue TextMate module.
#
# The adapter is pinned to an absolute Python interpreter (/usr/bin/python3 -I
# -S -B: isolated mode, no site/site-packages, no bytecode writes) instead of
# resolving validation or locking tools through the caller's PATH. The POSIX-sh
# launcher scrubs the environment with `/usr/bin/env -i` and clears every
# dynamic-loader/AUDIT/preload variable before the host interpreter starts, so
# glibc cannot inject code (LD_PRELOAD/LD_AUDIT/LD_LIBRARY_PATH/GCONV_PATH/
# GLIBC_TUNABLES/etc.) ahead of adapter validation or the pin checks. Only an
# explicit allowlist of adapter inputs is reconstructed inside the clean Python
# environment. The Python installation itself is assumed immutable and
# root-owned; the adapter verifies immediately after loading builtins/sys/os
# (and again after all imports) that no sys.path entry, interpreter prefix, or
# loaded stdlib/extension module lives on a writable or non-root path, so
# attacker-writable stdlib/site-packages/extension directories cannot execute
# code before validation.
# The tiny POSIX-sh launcher avoids bash startup hooks (BASH_ENV) and does not
# consult PATH before the pinned isolated interpreter starts.
# Python's in-process UTF-8/NUL/U+FFFD validation, descriptor-based opens
# (O_NOFOLLOW|O_NONBLOCK + fstat, relative to a verified directory fd), and
# flock(2) serialization provide the host boundary without trusting PATH at
# all. The child runtime environment is default-deny: only a pinned system PATH and
# validated locale values are forwarded, so loader/locale/temp/node/bundler
# hijack variables and host knobs cannot influence runtime subprocesses.
# The `runtime_pins.sha256` file alongside this adapter is mandatory and pins
# exact SHA-256 identities for every allowed runtime path. The deployment-only
# policy itself is compiled unconditionally into this production adapter
# (`DEPLOYMENT_ONLY_POLICY = True`); a mutable pin file can only *tighten* the
# policy via its marker, never strip/relax it. Both the default candidate set
# and an explicit TEXTMATE_HOST_RB override are pinned-only: an unlisted or
# non-canonical explicit path fails closed, so caller environment can never
# substitute an arbitrary executable. When the adapter is installed in a
# deployed root-owned/canonical location, the root-owned pin file
# /usr/local/etc/textmate/runtime_pins.sha256 is mandatory (fail closed if
# absent); the adjacent pin file is only accepted for non-deployed checkouts.
#
# Enforced contract:
#   * request bytes are opened with O_NOFOLLOW|O_NONBLOCK, verified regular and
#     owned by the current user, re-verified by descriptor/path identity after
#     reading, and copied into a sealed memfd snapshot;
#   * invalid UTF-8 -> exit 3, U+FFFD marker -> exit 4, embedded NUL -> exit 5;
#     (fixed contract: no environment variable can override failure exit codes);
#   * request/runtime/lock directories must be private user-owned 0700 paths
#     with an ancestor chain owned by this user or root (only a root-owned
#     sticky temp ancestor such as /tmp is permitted to be writable);
#   * the host lock file is itself opened with O_NOFOLLOW|O_NONBLOCK and
#     verified by fstat/path inode, and the containing private directory is
#     also flocked so unlink/recreate of the lock file cannot defeat
#     serialization;
#   * the runtime executes a sealed, unlinked memfd bundle containing the
#     pinned allowlisted textmate module plus the pinned request bytes, from an
#     unlinked empty private working directory. No request-dir or CWD module
#     shadow tree is consulted, and no mutable execution-view path exists for
#     a same-user actor to swap after validation.
set -eu
umask 077
# Clear dynamic-loader variables in the shell before executing /usr/bin/env so
# even the env helper itself is not preloaded/audited. `env -i` then guarantees
# no other caller environment reaches the host Python process.
unset LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH LD_DEBUG LD_DEBUG_OUTPUT \
  LD_DYNAMIC_WEAK LD_ORIGIN_PATH LD_PROFILE LD_PROFILE_OUTPUT LD_SHOW_AUXV \
  LD_TRACE_LOADED_OBJECTS LD_VERBOSE LD_WARN LD_BIND_NOW LD_BIND_NOT \
  LD_HWCAP_MASK LD_ASSUME_KERNEL LD_USE_LOAD_BIAS LD_POINTER_GUARD \
  LD_LIBRARY_PATH_FDS LD_EXEC_PATH LD_SO_CACHE GCONV_PATH GLIBC_TUNABLES \
  PYTHONPATH PYTHONHOME PYTHONSTARTUP PYTHONUSERBASE PYTHONINSPECT \
  PYTHONBREAKPOINT PYTHONWARNINGS || true
# Forward only the adapter's explicit input allowlist. Unset variables are
# marked with __TM_HAS_* flags so Python restores exact absent-vs-empty
# semantics; none of these names are consumed by glibc/Python startup.
_tm_a_has_lang="$(if [ "${LANG+x}" = x ]; then printf 1; else printf 0; fi)"
_tm_a_has_lc_all="$(if [ "${LC_ALL+x}" = x ]; then printf 1; else printf 0; fi)"
_tm_a_has_lc_ctype="$(if [ "${LC_CTYPE+x}" = x ]; then printf 1; else printf 0; fi)"
_tm_a_has_xdg="$(if [ "${XDG_RUNTIME_DIR+x}" = x ]; then printf 1; else printf 0; fi)"
_tm_a_has_rb="$(if [ "${TEXTMATE_HOST_RB+x}" = x ]; then printf 1; else printf 0; fi)"
_tm_a_has_lock="$(if [ "${TEXTMATE_HOST_LOCK+x}" = x ]; then printf 1; else printf 0; fi)"
_tm_a_has_rt="$(if [ "${TEXTMATE_HOST_RUNTIME_DIR+x}" = x ]; then printf 1; else printf 0; fi)"
_tm_a_has_max="$(if [ "${TEXTMATE_HOST_MAX_REQUEST_BYTES+x}" = x ]; then printf 1; else printf 0; fi)"
exec /usr/bin/env -i \
  PATH=/usr/bin:/bin \
  __TM_HAS_LANG="$_tm_a_has_lang" __TM_VAL_LANG="${LANG-}" \
  __TM_HAS_LC_ALL="$_tm_a_has_lc_all" __TM_VAL_LC_ALL="${LC_ALL-}" \
  __TM_HAS_LC_CTYPE="$_tm_a_has_lc_ctype" __TM_VAL_LC_CTYPE="${LC_CTYPE-}" \
  __TM_HAS_XDG_RUNTIME_DIR="$_tm_a_has_xdg" __TM_VAL_XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR-}" \
  __TM_HAS_TEXTMATE_HOST_RB="$_tm_a_has_rb" __TM_VAL_TEXTMATE_HOST_RB="${TEXTMATE_HOST_RB-}" \
  __TM_HAS_TEXTMATE_HOST_LOCK="$_tm_a_has_lock" __TM_VAL_TEXTMATE_HOST_LOCK="${TEXTMATE_HOST_LOCK-}" \
  __TM_HAS_TEXTMATE_HOST_RUNTIME_DIR="$_tm_a_has_rt" __TM_VAL_TEXTMATE_HOST_RUNTIME_DIR="${TEXTMATE_HOST_RUNTIME_DIR-}" \
  __TM_HAS_TEXTMATE_HOST_MAX_REQUEST_BYTES="$_tm_a_has_max" __TM_VAL_TEXTMATE_HOST_MAX_REQUEST_BYTES="${TEXTMATE_HOST_MAX_REQUEST_BYTES-}" \
  /usr/bin/python3 -I -S -B /dev/fd/3 "$0" "$@" 3<<'PY'
import os
import sys

# Interpreter trust assumption: /usr/bin/python3 and every file in its
# stdlib/extension tree are immutable (root-owned, not group/other writable).
# Verify that assumption immediately, after loading only builtins/sys/os and
# before importing the rest of the stdlib/extension modules below, so a
# writable stdlib/extension path cannot execute code during import. The full
# check is repeated after all imports to cover every loaded module file.
def _tm_early_fail(message):
    sys.stderr.write("[FAIL] textmate host adapter: %s\n" % message)
    sys.stderr.flush()
    raise SystemExit(2)


def _tm_early_verify_root_immutable(path, label):
    cur = os.path.abspath(path)
    while True:
        try:
            st = os.lstat(cur)
        except OSError:
            _tm_early_fail("%s path is missing or unreadable: %s" % (label, path))
        mode = st.st_mode
        if (mode & 0o170000) == 0o120000:
            _tm_early_fail("%s path contains a symlink component: %s" % (label, path))
        if st.st_uid != 0:
            _tm_early_fail("%s path is not root-owned: %s" % (label, path))
        if mode & 0o022:
            _tm_early_fail("%s path is group/other writable: %s" % (label, path))
        if cur == "/":
            return
        parent = os.path.dirname(cur)
        if parent == cur:
            return
        cur = parent


def _tm_early_verify_interpreter():
    flags = sys.flags
    if (
        getattr(flags, "isolated", 0) != 1
        or getattr(flags, "no_site", 0) != 1
        or getattr(flags, "dont_write_bytecode", 0) != 1
    ):
        _tm_early_fail("host interpreter must run isolated with -I -S -B")
    roots = []
    for entry in sys.path:
        if not isinstance(entry, str) or not os.path.isabs(entry):
            _tm_early_fail("host interpreter sys.path contains a non-absolute entry")
        if os.path.lexists(entry):
            try:
                real_entry = os.path.realpath(entry, strict=True)
            except OSError:
                _tm_early_fail("host interpreter sys.path entry cannot be resolved")
            _tm_early_verify_root_immutable(real_entry, "host interpreter sys.path")
            roots.append(real_entry)
        else:
            parent = os.path.dirname(entry)
            if not parent:
                _tm_early_fail("host interpreter sys.path entry has no immutable parent")
            _tm_early_verify_root_immutable(parent, "host interpreter sys.path parent")
    if not roots:
        _tm_early_fail("host interpreter has no immutable sys.path root")
    try:
        exe_real = os.path.realpath(sys.executable, strict=True)
    except OSError:
        _tm_early_fail("host interpreter executable cannot be resolved")
    _tm_early_verify_root_immutable(exe_real, "host interpreter executable")
    for prefix in (sys.prefix, sys.base_prefix, sys.exec_prefix, sys.base_exec_prefix):
        if prefix and prefix != "/":
            _tm_early_verify_root_immutable(prefix, "host interpreter prefix")
    for mod_name, mod in list(sys.modules.items()):
        if mod_name == "__main__":
            continue
        mod_file = getattr(mod, "__file__", None)
        if mod_file is None:
            continue
        if not isinstance(mod_file, str) or not os.path.isabs(mod_file):
            _tm_early_fail("host module %s has a non-absolute file path" % mod_name)
        try:
            real_mod = os.path.realpath(mod_file, strict=True)
        except OSError:
            _tm_early_fail("host module %s file cannot be resolved" % mod_name)
        if not any(
            real_mod == root or real_mod.startswith(root.rstrip("/") + "/")
            for root in roots
        ):
            _tm_early_fail("host module %s escaped the immutable Python installation" % mod_name)
        _tm_early_verify_root_immutable(real_mod, "host module %s" % mod_name)


_tm_early_verify_interpreter()

import ctypes
import errno
import fcntl
import hashlib
import hmac
import pwd
import re
import signal
import stat
import subprocess
import time
import unicodedata

os.umask(0o077)
# Reconstruct the explicit adapter input allowlist from the scrubbed launcher
# envelope (absent values stay absent; empty values stay empty). PATH is
# outside the trusted boundary: drop it from the host process before any
# validation, locking, or child launch so no accidental lookup can ever consult
# a caller-controlled directory. The child environment explicitly installs a
# pinned system PATH.
for _allow_name in (
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "XDG_RUNTIME_DIR",
    "TEXTMATE_HOST_RB",
    "TEXTMATE_HOST_LOCK",
    "TEXTMATE_HOST_RUNTIME_DIR",
    "TEXTMATE_HOST_MAX_REQUEST_BYTES",
):
    _has_key = "__TM_HAS_" + _allow_name
    _val_key = "__TM_VAL_" + _allow_name
    if os.environ.pop(_has_key, "0") == "1":
        os.environ[_allow_name] = os.environ.pop(_val_key, "")
    else:
        os.environ.pop(_val_key, None)
os.environ.pop("PATH", None)
euid = os.geteuid()
cleanup_paths = []
active_child = None
signal_handling = False

# Trust anchors are derived from the executing artifact location plus the
# pinned identities in the adjacent `runtime_pins.sha256` (or, when provisioned,
# a root-owned immutable pin file at /usr/local/etc/textmate/runtime_pins.sha256).
# No checkout path, marker file, or in-source module/runtime digest is embedded
# in this production adapter: every runtime and the allowlisted module must be
# pinned externally by SHA-256. The `# deployment-only` pin policy prevents an
# explicit runtime override from selecting anything outside the canonical
# runtime candidates when the effective pin file declares deployment policy.
ROOT_PIN_FILE = "/usr/local/etc/textmate/runtime_pins.sha256"
DEPLOYED_RUNTIME = "/usr/local/bin/rb"
MODULE_PIN_KEY = "modules/textmate.rbl"
MAX_REQUEST_BYTES_HARD_CAP = 16 * 1024 * 1024
MAX_RUNTIME_BYTES_HARD_CAP = 64 * 1024 * 1024
MAX_MODULE_BYTES_HARD_CAP = 64 * 1024 * 1024
MAX_DIAGNOSTIC_INPUT_CHARS = 4096
# Host argv ingress bounds align with the module max_input_length() scalar
# contract (4096 scalars), with explicit per-argument UTF-8 byte and aggregate
# byte ceilings so oversized argv cannot be constructed before RBL starts.
MAX_ARGV_ARG_CHARS = 4096
MAX_ARGV_ARG_BYTES = 16 * 1024
MAX_ARGV_TOTAL_BYTES = 64 * 1024
MAX_ARGV_RUNTIME_COUNT = 64


def argv_scalar_is_forbidden(ch):
    """Reject NUL/C0/C1 controls, bidi/line controls, and format scalars."""
    o = ord(ch)
    if o == 0 or o < 0x20 or 0x7F <= o <= 0x9F:
        return True
    if o == 0x061C or 0x200B <= o <= 0x200F or 0x2028 <= o <= 0x202E:
        return True
    if 0x2060 <= o <= 0x206F or o == 0xFEFF or 0xFE00 <= o <= 0xFE0F:
        return True
    if o == 0x00AD or 0xFFF9 <= o <= 0xFFFB or 0xE0001 <= o <= 0xE007F:
        return True
    if 0x13430 <= o <= 0x13455:
        # Egyptian Hieroglyph format controls (some are category Mn, not Cf).
        return True
    cat = unicodedata.category(ch)
    if cat in ("Cc", "Cf", "Zl", "Zp"):
        return True
    return False


def validate_argv_text(label, value):
    """Strict UTF-8/scalar/size validation for one host argv value.

    Diagnostics include the offending value only through the sanitized
    diagnostic formatter (`fail` escapes controls/non-ASCII and bounds output),
    so rejected paths still produce safe, inspectable escape markers without
    ever placing raw control/bidi/invalid bytes on stderr.
    """
    if not isinstance(value, str):
        fail("argv %s is not text" % label)
    try:
        raw = value.encode("utf-8", "strict")
    except UnicodeEncodeError:
        fail("argv %s is not valid UTF-8: %s" % (label, value))
    if "\x00" in value or b"\x00" in raw:
        fail("argv %s contains embedded NUL byte: %s" % (label, value))
    if "\ufffd" in value:
        fail("argv %s contains U+FFFD replacement marker: %s" % (label, value))
    if len(value) > MAX_ARGV_ARG_CHARS:
        fail(
            "argv %s exceeds maximum scalar count of %d: %s"
            % (label, MAX_ARGV_ARG_CHARS, value)
        )
    if len(raw) > MAX_ARGV_ARG_BYTES:
        fail("argv %s exceeds maximum size of %d bytes: %s" % (label, MAX_ARGV_ARG_BYTES, value))
    for ch in value:
        o = ord(ch)
        if 0xD800 <= o <= 0xDFFF:
            fail("argv %s contains surrogate code point U+%04X: %s" % (label, o, value))
        if argv_scalar_is_forbidden(ch):
            fail("argv %s contains forbidden control/format scalar U+%04X: %s" % (label, o, value))
        if unicodedata.category(ch) in ("Cn", "Co", "Cs"):
            fail("argv %s contains invalid Unicode scalar U+%04X: %s" % (label, o, value))
    return len(raw)


def sanitize_diagnostic(value, limit=512):
    """Bound escaped ASCII diagnostic text to at most `limit` bytes (output bytes).

    The input itself is bounded before scanning so an attacker-controlled
    diagnostic blob cannot force unbounded iteration even when the rendered
    output is truncated to `limit`.
    """
    try:
        text = value if isinstance(value, str) else str(value)
    except Exception:
        text = "<unprintable>"
    marker = "...(truncated)"
    if limit <= 0:
        return ""
    if len(marker) > limit:
        marker = marker[:limit]
    payload_budget = max(0, limit - len(marker))
    out = []
    used = 0
    truncated = len(text) > MAX_DIAGNOSTIC_INPUT_CHARS
    if truncated:
        text = text[:MAX_DIAGNOSTIC_INPUT_CHARS]
    for ch in text:
        o = ord(ch)
        if 0x20 <= o <= 0x7E:
            frag = ch
        elif ch == "\n":
            frag = "\\n"
        elif ch == "\r":
            frag = "\\r"
        elif ch == "\t":
            frag = "\\t"
        elif o <= 0xFF and (o < 0x20 or 0x7F <= o <= 0x9F):
            frag = "\\x%02x" % o
        elif o <= 0xFFFF:
            frag = "\\u%04x" % o
        else:
            frag = "\\U%08x" % o
        # Every fragment is pure ASCII; cap on accumulated output bytes.
        if used + len(frag) > payload_budget:
            truncated = True
            break
        out.append(frag)
        used += len(frag)
    if truncated:
        out.append(marker)
    result = "".join(out)
    # Hard cap by bytes for defense in depth (ASCII-only).
    rb = result.encode("utf-8", "strict")
    if len(rb) > limit:
        result = rb[:limit].decode("ascii", "ignore")
    return result


def cleanup():
    while cleanup_paths:
        path = cleanup_paths.pop()
        try:
            os.rmdir(path)
        except OSError:
            try:
                os.unlink(path)
            except OSError:
                pass


def fail(message, default=2):
    code = default
    sys.stderr.write("[FAIL] textmate host adapter: %s\n" % sanitize_diagnostic(message))
    sys.stderr.flush()
    cleanup()
    raise SystemExit(code)


def _verify_root_immutable_chain(path, label):
    """Fail closed unless `path` and every ancestor is root-owned, non-writable."""
    cur = os.path.abspath(path)
    while True:
        try:
            st = os.lstat(cur)
        except OSError:
            fail("%s path is missing or unreadable: %s" % (label, path))
        if stat.S_ISLNK(st.st_mode):
            fail("%s path contains a symlink component: %s" % (label, path))
        if st.st_uid != 0:
            fail("%s path is not root-owned: %s" % (label, path))
        if stat.S_IMODE(st.st_mode) & 0o022:
            fail("%s path is group/other writable: %s" % (label, path))
        if cur == "/":
            return
        parent = os.path.dirname(cur)
        if parent == cur:
            return
        cur = parent


def verify_immutable_interpreter_installation():
    """Enforce the -I -S -B launcher and immutable root-owned Python install.

    All stdlib/extension modules imported by the host must resolve under the
    pinned system Python installation on root-owned, non-writable paths. This
    prevents a writable site-packages/stdlib/extension directory from executing
    code before the adapter's own pin validation runs.
    """
    flags = sys.flags
    if (
        getattr(flags, "isolated", 0) != 1
        or getattr(flags, "no_site", 0) != 1
        or getattr(flags, "dont_write_bytecode", 0) != 1
    ):
        fail("host interpreter must run isolated with -I -S -B")
    allowed_roots = []
    for entry in sys.path:
        if not isinstance(entry, str) or not os.path.isabs(entry):
            fail("host interpreter sys.path contains a non-absolute entry")
        if os.path.lexists(entry):
            try:
                real_entry = os.path.realpath(entry, strict=True)
            except OSError:
                fail("host interpreter sys.path entry cannot be resolved")
            _verify_root_immutable_chain(real_entry, "host interpreter sys.path")
            allowed_roots.append(real_entry)
        else:
            # Missing default entries such as an optional stdlib zip must still
            # sit under an immutable root-owned parent, but the parent itself
            # is not added as a generic module root (no broad /usr/lib trust).
            parent = os.path.dirname(entry)
            if not parent:
                fail("host interpreter sys.path entry has no immutable parent")
            _verify_root_immutable_chain(parent, "host interpreter sys.path parent")
    if not allowed_roots:
        fail("host interpreter has no immutable sys.path root")
    exe_real = os.path.realpath(sys.executable, strict=True)
    _verify_root_immutable_chain(exe_real, "host interpreter executable")
    for prefix in (sys.prefix, sys.base_prefix, sys.exec_prefix, sys.base_exec_prefix):
        if prefix and prefix != "/":
            _verify_root_immutable_chain(prefix, "host interpreter prefix")
    for mod_name, mod in list(sys.modules.items()):
        if mod_name == "__main__":
            continue
        mod_file = getattr(mod, "__file__", None)
        if mod_file is None:
            continue
        if not isinstance(mod_file, str) or not os.path.isabs(mod_file):
            fail("host module %s has a non-absolute file path" % mod_name)
        try:
            real_mod = os.path.realpath(mod_file, strict=True)
        except OSError:
            fail("host module %s file cannot be resolved" % mod_name)
        if not any(
            real_mod == root or real_mod.startswith(root.rstrip("/") + "/")
            for root in allowed_roots
        ):
            fail("host module %s escaped the immutable Python installation" % mod_name)
        _verify_root_immutable_chain(real_mod, "host module %s" % mod_name)


verify_immutable_interpreter_installation()


# Host argv scalar classification and the RBL module's generated tables share
# one exact Unicode data version. Fail closed on a Python build whose live
# unicodedata database differs from the module's pinned Unicode 16.0.0 tables.
PINNED_UNICODE_VERSION = "16.0.0"
if unicodedata.unidata_version != PINNED_UNICODE_VERSION:
    fail(
        "host Python unicodedata version %s does not match pinned Unicode %s"
        % (unicodedata.unidata_version, PINNED_UNICODE_VERSION)
    )


def wait_child_reap(pid, timeout):
    deadline = time.monotonic() + timeout
    while True:
        try:
            done, _status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return True
        except OSError as exc:
            # Never treat a transient wait error as proof of reaping. Only ECHILD
            # (ChildProcessError above) or ESRCH proves the pid is gone.
            if exc.errno == errno.ESRCH:
                return True
            if exc.errno != errno.EINTR:
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.02)
            continue
        if done == pid:
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)


def enable_process_subreaper():
    """Adopt orphaned descendants so setsid/setpgid escapes stay trackable."""
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        # PR_SET_CHILD_SUBREAPER = 36
        return libc.prctl(36, 1, 0, 0, 0) == 0
    except Exception:
        return False


def read_proc_stat(pid):
    """Return (ppid, pgrp, session, state, starttime) for pid, or None."""
    try:
        with open("/proc/%d/stat" % pid, "rb") as stat_file:
            data = stat_file.read(4096)
    except OSError:
        return None
    close_paren = data.rfind(b")")
    if close_paren < 0:
        return None
    fields = data[close_paren + 2:].split()
    # /proc/<pid>/stat field 22 is starttime; after the comm field (2) the
    # remaining fields start at index 0, so starttime is index 19.
    if len(fields) < 20:
        return None
    state = fields[0]
    try:
        ppid = int(fields[1])
        pgrp = int(fields[2])
        session = int(fields[3])
        starttime = int(fields[19])
    except ValueError:
        return None
    return (ppid, pgrp, session, state, starttime)


def snapshot_processes():
    procs = {}
    try:
        entries = os.listdir("/proc")
    except OSError:
        return procs
    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        info = read_proc_stat(pid)
        if info is not None:
            procs[pid] = info
    return procs


def target_process_tree(root_pid, extra_pgrp=None, group_leader_starttime=None):
    """All descendants of root_pid plus verified members of extra_pgrp.

    Group matching is only enabled while the original group leader is still
    present with its captured starttime. Once the direct child is reaped (and
    its PID/PGID could be recycled), adopted descendants are still reachable
    through the subreaper parent tree, so no unverified PGID lookup is needed.
    """
    procs = snapshot_processes()
    children = {}
    for pid, (ppid, _pgrp, _session, _state, _starttime) in procs.items():
        children.setdefault(ppid, []).append(pid)
    targets = set()
    stack = list(children.get(root_pid, ()))
    while stack:
        pid = stack.pop()
        if pid == root_pid or pid in targets:
            continue
        targets.add(pid)
        stack.extend(children.get(pid, ()))
    if extra_pgrp is not None and group_leader_starttime is not None:
        leader = procs.get(extra_pgrp)
        if leader is not None and leader[4] == group_leader_starttime:
            for pid, (_ppid, pgrp, _session, _state, _starttime) in procs.items():
                if pgrp == extra_pgrp and pid != root_pid:
                    targets.add(pid)
    return targets, procs


def reap_any_children():
    while True:
        try:
            reaped_pid, _status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        except OSError as exc:
            if exc.errno == errno.EINTR:
                continue
            return
        if reaped_pid == 0:
            return


def signal_pid_verified(pid, expected_starttime, sig):
    """Signal a PID only through a pidfd whose process identity is verified.

    The pidfd pins the referenced process so PID reuse cannot redirect the
    signal. Reading /proc after pidfd_open confirms the PID still names the
    same process (matching starttime) before any signal is delivered.
    """
    if pid <= 1 or pid == os.getpid() or expected_starttime is None:
        return False
    try:
        pidfd = os.pidfd_open(pid, 0)
    except OSError:
        return False
    try:
        current = read_proc_stat(pid)
        if current is None or current[4] != expected_starttime:
            return False
        if current[3] in (b"Z", b"X"):
            return False
        try:
            signal.pidfd_send_signal(pidfd, sig, None, 0)
            return True
        except OSError:
            return False
    finally:
        try:
            os.close(pidfd)
        except OSError:
            pass


def signal_process_tree(pgid, sig, leader_starttime=None):
    """Signal verified descendants via pidfds; never raw kill/killpg by number."""
    targets, procs = target_process_tree(os.getpid(), pgid, leader_starttime)
    for pid in sorted(targets):
        if pid == os.getpid():
            continue
        entry = procs.get(pid)
        if entry is None:
            continue
        if entry[3] in (b"Z", b"X"):
            continue
        signal_pid_verified(pid, entry[4], sig)


def wait_descendants_gone(extra_pgrp=None, leader_starttime=None, timeout=5.0):
    """Wait until no non-zombie tracked descendant remains and reap all."""
    deadline = time.monotonic() + timeout
    while True:
        reap_any_children()
        targets, procs = target_process_tree(os.getpid(), extra_pgrp, leader_starttime)
        alive = False
        for pid in targets:
            entry = procs.get(pid)
            if entry is None:
                continue
            if entry[3] not in (b"Z", b"X"):
                alive = True
                break
        if not alive:
            reap_any_children()
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)


def terminate_child_group(child, grace=2.0):
    """Terminate the child's whole descendant tree and reap it before lock release."""
    if child is None or child.returncode is not None:
        # The direct child may already have been reaped; any remaining adopted
        # descendants are still tracked through the subreaper parent tree.
        signal_process_tree(None, signal.SIGKILL)
        wait_descendants_gone(None, None, 5.0)
        return
    child_pid = child.pid
    leader_starttime = getattr(child, "tm_starttime", None)
    if leader_starttime is None:
        initial = read_proc_stat(child_pid)
        leader_starttime = initial[4] if initial is not None else None
    signal_process_tree(child_pid, signal.SIGTERM, leader_starttime)
    reaped = wait_child_reap(child_pid, grace)
    # Kill the entire verified descendant tree even if the direct child exited,
    # so ignored-SIGTERM or setsid/setpgid-escaped descendants cannot outlive
    # the lock. Identity is re-verified on every pidfd signal.
    signal_process_tree(child_pid, signal.SIGKILL, leader_starttime)
    if not reaped:
        if leader_starttime is None:
            current = read_proc_stat(child_pid)
            if current is not None:
                leader_starttime = current[4]
        signal_pid_verified(child_pid, leader_starttime, signal.SIGKILL)
        reaped = wait_child_reap(child_pid, 5.0)
    if reaped:
        # Set returncode so Popen destructor never tries to wait a reaped pid.
        try:
            child.returncode = -signal.SIGTERM
        except Exception:
            pass
    reap_any_children()
    # Do not release the serialization locks until the whole descendant tree is
    # actually gone (SIGKILL delivery is asynchronous). Escalate once more.
    if not wait_descendants_gone(None, None, 5.0):
        signal_process_tree(None, signal.SIGKILL)
        wait_descendants_gone(None, None, 1.0)


def handle_signal(signum, _frame):
    global active_child, signal_handling
    if signal_handling:
        return
    signal_handling = True
    child = active_child
    active_child = None
    # The adapter holds the serialization locks until this process exits;
    # never release (or exit) while the child group is still alive.
    terminate_child_group(child)
    cleanup()
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass
    os._exit(128 + signum)


for _sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
    signal.signal(_sig, handle_signal)


def mode_of(st):
    return stat.S_IMODE(st.st_mode)


# Descriptors 7, 8 and 10 are reserved for the sealed execution bundle, sealed
# request snapshot, and pinned runtime binary passed to the child. Long-lived
# adapter descriptors (especially the serialization directory/file fds) must be
# relocated off those slots before any memfd/dup2 can replace them, otherwise a
# caller that leaves low fds open can have its lock inode clobbered mid-section.
RESERVED_EXEC_FDS = (7, 8, 10)


def move_off_reserved(fd):
    if fd in RESERVED_EXEC_FDS:
        safe_fd = fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 11)
        os.close(fd)
        return safe_fd
    return fd


def has_symlink_components(path):
    """Reject any symlink in the literal absolute path, not just the leaf."""
    cur = os.path.abspath(path)
    while True:
        try:
            st = os.lstat(cur)
        except OSError:
            return True
        if stat.S_ISLNK(st.st_mode):
            return True
        parent = os.path.dirname(cur)
        if parent == cur:
            return False
        cur = parent


def is_safe_dir_chain(path):
    if has_symlink_components(path):
        return False
    try:
        cur = os.path.realpath(path, strict=True)
    except (OSError, TypeError):
        cur = os.path.realpath(path)
    while True:
        try:
            st = os.lstat(cur)
        except OSError:
            return False
        if not stat.S_ISDIR(st.st_mode):
            return False
        if st.st_uid not in (0, euid):
            return False
        mode = mode_of(st)
        if (mode & 0o022) and not ((mode & 0o1000) and st.st_uid == 0):
            return False
        if cur == "/":
            return True
        parent = os.path.dirname(cur)
        if parent == cur:
            return True
        cur = parent


def is_private_user_dir(path):
    if not path:
        return False
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return False
    if st.st_uid != euid:
        return False
    if mode_of(st) & 0o077:
        return False
    if not is_safe_dir_chain(path):
        return False
    return True


def verify_regular_fd(fd, label, require_owner=True):
    try:
        st = os.fstat(fd)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        fail("%s is not a regular file" % label)
    if require_owner and st.st_uid != euid:
        fail("%s is not owned by this user" % label)
    return st


def clear_nonblock(fd):
    try:
        flags = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, flags & ~os.O_NONBLOCK)
    except OSError:
        pass


def read_all_fd(fd, cap):
    """Read up to cap+1 bytes fail-closed; callers must reject len>cap.

    Returning cap+1 (not the full file) makes oversized inputs unambiguous
    without trusting a pre-read size alone. Callers MUST reject when
    len(result) > cap or when size/identity checks do not match.
    """
    if cap < 0:
        raise OSError(errno.EINVAL, "negative cap")
    chunks = []
    total = 0
    while total <= cap:
        want = min(65536, cap + 1 - total)
        if want <= 0:
            break
        try:
            chunk = os.read(fd, want)
        except OSError as exc:
            if exc.errno == errno.EINTR:
                continue
            raise
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
        if total > cap:
            # Oversized: stop reading and return an over-cap marker payload.
            # Every caller rejects len(data) > cap as fail-closed.
            return b"".join(chunks)
    return b"".join(chunks)


def write_all_fd(fd, data):
    view = memoryview(data)
    while view:
        try:
            written = os.write(fd, view)
        except OSError as exc:
            if exc.errno == errno.EINTR:
                continue
            raise
        if written <= 0:
            raise OSError(errno.EIO, "short write")
        view = view[written:]


def open_verified_dir_fd(path, label, require_owner=True):
    try:
        fd = os.open(
            path,
            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
        )
    except OSError:
        fail("cannot open %s: %s" % (label, path))
    try:
        fd = move_off_reserved(fd)
        clear_nonblock(fd)
        fd_st = os.fstat(fd)
        path_st = os.lstat(path)
        if (
            stat.S_ISLNK(path_st.st_mode)
            or not stat.S_ISDIR(fd_st.st_mode)
            or (require_owner and fd_st.st_uid != euid)
            or (fd_st.st_dev, fd_st.st_ino) != (path_st.st_dev, path_st.st_ino)
        ):
            fail("%s changed before descriptor-relative open: %s" % (label, path))
        return fd
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def fixed_lock_dir_fd():
    """Open and validate the canonical per-user serialization root.

    Returns (display_path, dir_fd) with the validated directory descriptor kept
    open; callers must never reopen the returned path for locking. Directory
    creation/validation is descriptor-relative to the already-open parent
    (passwd home) so no TOCTOU path swap can substitute a different inode.
    """
    candidate = "/run/user/%d" % euid
    if is_private_user_dir(candidate):
        fd = open_verified_dir_fd(candidate, "fixed per-user lock directory")
        try:
            st = os.fstat(fd)
            if mode_of(st) & 0o077 or st.st_uid != euid:
                fail("fixed per-user lock directory is not private: %s" % candidate)
        except Exception:
            try:
                os.close(fd)
            except OSError:
                pass
            raise
        return candidate, fd
    # Fallback anchored in /etc/passwd, never in the spoofable HOME variable.
    try:
        home = pwd.getpwuid(euid).pw_dir
    except KeyError:
        fail("no passwd home for fixed per-user lock directory")
    if not home or not is_safe_dir_chain(home):
        fail("passwd home directory chain is unsafe: %s" % home)
    home_fd = open_verified_dir_fd(home, "passwd home directory", require_owner=False)
    try:
        if mode_of(os.fstat(home_fd)) & 0o022:
            fail("passwd home directory is writable by others")
        name = ".textmate-host-adapter"
        try:
            try:
                st = os.lstat(name, dir_fd=home_fd)
            except FileNotFoundError:
                os.mkdir(name, 0o700, dir_fd=home_fd)
                st = os.lstat(name, dir_fd=home_fd)
            if (
                stat.S_ISLNK(st.st_mode)
                or not stat.S_ISDIR(st.st_mode)
                or st.st_uid != euid
                or (mode_of(st) & 0o077)
            ):
                fail("fixed per-user lock directory is not private: %s" % name)
            dir_fd = os.open(
                name,
                os.O_RDONLY
                | os.O_DIRECTORY
                | os.O_NOFOLLOW
                | os.O_NONBLOCK
                | os.O_CLOEXEC,
                dir_fd=home_fd,
            )
            dir_fd = move_off_reserved(dir_fd)
            clear_nonblock(dir_fd)
            try:
                open_st = os.fstat(dir_fd)
                path_st = os.lstat(name, dir_fd=home_fd)
            except OSError:
                os.close(dir_fd)
                fail("cannot validate fixed per-user lock directory")
            if (
                stat.S_ISLNK(path_st.st_mode)
                or not stat.S_ISDIR(open_st.st_mode)
                or open_st.st_uid != euid
                or (mode_of(open_st) & 0o077)
                or (open_st.st_dev, open_st.st_ino) != (path_st.st_dev, path_st.st_ino)
            ):
                os.close(dir_fd)
                fail("fixed per-user lock directory is not private: %s" % name)
            return os.path.join(home, name), dir_fd
        except SystemExit:
            raise
        except OSError:
            fail("cannot create fixed per-user lock directory")
    finally:
        os.close(home_fd)


def lstat_at(dir_fd, name, label):
    try:
        return os.lstat(name, dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError:
        fail("cannot inspect %s" % label)

def acquire_host_lock(lock_dir, lock_path, held_anchor=None, preopened_dir_fd=None):
    """Acquire exclusive directory + lock-file flock, returning both fds.

    All lock-file opens/stat checks are descriptor-relative to the validated
    lock directory fd (never a reopened pathname). When `preopened_dir_fd` is
    supplied, that validated descriptor is used directly and retained by the
    caller (no pathname access at all). When `held_anchor` is
    `(anchor_dir_fd, anchor_lock_fd)`, a second target that aliases the
    already-held anchor directory (same dev/ino) or lock file (same dev/ino,
    e.g. a hard link) returns None instead of self-deadlocking on a second
    flock from this process.
    """
    lock_name = os.path.basename(lock_path)
    if (
        not lock_name
        or lock_name in (".", "..")
        or os.path.dirname(lock_path) != lock_dir
    ):
        fail("invalid host lock path: %s" % lock_path)
    owns_dir_fd = preopened_dir_fd is None
    if owns_dir_fd:
        # Serialize on the private directory descriptor as well as the lock
        # file. Replacing/unlinking the lock filename cannot create a second
        # independent lock inode because all callers contend on this dir fd.
        try:
            lock_dir_fd = os.open(
                lock_dir,
                os.O_RDONLY
                | os.O_DIRECTORY
                | os.O_NOFOLLOW
                | os.O_NONBLOCK
                | os.O_CLOEXEC,
            )
        except OSError:
            fail("cannot open private lock directory: %s" % lock_dir)
        lock_dir_fd = move_off_reserved(lock_dir_fd)
        clear_nonblock(lock_dir_fd)
    else:
        lock_dir_fd = preopened_dir_fd
    try:
        ld_st = os.fstat(lock_dir_fd)
        if (
            not stat.S_ISDIR(ld_st.st_mode)
            or ld_st.st_uid != euid
            or mode_of(ld_st) & 0o077
        ):
            fail("lock directory is not a private user-owned 0700 directory: %s" % lock_dir)
        if owns_dir_fd:
            try:
                ld_path = os.lstat(lock_dir)
            except OSError:
                fail("lock directory changed before acquiring lock: %s" % lock_dir)
            if (
                stat.S_ISLNK(ld_path.st_mode)
                or (ld_st.st_dev, ld_st.st_ino) != (ld_path.st_dev, ld_path.st_ino)
            ):
                fail("lock directory changed before acquiring lock: %s" % lock_dir)

        lock_lstat = lstat_at(lock_dir_fd, lock_name, "lock file: %s" % lock_path)
        if lock_lstat is not None:
            if stat.S_ISLNK(lock_lstat.st_mode):
                fail("refusing symlink lock file: %s" % lock_path)
            if not stat.S_ISREG(lock_lstat.st_mode) or lock_lstat.st_uid != euid:
                fail(
                    "existing lock file is not a regular file owned by this user: %s"
                    % lock_path
                )
        if held_anchor is not None:
            anchor_dir_st = os.fstat(held_anchor[0])
            if (ld_st.st_dev, ld_st.st_ino) == (
                anchor_dir_st.st_dev,
                anchor_dir_st.st_ino,
            ):
                if owns_dir_fd:
                    os.close(lock_dir_fd)
                return None
        while True:
            try:
                fcntl.flock(lock_dir_fd, fcntl.LOCK_EX)
                break
            except OSError as exc:
                if exc.errno == errno.EINTR:
                    continue
                fail("failed to acquire exclusive host adapter lock")

        lock_lstat = lstat_at(lock_dir_fd, lock_name, "lock file: %s" % lock_path)
        if lock_lstat is not None:
            if stat.S_ISLNK(lock_lstat.st_mode):
                fail("refusing symlink lock file: %s" % lock_path)
            if not stat.S_ISREG(lock_lstat.st_mode) or lock_lstat.st_uid != euid:
                fail(
                    "existing lock file is not a regular file owned by this user: %s"
                    % lock_path
                )

        try:
            lock_fd = os.open(
                lock_name,
                os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                0o600,
                dir_fd=lock_dir_fd,
            )
        except OSError:
            fail("cannot open lock file: %s" % lock_path)
        lock_fd = move_off_reserved(lock_fd)
        clear_nonblock(lock_fd)
        try:
            lock_fd_st = os.fstat(lock_fd)
            lock_path_st = lstat_at(lock_dir_fd, lock_name, "lock file: %s" % lock_path)
        except OSError:
            fail("lock file changed before acquiring lock: %s" % lock_path)
        if lock_path_st is None:
            fail("lock file changed before acquiring lock: %s" % lock_path)
        if (
            stat.S_ISLNK(lock_path_st.st_mode)
            or not stat.S_ISREG(lock_path_st.st_mode)
            or not stat.S_ISREG(lock_fd_st.st_mode)
            or lock_path_st.st_uid != euid
            or lock_fd_st.st_uid != euid
        ):
            fail(
                "lock file descriptor is not a regular user-owned file: %s" % lock_path
            )
        if (lock_fd_st.st_dev, lock_fd_st.st_ino) != (
            lock_path_st.st_dev,
            lock_path_st.st_ino,
        ):
            fail("lock file inode changed before acquiring lock: %s" % lock_path)
        if mode_of(lock_fd_st) & 0o022:
            fail("lock file is group/other writable: %s" % lock_path)
        if held_anchor is not None:
            anchor_lock_st = os.fstat(held_anchor[1])
            if (lock_fd_st.st_dev, lock_fd_st.st_ino) == (
                anchor_lock_st.st_dev,
                anchor_lock_st.st_ino,
            ):
                os.close(lock_fd)
                if owns_dir_fd:
                    os.close(lock_dir_fd)
                return None
        while True:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
                break
            except OSError as exc:
                if exc.errno == errno.EINTR:
                    continue
                fail("failed to acquire exclusive host adapter lock")
        lock_path_st2 = lstat_at(lock_dir_fd, lock_name, "lock file: %s" % lock_path)
        try:
            lock_fd_st2 = os.fstat(lock_fd)
        except OSError:
            fail("lock file changed or is not owned by this user: %s" % lock_path)
        if lock_path_st2 is None:
            fail("lock file changed or is not owned by this user: %s" % lock_path)
        if (
            stat.S_ISLNK(lock_path_st2.st_mode)
            or not stat.S_ISREG(lock_path_st2.st_mode)
            or not stat.S_ISREG(lock_fd_st2.st_mode)
            or lock_fd_st2.st_uid != euid
            or lock_path_st2.st_uid != euid
        ):
            fail("lock file changed or is not owned by this user: %s" % lock_path)
        if (lock_fd_st2.st_dev, lock_fd_st2.st_ino) != (
            lock_path_st2.st_dev,
            lock_path_st2.st_ino,
        ):
            fail("lock file inode changed while acquiring lock: %s" % lock_path)
        if mode_of(lock_fd_st2) & 0o022:
            fail("lock file is group/other writable: %s" % lock_path)
        return lock_dir_fd, lock_fd
    except SystemExit:
        raise
    except OSError:
        fail("failed to acquire exclusive host adapter lock")

def make_sealed_memfd(name, data, target_fd, mode=0o400):
    fd = os.memfd_create(name, os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    try:
        fd = move_off_reserved(fd)
        write_all_fd(fd, data)
        os.lseek(fd, 0, os.SEEK_SET)
        os.fchmod(fd, mode)
        fcntl.fcntl(
            fd,
            fcntl.F_ADD_SEALS,
            fcntl.F_SEAL_WRITE
            | fcntl.F_SEAL_SHRINK
            | fcntl.F_SEAL_GROW
            | fcntl.F_SEAL_SEAL,
        )
        if fd != target_fd:
            os.dup2(fd, target_fd)
            os.close(fd)
        os.set_inheritable(target_fd, True)
        return target_fd
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def open_verified_runtime_fd(candidate):
    """Open a pinned absolute runtime binary descriptor-relative and fail closed.

    The parent directory must be a root-owned system bin directory or a private
    user-owned 0700 directory with a safe ancestor chain; the final component
    is opened O_NOFOLLOW|O_NONBLOCK relative to the verified parent directory
    fd, then checked by fstat/lstat identity. A symlink in a parent component
    or a swapped FIFO therefore cannot redirect or block the runtime exec.
    """
    runtime_dir = os.path.dirname(candidate)
    runtime_base = os.path.basename(candidate)
    if not runtime_base or runtime_base in (".", ".."):
        return None
    try:
        dir_fd = os.open(
            runtime_dir,
            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
        )
    except OSError:
        return None
    dir_fd = move_off_reserved(dir_fd)
    try:
        clear_nonblock(dir_fd)
        dir_fd_st = os.fstat(dir_fd)
        dir_path_st = os.lstat(runtime_dir)
        # Root-owned system bin directories are trusted infrastructure in this
        # environment (some containers ship /usr/local/bin as 0777); private
        # user-owned 0700 directories with a safe ancestor chain are also
        # accepted. Other user-owned/world-writable parents fail closed.
        if (
            stat.S_ISLNK(dir_path_st.st_mode)
            or not stat.S_ISDIR(dir_fd_st.st_mode)
            or not is_safe_dir_chain(os.path.dirname(runtime_dir))
            or (dir_fd_st.st_uid != 0 and not is_private_user_dir(runtime_dir))
            or (dir_fd_st.st_dev, dir_fd_st.st_ino)
            != (dir_path_st.st_dev, dir_path_st.st_ino)
        ):
            return None
        try:
            fd = os.open(
                runtime_base,
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                dir_fd=dir_fd,
            )
        except OSError:
            return None
        fd = move_off_reserved(fd)
        try:
            clear_nonblock(fd)
            st = os.fstat(fd)
            path_st = os.lstat(runtime_base, dir_fd=dir_fd)
            if (
                stat.S_ISLNK(path_st.st_mode)
                or not stat.S_ISREG(st.st_mode)
                or st.st_uid not in (0, euid)
                or (mode_of(st) & 0o022)
                or not (mode_of(st) & 0o111)
                or (st.st_dev, st.st_ino) != (path_st.st_dev, path_st.st_ino)
            ):
                os.close(fd)
                return None
            return fd
        except OSError:
            try:
                os.close(fd)
            except OSError:
                pass
            return None
    finally:
        try:
            os.close(dir_fd)
        except OSError:
            pass


def canonical_runtime_path(path):
    """Return a strict canonical absolute runtime path or None for aliases."""
    if not isinstance(path, str) or not path or not os.path.isabs(path):
        return None
    # Reject NUL and other control characters so a pinned path cannot carry an
    # invisible/ambiguous spelling that differs from the opened path.
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in path):
        return None
    # Reject repeated slashes (including POSIX `//` aliases), `.`/`..`
    # components, and trailing separators instead of silently normalizing them.
    if path.startswith("//") or path.endswith("/"):
        return None
    parts = path.split("/")[1:]
    if any(part in ("", ".", "..") for part in parts):
        return None
    norm = os.path.normpath(path)
    if norm.startswith("//") or norm != path:
        return None
    return norm


# Immutable compiled-in deployment policy. A mutable pin file can never relax
# this policy: marker presence/absence is recorded for diagnostics only and
# never disables deployment-only candidate restrictions. Test fixtures that pin
# synthetic stub runtimes substitute this exact line in their private adapter
# copy only; deployed production copies must keep True.
DEPLOYMENT_ONLY_POLICY = True
PINS_DEPLOYMENT_ONLY = DEPLOYMENT_ONLY_POLICY
DEPLOYED_PREFIXES = (
    "/usr/local/",
    "/usr/lib/",
    "/usr/libexec/",
    "/usr/bin/",
    "/usr/share/",
    "/opt/",
)


def is_root_immutable_chain(path):
    """Return True iff path and all ancestors are root-owned and non-writable."""
    cur = os.path.abspath(path)
    while True:
        try:
            st = os.lstat(cur)
        except OSError:
            return False
        if (
            stat.S_ISLNK(st.st_mode)
            or st.st_uid != 0
            or (mode_of(st) & 0o022)
        ):
            return False
        if cur == "/":
            return True
        parent = os.path.dirname(cur)
        if parent == cur:
            return True
        cur = parent


def is_deployed_location(adapter_real):
    """Deployed roots require the root-owned immutable runtime identity anchor."""
    if adapter_real in ("/usr/local", "/usr/lib", "/opt"):
        return True
    if adapter_real.startswith(DEPLOYED_PREFIXES):
        return True
    return is_root_immutable_chain(adapter_real)


def load_runtime_pins(adapter_real):
    """Load mandatory pinned SHA-256 identities for trusted runtimes/module.

    In deployment mode a root-owned immutable pin file at ROOT_PIN_FILE
    (when provisioned) is authoritative; otherwise the pin file beside the
    canonical adapter is read descriptor-first with non-symlink/ownership/
    permission guards. It is mandatory and bounded in size: a missing, empty,
    oversized, malformed, duplicate, or non-canonical pin file fails closed
    instead of disabling digest checks. Every candidate runtime path (default
    or TEXTMATE_HOST_RB) and the allowlisted module must match a unique pinned
    digest.
    """
    adapter_dir = os.path.dirname(adapter_real)
    root_pin_dir = os.path.dirname(ROOT_PIN_FILE)
    pin_path = os.path.join(adapter_dir, "runtime_pins.sha256")
    try:
        adapter_st = os.lstat(adapter_real)
        adapter_dir_st = os.lstat(adapter_dir)
    except OSError:
        fail("cannot inspect adapter location for deployment mode")
    deployed_location = is_deployed_location(adapter_real)
    try:
        root_st = os.lstat(ROOT_PIN_FILE)
    except FileNotFoundError:
        root_st = None
    except OSError:
        fail("cannot inspect root-owned runtime identity anchor")
    if root_st is None and deployed_location:
        fail(
            "root-owned runtime identity anchor is missing in deployed mode: %s"
            % ROOT_PIN_FILE
        )
    if root_st is not None:
        if (
            stat.S_ISLNK(root_st.st_mode)
            or not stat.S_ISREG(root_st.st_mode)
            or root_st.st_uid != 0
            or (mode_of(root_st) & 0o022)
            or not is_root_immutable_chain(root_pin_dir)
        ):
            fail("root-owned runtime identity anchor is not immutable")
        pin_path = ROOT_PIN_FILE
        adapter_dir = root_pin_dir
    pin_base = os.path.basename(pin_path)
    try:
        pin_lstat = os.lstat(pin_path)
    except FileNotFoundError:
        fail("pinned runtime identity file is missing")
    except OSError:
        fail("cannot inspect pinned runtime identity file")
    if (
        stat.S_ISLNK(pin_lstat.st_mode)
        or not stat.S_ISREG(pin_lstat.st_mode)
        or (pin_lstat.st_uid != 0 if pin_path == ROOT_PIN_FILE else pin_lstat.st_uid not in (0, euid))
        or (mode_of(pin_lstat) & 0o022)
    ):
        fail("pinned runtime identity file is not a trusted regular file")
    if pin_lstat.st_size <= 0 or pin_lstat.st_size > 64 * 1024:
        fail("pinned runtime identity file is missing, empty, or exceeds size limit")
    if not is_safe_dir_chain(adapter_dir):
        fail("pinned runtime identity file has an unsafe ancestor chain")
    try:
        dir_fd = open_verified_dir_fd(adapter_dir, "pinned runtime identity directory", require_owner=False)
    except SystemExit:
        raise
    try:
        fd = os.open(
            pin_base,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
            dir_fd=dir_fd,
        )
    except OSError:
        fail("cannot open pinned runtime identity file")
    fd = move_off_reserved(fd)
    try:
        clear_nonblock(fd)
        st = os.fstat(fd)
        path_st = os.lstat(pin_base, dir_fd=dir_fd)
        if (
            stat.S_ISLNK(path_st.st_mode)
            or not stat.S_ISREG(st.st_mode)
            or (st.st_dev, st.st_ino) != (path_st.st_dev, path_st.st_ino)
            or (st.st_uid != 0 if pin_path == ROOT_PIN_FILE else st.st_uid not in (0, euid))
            or (mode_of(st) & 0o022)
        ):
            fail("pinned runtime identity file changed before reading")
        if st.st_size <= 0 or st.st_size > 64 * 1024:
            fail("pinned runtime identity file is missing, empty, or exceeds size limit")
        try:
            data = read_all_fd(fd, 64 * 1024)
        except OSError:
            fail("cannot read pinned runtime identity file")
        try:
            after = os.fstat(fd)
        except OSError:
            fail("cannot stat pinned runtime identity file after reading")
        if (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns):
            fail("pinned runtime identity file changed while reading")
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
        try:
            os.close(dir_fd)
        except OSError:
            pass
    if len(data) == 0 or len(data) > 64 * 1024 or len(data) != st.st_size:
        fail("pinned runtime identity file is missing, empty, truncated, or exceeds size limit")
    if b"\x00" in data:
        fail("pinned runtime identity file contains an embedded NUL byte")
    try:
        pin_text = data.decode("utf-8", "strict")
    except UnicodeDecodeError:
        fail("pinned runtime identity file is not valid UTF-8")
    global PINS_DEPLOYMENT_ONLY
    # Compiled-in policy is authoritative (cannot be relaxed by mutable pin file).
    PINS_DEPLOYMENT_ONLY = DEPLOYMENT_ONLY_POLICY
    marker_seen = False
    pins = {}
    for raw_line in pin_text.split("\n"):
        if raw_line == "":
            continue
        if raw_line.startswith("#"):
            if raw_line == "# deployment-only":
                if marker_seen:
                    fail("pinned runtime identity file has duplicate deployment-only markers")
                marker_seen = True
                # Marker may only tighten (used by fixture copies compiled with
                # DEPLOYMENT_ONLY_POLICY=False). It can never relax compiled policy.
                PINS_DEPLOYMENT_ONLY = True
            continue
        match = re.fullmatch(r"([0-9a-f]{64})  ([^ \t\r\n]+)", raw_line)
        if match is None:
            fail("pinned runtime identity file has an invalid entry")
        pin_target = match.group(2)
        if pin_target == MODULE_PIN_KEY:
            canonical_path = MODULE_PIN_KEY
        else:
            canonical_path = canonical_runtime_path(pin_target)
        if canonical_path is None:
            fail("pinned runtime identity file has an invalid entry")
        if canonical_path in pins:
            fail("pinned runtime identity file has duplicate entries")
        pins[canonical_path] = match.group(1)
    if not pins:
        fail("pinned runtime identity file has no entries")
    if pins.get(MODULE_PIN_KEY) is None:
        fail("pinned runtime identity file does not pin allowlisted module: %s" % MODULE_PIN_KEY)
    # If the pin file explicitly pins the host Python launcher, enforce its
    # digest too. The immutable interpreter path/ownership check ran before
    # imports; this digest check binds the running interpreter to the shipped
    # deployment identity before any runtime/module execution.
    python_pin = pins.get("/usr/bin/python3")
    if python_pin is not None:
        py_real = os.path.realpath(sys.executable, strict=True)
        _verify_root_immutable_chain(py_real, "host interpreter executable")
        try:
            py_fd = os.open(
                py_real,
                os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC,
            )
        except OSError:
            fail("cannot open pinned host Python interpreter for digest verification")
        try:
            clear_nonblock(py_fd)
            py_st = os.fstat(py_fd)
            if not stat.S_ISREG(py_st.st_mode):
                fail("pinned host Python interpreter is not a regular file")
            py_data = read_all_fd(py_fd, MAX_RUNTIME_BYTES_HARD_CAP)
        except OSError:
            fail("cannot read pinned host Python interpreter")
        finally:
            try:
                os.close(py_fd)
            except OSError:
                pass
        if (
            len(py_data) > MAX_RUNTIME_BYTES_HARD_CAP
            or not hmac.compare_digest(hashlib.sha256(py_data).hexdigest(), python_pin)
        ):
            fail("host Python interpreter does not match pinned identity")
    return pins


def open_runtime_fd(adapter_real, pins):
    # Runtime identity pins are mandatory and apply to every runtime path.
    # Explicit overrides are restricted to canonical pinned candidates; under
    # deployment-only pin policy only the canonical runtime locations are
    # eligible. No PATH lookup is ever consulted. Default candidates are tried
    # in order; failures fall through to the next pinned candidate and only
    # exhaustively fail after all candidates are rejected.
    explicit = os.environ.get("TEXTMATE_HOST_RB", "")
    if explicit:
        if not os.path.isabs(explicit):
            fail(
                "rb runtime unavailable (TEXTMATE_HOST_RB=%s): PATH lookup is not part of the trusted boundary"
                % explicit
            )
        canonical_explicit = canonical_runtime_path(explicit)
        if canonical_explicit is None:
            fail(
                "rb runtime unavailable (TEXTMATE_HOST_RB=%s): non-canonical absolute runtime path is not allowed"
                % explicit
            )
        candidates = (canonical_explicit,)
        explicit_requested = True
    else:
        candidates = (DEPLOYED_RUNTIME, "/usr/bin/rb")
        explicit_requested = False
    failures = []
    for candidate in candidates:
        if explicit_requested and PINS_DEPLOYMENT_ONLY and candidate not in (DEPLOYED_RUNTIME, "/usr/bin/rb"):
            fail(
                "rb runtime unavailable (TEXTMATE_HOST_RB=%s): runtime path is not an allowed deployment pinned candidate"
                % candidate
            )
        pinned = pins.get(candidate)
        if pinned is None:
            if explicit_requested:
                fail(
                    "rb runtime unavailable (%s): no pinned runtime identity for candidate"
                    % candidate
                )
            failures.append("%s: no pinned runtime identity for candidate" % candidate)
            continue
        fd = open_verified_runtime_fd(candidate)
        if fd is None:
            if explicit_requested:
                fail(
                    "rb runtime unavailable (TEXTMATE_HOST_RB=%s): unsafe runtime binary"
                    % candidate
                )
            failures.append("%s: pinned runtime candidate unavailable" % candidate)
            continue
        try:
            runtime_data = read_all_fd(fd, MAX_RUNTIME_BYTES_HARD_CAP)
        except OSError:
            os.close(fd)
            if explicit_requested:
                fail("cannot read pinned runtime binary")
            failures.append("%s: cannot read pinned runtime binary" % candidate)
            continue
        os.close(fd)
        if (
            len(runtime_data) > MAX_RUNTIME_BYTES_HARD_CAP
            or not hmac.compare_digest(hashlib.sha256(runtime_data).hexdigest(), pinned)
        ):
            if explicit_requested:
                fail(
                    "rb runtime unavailable (%s): pinned runtime identity mismatch"
                    % candidate
                )
            failures.append("%s: pinned runtime identity mismatch" % candidate)
            continue
        # Seal the verified bytes into an unlinked, immutable memfd before
        # exec so a same-user actor cannot mutate the pinned inode in the
        # window between digest verification and Popen.
        try:
            return make_sealed_memfd(
                "textmate-pinned-runtime", runtime_data, 10, mode=0o500
            )
        except OSError:
            fail("cannot create sealed pinned runtime descriptor")
    if failures:
        fail("rb runtime unavailable (all pinned candidates rejected: %s)" % "; ".join(failures))
    fail("rb runtime unavailable (no trusted pinned rb binary)")

CHILD_ENV_ALLOWED = frozenset(("LANG", "LC_ALL", "LC_CTYPE"))
MAX_CHILD_LOCALE_VALUE_BYTES = 64
# Strict, bounded locale grammar: no path separators, whitespace/control chars,
# dot-dot, or leading dots that could be interpreted as a locale path fragment.
# Length is capped so a caller cannot stuff oversized locale blobs into envp.
CHILD_ENV_SAFE_VALUE = re.compile(
    r"[A-Za-z0-9_]+(?:\.[A-Za-z0-9_-]+)?(?:@[A-Za-z0-9_-]+)?\Z"
)


def sanitized_child_env():
    """Default-deny child environment: only pinned PATH + safe locale values.

    Loader/locale/temp/node/bundler/glibc tunables (LD_*, GLIBC_TUNABLES,
    GCONV_PATH, LOCPATH, TMPDIR, HOME, PWD, NODE_PATH, BUNDLE_*, BUNDLER_*),
    interpreter hooks, and host-adapter knobs are never forwarded. A stale
    PWD cannot disagree with the unlinked private CWD because PWD is omitted.
    """
    env = {"PATH": "/usr/bin:/bin"}
    for key in ("LANG", "LC_ALL", "LC_CTYPE"):
        if key not in CHILD_ENV_ALLOWED:
            continue
        value = os.environ.get(key)
        if (
            value
            and len(value) <= MAX_CHILD_LOCALE_VALUE_BYTES
            and CHILD_ENV_SAFE_VALUE.fullmatch(value)
        ):
            env[key] = value
    return env


def main():
    global active_child
    enable_process_subreaper()

    if len(sys.argv) < 3:
        adapter_name = sys.argv[1] if len(sys.argv) > 1 else "host_adapter.sh"
        sys.stderr.write("usage: %s <request.rbl> [arguments...]\n" % sanitize_diagnostic(adapter_name))
        return 2

    adapter_arg = sys.argv[1]
    try:
        adapter_real = os.path.realpath(os.path.abspath(adapter_arg), strict=True)
    except OSError:
        fail("cannot resolve canonical adapter path")
    args = sys.argv[2:]
    request_arg = args[0]
    runtime_args = args[1:]
    argv_total_bytes = validate_argv_text("adapter", adapter_arg)
    argv_total_bytes += validate_argv_text("request", request_arg)
    if len(runtime_args) > MAX_ARGV_RUNTIME_COUNT:
        fail("too many runtime arguments")
    runtime_arg_index = 0
    for runtime_arg in runtime_args:
        argv_total_bytes += validate_argv_text(
            "runtime argument %d" % runtime_arg_index, runtime_arg
        )
        if argv_total_bytes > MAX_ARGV_TOTAL_BYTES:
            fail("argv total size exceeds maximum of %d bytes" % MAX_ARGV_TOTAL_BYTES)
        runtime_arg_index += 1
    if request_arg == "":
        fail("request must be a regular, non-symlink readable file: <empty>")
    # Reject lexical `..` and symlink components before any path normalization
    # or open. Every validation and descriptor-relative open below therefore
    # refers to the same kernel-resolved object.
    if ".." in request_arg.split("/"):
        fail("request path must not contain '..' components: %s" % request_arg)
    request_abs = os.path.abspath(request_arg)
    if has_symlink_components(request_abs):
        fail("request must be a regular, non-symlink readable file: %s" % request_arg)

    try:
        req_lstat = os.lstat(request_abs)
    except OSError:
        fail("request must be a regular, non-symlink readable file: %s" % request_arg)
    if (
        stat.S_ISLNK(req_lstat.st_mode)
        or not stat.S_ISREG(req_lstat.st_mode)
        or not os.access(request_abs, os.R_OK)
    ):
        fail("request must be a regular, non-symlink readable file: %s" % request_arg)

    raw_limit = os.environ.get("TEXTMATE_HOST_MAX_REQUEST_BYTES")
    if raw_limit is None:
        raw_limit = "16777216"
    if not re.fullmatch(r"[0-9]+", raw_limit) or len(raw_limit) > 18:
        fail("TEXTMATE_HOST_MAX_REQUEST_BYTES must be a positive integer")
    max_request_bytes = int(raw_limit, 10)
    if max_request_bytes <= 0 or max_request_bytes > MAX_REQUEST_BYTES_HARD_CAP:
        fail("TEXTMATE_HOST_MAX_REQUEST_BYTES must be an integer in 1..%d" % MAX_REQUEST_BYTES_HARD_CAP)

    lock_env = os.environ.get("TEXTMATE_HOST_LOCK", "")
    if lock_env:
        lock_path = os.path.abspath(lock_env)
        lock_dir = os.path.dirname(lock_path)
        if not is_private_user_dir(lock_dir):
            fail(
                "TEXTMATE_HOST_LOCK directory is not a private user-owned 0700 directory: %s"
                % lock_dir
            )
    else:
        runtime_env = os.environ.get("TEXTMATE_HOST_RUNTIME_DIR", "")
        if runtime_env:
            runtime_dir = os.path.abspath(runtime_env)
            if not is_private_user_dir(runtime_dir):
                fail(
                    "TEXTMATE_HOST_RUNTIME_DIR is not a private user-owned 0700 directory: %s"
                    % runtime_dir
                )
        else:
            xdg_env = os.environ.get("XDG_RUNTIME_DIR", "")
            if xdg_env:
                runtime_dir = os.path.abspath(xdg_env)
                if not is_private_user_dir(runtime_dir):
                    fail(
                        "XDG_RUNTIME_DIR is not a private user-owned 0700 directory: %s"
                        % runtime_dir
                    )
            else:
                candidate = "/run/user/%d" % euid
                if is_private_user_dir(candidate):
                    runtime_dir = candidate
                else:
                    fail(
                        "no private runtime directory available; set TEXTMATE_HOST_RUNTIME_DIR or XDG_RUNTIME_DIR to a user-owned 0700 directory"
                    )
        lock_dir = runtime_dir
        lock_path = os.path.join(runtime_dir, "textmate-host-adapter.lock")

    # Fixed per-user anchor lock: every invocation of this adapter serializes
    # on the same canonical inode regardless of caller-supplied lock/runtime
    # environment variables, which can only add a second lock, never split the
    # serialization domain.
    anchor_dir, anchor_dir_fd = fixed_lock_dir_fd()
    anchor_path = os.path.join(anchor_dir, "textmate-host-adapter.lock")
    anchor_dir_fd, anchor_lock_fd = acquire_host_lock(
        anchor_dir, anchor_path, preopened_dir_fd=anchor_dir_fd
    )
    if (lock_dir, lock_path) == (anchor_dir, anchor_path):
        lock_dir_fd, lock_fd = anchor_dir_fd, anchor_lock_fd
    else:
        secondary_lock = acquire_host_lock(
            lock_dir, lock_path, (anchor_dir_fd, anchor_lock_fd)
        )
        if secondary_lock is None:
            # Same directory inode or hard link to the anchor lock inode:
            # canonicalize to the already-held anchor lock without a second
            # flock (which would self-deadlock).
            lock_dir, lock_path = anchor_dir, anchor_path
            lock_dir_fd, lock_fd = anchor_dir_fd, anchor_lock_fd
        else:
            lock_dir_fd, lock_fd = secondary_lock

    request_dir_arg = os.path.dirname(request_abs) or "/"
    try:
        request_dir = os.path.realpath(request_dir_arg, strict=True)
        rd_lstat = os.lstat(request_dir)
    except OSError:
        fail("cannot resolve request directory: %s" % request_dir_arg)
    if not stat.S_ISDIR(rd_lstat.st_mode):
        fail(
            "request directory is not a private user-owned 0700 directory: %s"
            % request_dir
        )
    rd_mode = mode_of(rd_lstat)
    if (rd_mode & 0o022) and (rd_mode & 0o1000):
        fail(
            "request directory must be a private user-owned 0700 directory (sticky/shared request directories are rejected): %s"
            % request_dir
        )
    if (rd_mode & 0o077) or (rd_mode & 0o022) or rd_lstat.st_uid != euid:
        fail(
            "request directory is not a private user-owned 0700 directory: %s"
            % request_dir
        )
    if os.path.islink(request_dir) or not is_safe_dir_chain(request_dir):
        fail("request directory has an unsafe ancestor chain: %s" % request_dir)
    shadow_path = os.path.join(request_dir, "modules")

    request_base = os.path.basename(request_abs)
    if request_base in ("", ".", ".."):
        fail("request changed or became unsafe before snapshot: %s" % request_arg)
    # Pin the request directory once and perform every shadow/identity check and
    # the request open relative to that same descriptor, so a same-user actor
    # cannot swap a parent symlink between validation and open.
    request_dir_fd = open_verified_dir_fd(request_dir, "request directory")
    try:
        rd_fd_st = os.fstat(request_dir_fd)
        rd_path_st = os.lstat(request_dir)
        if (
            not stat.S_ISDIR(rd_fd_st.st_mode)
            or rd_fd_st.st_uid != euid
            or (mode_of(rd_fd_st) & 0o077)
            or (rd_fd_st.st_dev, rd_fd_st.st_ino) != (rd_path_st.st_dev, rd_path_st.st_ino)
            or not is_safe_dir_chain(request_dir)
        ):
            fail("request directory changed before snapshot: %s" % request_dir)
        try:
            shadow_st = os.lstat("modules", dir_fd=request_dir_fd)
        except FileNotFoundError:
            shadow_st = None
        except OSError:
            fail("cannot inspect request module shadow entry: %s" % shadow_path)
        if shadow_st is not None:
            fail(
                "request directory contains unexpected module shadow entry: %s"
                % shadow_path
            )
        try:
            request_fd = os.open(
                request_base,
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                dir_fd=request_dir_fd,
            )
        except OSError:
            fail("request changed or became unsafe before snapshot: %s" % request_arg)
        request_fd = move_off_reserved(request_fd)
        try:
            clear_nonblock(request_fd)
            req_fd_st = os.fstat(request_fd)
            if (
                not stat.S_ISREG(req_fd_st.st_mode)
                or req_fd_st.st_uid != euid
            ):
                fail("request changed or became unsafe before snapshot: %s" % request_arg)
            try:
                req_path_st = os.lstat(request_abs)
            except OSError:
                fail("request changed or became unsafe while opening for snapshot: %s" % request_arg)
            if (
                stat.S_ISLNK(req_path_st.st_mode)
                or not stat.S_ISREG(req_path_st.st_mode)
                or (req_path_st.st_dev, req_path_st.st_ino)
                != (req_fd_st.st_dev, req_fd_st.st_ino)
            ):
                fail("request changed or became unsafe while opening for snapshot: %s" % request_arg)
            try:
                request_data = read_all_fd(request_fd, max_request_bytes)
                req_fd_after = os.fstat(request_fd)
                req_path_after = os.lstat(request_abs)
            except OSError:
                fail("failed to snapshot request bytes: %s" % request_arg)
            if (
                stat.S_ISLNK(req_path_after.st_mode)
                or not stat.S_ISREG(req_fd_after.st_mode)
                or req_fd_after.st_uid != euid
                or (req_fd_after.st_dev, req_fd_after.st_ino)
                != (req_fd_st.st_dev, req_fd_st.st_ino)
                or (req_path_after.st_dev, req_path_after.st_ino)
                != (req_fd_st.st_dev, req_fd_st.st_ino)
                or req_fd_after.st_size != req_fd_st.st_size
                or req_fd_after.st_mtime_ns != req_fd_st.st_mtime_ns
                or req_fd_after.st_ctime_ns != req_fd_st.st_ctime_ns
            ):
                fail("request changed while reading snapshot: %s" % request_arg)
        finally:
            try:
                os.close(request_fd)
            except OSError:
                pass
    finally:
        try:
            os.close(request_dir_fd)
        except OSError:
            pass

    if len(request_data) > max_request_bytes:
        fail("request exceeds maximum size of %d bytes" % max_request_bytes)
    try:
        request_data.decode("utf-8", "strict")
    except UnicodeDecodeError:
        fail("request is not valid UTF-8", 3)
    if b"\xef\xbf\xbd" in request_data:
        fail("request contains U+FFFD replacement marker", 4)
    if b"\x00" in request_data:
        fail("request contains embedded NUL byte", 5)

    # Keep the validated request snapshot sealed on fd 8.
    try:
        make_sealed_memfd(
            "textmate-request-snapshot", request_data, 8
        )
    except OSError:
        fail("cannot create sealed request snapshot")

    pins = load_runtime_pins(adapter_real)
    rb_fd = open_runtime_fd(adapter_real, pins)
    # Reserve descriptors 7, 8 and 10 for the sealed execution bundle, sealed
    # request snapshot, and sealed pinned runtime view. Relocate a low runtime
    # fd that collides with them before later dup2 calls can clobber it.
    rb_fd = move_off_reserved(rb_fd)

    try:
        # Derive pins and allowlisted modules from one canonical adapter root,
        # so invoking through a symlinked adapter cannot split trust anchors.
        adapter_dir = os.path.dirname(adapter_real)
        repo_root = os.path.realpath(os.path.join(adapter_dir, ".."), strict=True)
        modules_dir = os.path.join(repo_root, "modules")
        mod_dir_st = os.lstat(modules_dir)
    except OSError:
        fail("cannot resolve repository root for allowlisted modules")
    if (
        stat.S_ISLNK(mod_dir_st.st_mode)
        or not stat.S_ISDIR(mod_dir_st.st_mode)
        or mod_dir_st.st_uid != euid
        or (mode_of(mod_dir_st) & 0o022)
        or not is_safe_dir_chain(repo_root)
    ):
        fail("repository modules directory is not a regular user-owned directory")

    module_src = os.path.join(modules_dir, "textmate.rbl")
    try:
        mod_lstat = os.lstat(module_src)
    except OSError:
        fail("allowlisted module source is not a regular non-symlink user-owned file: %s" % module_src)
    if (
        stat.S_ISLNK(mod_lstat.st_mode)
        or not stat.S_ISREG(mod_lstat.st_mode)
        or mod_lstat.st_uid != euid
    ):
        fail("allowlisted module source is not a regular non-symlink user-owned file: %s" % module_src)
    if mode_of(mod_lstat) & 0o022:
        fail("allowlisted module source is group/other writable: %s" % module_src)
    modules_dir_fd = open_verified_dir_fd(modules_dir, "repository modules directory")
    try:
        modules_fd_st = os.fstat(modules_dir_fd)
        if (
            modules_fd_st.st_uid != euid
            or mode_of(modules_fd_st) & 0o022
            or (modules_fd_st.st_dev, modules_fd_st.st_ino) != (mod_dir_st.st_dev, mod_dir_st.st_ino)
        ):
            fail("repository modules directory changed before opening: %s" % modules_dir)
        try:
            module_fd = os.open(
                "textmate.rbl",
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                dir_fd=modules_dir_fd,
            )
        except OSError:
            fail("cannot open allowlisted module source: %s" % module_src)
        module_fd = move_off_reserved(module_fd)
        try:
            clear_nonblock(module_fd)
            mod_fd_st = os.fstat(module_fd)
            try:
                mod_path_st = os.lstat(module_src)
            except OSError:
                fail("allowlisted module source changed while opening: %s" % module_src)
            if (
                stat.S_ISLNK(mod_path_st.st_mode)
                or not stat.S_ISREG(mod_fd_st.st_mode)
                or mod_fd_st.st_uid != euid
                or (mod_path_st.st_dev, mod_path_st.st_ino)
                != (mod_fd_st.st_dev, mod_fd_st.st_ino)
            ):
                fail("allowlisted module source changed while opening: %s" % module_src)
            try:
                module_data = read_all_fd(module_fd, MAX_MODULE_BYTES_HARD_CAP)
                mod_fd_after = os.fstat(module_fd)
            except OSError:
                fail("failed to copy allowlisted module: %s" % module_src)
            if len(module_data) > MAX_MODULE_BYTES_HARD_CAP:
                fail("allowlisted module source exceeds size limit: %s" % module_src)
            if (
                mod_fd_after.st_size != mod_fd_st.st_size
                or mod_fd_after.st_mtime_ns != mod_fd_st.st_mtime_ns
                or mod_fd_after.st_ctime_ns != mod_fd_st.st_ctime_ns
                or mod_fd_after.st_ino != mod_fd_st.st_ino
                or mod_fd_after.st_dev != mod_fd_st.st_dev
            ):
                fail("allowlisted module source changed while reading: %s" % module_src)
        finally:
            try:
                os.close(module_fd)
            except OSError:
                pass
    finally:
        try:
            os.close(modules_dir_fd)
        except OSError:
            pass

    module_pin = pins.get(MODULE_PIN_KEY)
    if module_pin is None:
        fail("pinned runtime identity file does not pin allowlisted module: %s" % MODULE_PIN_KEY)
    if not hmac.compare_digest(
        hashlib.sha256(module_data).hexdigest(), module_pin
    ):
        fail("allowlisted module source does not match pinned module identity")
    if b"\x00" in module_data or b"\xef\xbf\xbd" in module_data:
        fail("allowlisted module source contains forbidden bytes: %s" % module_src)
    try:
        module_text = module_data.decode("utf-8", "strict")
    except UnicodeDecodeError:
        fail("allowlisted module source is not valid UTF-8: %s" % module_src)
    if "\r" in module_text:
        fail("allowlisted module source contains unsupported CR line endings: %s" % module_src)
    if re.match(r"^module[ \t]+textmate[ \t]*(?:\r?\n|\Z)", module_text) is None:
        fail("allowlisted module source does not define module textmate: %s" % module_src)
    if re.search(r"(?m)^[ \t]*export[ \t]+all\b", module_text) is not None:
        fail("allowlisted module source must not use export all: %s" % module_src)
    if re.search(r"(?m)^export[ \t]+[A-Za-z_]", module_text) is None:
        fail("allowlisted module source declares no public API exports: %s" % module_src)
    closing = re.search(r"(?m)^end[ \t]*\n?\Z", module_text)
    if closing is None:
        fail("allowlisted module source is incomplete: %s" % module_src)
    # Defense-in-depth block balance check before bundling; the pinned SHA-256
    # identity remains the authoritative module integrity gate.
    block_depth = 0
    for line in module_text.split("\n"):
        if re.match(r"^(?:module|to|if|while|for each)\b", line) is not None:
            block_depth += 1
        elif re.match(r"^end\b", line) is not None:
            block_depth -= 1
            if block_depth < 0:
                fail("allowlisted module source has unbalanced block terminators: %s" % module_src)
    if block_depth != 0:
        fail("allowlisted module source has unbalanced block structure: %s" % module_src)
    # Never inject `export all`: the module source itself lists its public API
    # and keeps internal helpers private to the bundled module.
    bundled_module = module_text if module_text.endswith("\n") else module_text + "\n"
    bundle_data = bundled_module.encode("utf-8") + request_data

    try:
        make_sealed_memfd("textmate-execution-bundle", bundle_data, 7)
    except OSError:
        fail("cannot create sealed descriptor-rooted execution bundle")

    # Final descriptor-relative identity check on both the serialization
    # directory and lock file (never open/reopen through the lock pathname).
    final_lock_name = os.path.basename(lock_path)
    try:
        final_lock_path_st = lstat_at(lock_dir_fd, final_lock_name, "lock file: %s" % lock_path)
        final_lock_fd_st = os.fstat(lock_fd)
        final_dir_path_st = os.lstat(lock_dir)
        final_dir_fd_st = os.fstat(lock_dir_fd)
    except OSError:
        fail("lock file changed before execution: %s" % lock_path)
    if (
        final_lock_path_st is None
        or stat.S_ISLNK(final_lock_path_st.st_mode)
        or not stat.S_ISREG(final_lock_path_st.st_mode)
        or final_lock_path_st.st_uid != euid
        or not stat.S_ISREG(final_lock_fd_st.st_mode)
        or final_lock_fd_st.st_uid != euid
        or (
            final_lock_path_st.st_dev,
            final_lock_path_st.st_ino,
        )
        != (final_lock_fd_st.st_dev, final_lock_fd_st.st_ino)
    ):
        fail("lock file inode changed before execution: %s" % lock_path)
    if (
        stat.S_ISLNK(final_dir_path_st.st_mode)
        or not stat.S_ISDIR(final_dir_path_st.st_mode)
        or final_dir_path_st.st_uid != euid
        or not stat.S_ISDIR(final_dir_fd_st.st_mode)
        or final_dir_fd_st.st_uid != euid
        or (
            final_dir_path_st.st_dev,
            final_dir_path_st.st_ino,
        )
        != (final_dir_fd_st.st_dev, final_dir_fd_st.st_ino)
    ):
        fail("lock directory inode changed before execution: %s" % lock_dir)

    anchor_st = os.fstat(anchor_lock_fd)
    anchor_dir_st = os.fstat(anchor_dir_fd)
    if (
        not stat.S_ISREG(anchor_st.st_mode)
        or anchor_st.st_uid != euid
        or not stat.S_ISDIR(anchor_dir_st.st_mode)
        or anchor_dir_st.st_uid != euid
        or (mode_of(anchor_st) & 0o022)
        or (mode_of(anchor_dir_st) & 0o077)
    ):
        fail("fixed per-user lock anchor changed before execution")

    # Pin execution CWD to a fresh unlinked empty private directory so a
    # hostile caller CWD containing modules/textmate.rbl cannot influence
    # import resolution or runtime relative path lookup. Every operation is
    # done relative to a pinned parent dirfd (never a pathname) and the entered
    # directory is verified unlinked (st_nlink == 0) before fchdir, so a
    # same-user rename/replace race cannot leave a poppable shadow tree.
    try:
        cwd_parent_fd = open_verified_dir_fd(request_dir, "runtime working directory parent")
        try:
            cwd_name = ".textmate_cwd." + os.urandom(16).hex()
            os.mkdir(cwd_name, 0o700, dir_fd=cwd_parent_fd)
            cwd_fd = os.open(
                cwd_name,
                os.O_RDONLY
                | os.O_DIRECTORY
                | os.O_NOFOLLOW
                | os.O_NONBLOCK
                | os.O_CLOEXEC,
                dir_fd=cwd_parent_fd,
            )
            cwd_fd = move_off_reserved(cwd_fd)
            clear_nonblock(cwd_fd)
            cwd_fd_st = os.fstat(cwd_fd)
            cwd_path_st = os.lstat(cwd_name, dir_fd=cwd_parent_fd)
            if (
                not stat.S_ISDIR(cwd_fd_st.st_mode)
                or cwd_fd_st.st_uid != euid
                or (mode_of(cwd_fd_st) & 0o077)
                or (cwd_fd_st.st_dev, cwd_fd_st.st_ino)
                != (cwd_path_st.st_dev, cwd_path_st.st_ino)
            ):
                try:
                    os.close(cwd_fd)
                except OSError:
                    pass
                try:
                    os.rmdir(cwd_name, dir_fd=cwd_parent_fd)
                except OSError:
                    pass
                fail("runtime working directory changed before chdir")
            os.rmdir(cwd_name, dir_fd=cwd_parent_fd)
            if os.fstat(cwd_fd).st_nlink != 0:
                os.close(cwd_fd)
                fail("runtime working directory is still linked after unlink")
            os.fchdir(cwd_fd)
            os.close(cwd_fd)
        finally:
            os.close(cwd_parent_fd)
    except SystemExit:
        raise
    except OSError:
        fail("cannot prepare pinned runtime working directory")

    try:
        os.set_inheritable(7, True)
        os.set_inheritable(8, True)
        if rb_fd != 10:
            os.dup2(rb_fd, 10)
            os.close(rb_fd)
            rb_fd = 10
        os.set_inheritable(rb_fd, True)
    except OSError:
        fail("cannot configure descriptor-rooted execution view")

    # PATH is explicitly outside the trusted boundary; the child receives a
    # pinned PATH with loader/interpreter hijack variables and host-adapter
    # control knobs stripped so they cannot influence the pinned runtime.
    child_env = sanitized_child_env()
    blocked_signals = {signal.SIGHUP, signal.SIGINT, signal.SIGTERM}
    try:
        old_signal_mask = signal.pthread_sigmask(signal.SIG_BLOCK, blocked_signals)
    except (AttributeError, OSError):
        old_signal_mask = None
    def restore_child_signal_mask():
        # Signals are blocked in the adapter only across spawn so no signal can
        # arrive before active_child is published. The child must inherit the
        # original (unblocked) mask, otherwise SIGTERM is ignored until SIGKILL.
        if old_signal_mask is not None:
            signal.pthread_sigmask(signal.SIG_SETMASK, old_signal_mask)
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        signal.signal(signal.SIGINT, signal.SIG_DFL)
        signal.signal(signal.SIGHUP, signal.SIG_DFL)

    try:
        try:
            active_child = subprocess.Popen(
                ["/proc/self/fd/10", "run", "/proc/self/fd/7", *runtime_args],
                pass_fds=(7, 8, 10),
                close_fds=True,
                env=child_env,
                start_new_session=True,
                preexec_fn=restore_child_signal_mask,
            )
        except OSError as exc:
            fail("rb runtime unavailable (pinned descriptor): %s" % exc)
        else:
            try:
                child_stat = read_proc_stat(active_child.pid)
                active_child.tm_starttime = child_stat[4] if child_stat is not None else None
            except Exception:
                active_child.tm_starttime = None
        finally:
            if rb_fd != 10:
                try:
                    os.close(rb_fd)
                except OSError:
                    pass
            else:
                try:
                    os.close(10)
                except OSError:
                    pass
    finally:
        # Deliver any signal that arrived during spawn only after active_child is
        # published, so the handler always owns and terminates the new group.
        if old_signal_mask is not None:
            signal.pthread_sigmask(signal.SIG_SETMASK, old_signal_mask)
    child = active_child
    rc = child.wait()
    # The direct child is now reaped; clear ownership before any further
    # teardown so a signal handler cannot reference a recyclable PID. Remaining
    # descendants (including setsid/setpgid escapees adopted via
    # PR_SET_CHILD_SUBREAPER) are tracked by parent tree and verified pidfds,
    # with no unverified kill/killpg by numeric PGID.
    active_child = None
    signal_process_tree(None, signal.SIGKILL)
    reap_any_children()
    if not wait_descendants_gone(None, None, 5.0):
        signal_process_tree(None, signal.SIGKILL)
        wait_descendants_gone(None, None, 1.0)
    if rc < 0:
        return 128 + (-rc)
    return rc


if __name__ == "__main__":
    try:
        status = main()
    finally:
        cleanup()
    sys.exit(status)
PY
