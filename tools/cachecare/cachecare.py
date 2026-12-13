#!/usr/bin/python3 -I
"""Preview or expire old developer caches on macOS."""

import argparse
import collections
import datetime
import fcntl
import os
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path

LABEL = "local.cachecare.daily"
GIB = 1024**3
HOME = Path.home().resolve()
STATE = HOME / "Library/Logs/cachecare"
PLIST = HOME / "Library/LaunchAgents" / (LABEL + ".plist")
PROGRAM = HOME / ".local/bin/cachecare"


def usage():
    # APFS shares space between volumes. Match the percentage shown by df.
    row = (
        subprocess.check_output(["/bin/df", "-k", str(HOME)], text=True)
        .splitlines()[-1]
        .split()
    )
    return int(row[4].rstrip("%")), int(row[3]) / 1024**2


def active_paths():
    raw = subprocess.check_output(
        ["/usr/sbin/lsof", "-nP", "-u", str(os.getuid()), "-Fn0"], timeout=60
    )
    return {
        Path(os.fsdecode(item[1:]))
        for item in raw.split(b"\0")
        if item.startswith(b"n/")
    }


def safe(path):
    return (
        path.is_relative_to(HOME)
        and path != HOME
        and path.resolve() == path
        and path.stat().st_uid == os.getuid()
        and path.stat().st_dev == HOME.stat().st_dev
    )


def fail(error):
    if not isinstance(error, FileNotFoundError):
        raise error


def inspect_tree(path, cutoff, busy):
    """Reject a whole item if anything is recent, mounted, in use or unexpected."""
    if not safe(path) or any(p == path or p.is_relative_to(path) for p in busy):
        return None
    stack = [path]
    size = 0
    while stack:
        current = stack.pop()
        info = current.lstat()
        if (
            info.st_mtime >= cutoff
            or info.st_uid != os.getuid()
            or info.st_dev != HOME.stat().st_dev
            or current.name == ".git"
        ):
            return None
        if stat.S_ISDIR(info.st_mode):
            stack.extend(current.iterdir())
        elif not (stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)):
            return None
        size += info.st_blocks * 512
    return size


def walk(root):
    if root.is_dir() and safe(root):
        device = HOME.stat().st_dev
        for folder, dirs, files in os.walk(root, onerror=fail):
            base = Path(folder)
            dirs[:] = [
                d
                for d in dirs
                if d
                not in {
                    ".git",
                    ".cache",
                    ".venv",
                    "node_modules",
                    "target",
                    ".next",
                    ".turbo",
                    "vendor",
                    "dist",
                    ".pnpm",
                }
                and (base / d).lstat().st_dev == device
            ]
            yield base, files


def ignored_cache(path):
    # Only untracked, ignored output in a Git checkout is eligible.
    args = ["/usr/bin/git", "--no-optional-locks", "-c", "core.fsmonitor=false"]
    if subprocess.run(
        args + ["check-ignore", "-q", "--", path.name + "/"],
        cwd=path.parent,
        check=False,
        capture_output=True,
    ).returncode:
        return False
    tracked = subprocess.run(
        args + ["ls-files", "--", path.name],
        cwd=path.parent,
        check=False,
        capture_output=True,
    )
    return tracked.returncode == 0 and not tracked.stdout


def project_items(root, occupied):
    for base, files in walk(root):
        if not {"Cargo.toml", "package.json"}.intersection(files):
            continue
        if base in occupied:
            continue
        target = base / "target"
        marker = target / "CACHEDIR.TAG"
        if (
            "Cargo.toml" in files
            and marker.is_file()
            and safe(marker)
            and marker.stat().st_size < 4096
            and marker.read_bytes()[:43]
            == b"Signature: 8a477f597d28d172789f06886806bc55"
        ):
            for profile in ("debug", "release"):
                yield "Cargo", target / profile / "incremental"
        if "package.json" in files:
            for name in (".next/cache", ".turbo/cache"):
                yield name, base / name


def items(roots, busy):
    caches = HOME / "Library/Caches"
    for name, root, pattern in (
        ("Go", caches / "go-build", r"[0-9a-f]{2}/[0-9a-f]{64}-[ad]"),
        ("Homebrew", caches / "Homebrew/downloads", r"[0-9a-f]{64}--[^/]+"),
        ("pnpm", caches / "pnpm", r"(?:v11/)?metadata(?:-full)?(?:-v[\d.]+)?/.+\.json"),
    ):
        for folder, files in walk(root):
            for filename in files:
                path = folder / filename
                if not filename.endswith(".incomplete") and re.fullmatch(
                    pattern, str(path.relative_to(root))
                ):
                    yield name, path
    npx = HOME / ".npm/_npx"
    if npx.is_dir() and safe(npx):
        for entry in npx.iterdir():
            if (
                re.fullmatch("[0-9a-f]{16}", entry.name)
                and entry.is_dir()
                and safe(entry)
                and (entry / "package-lock.json").is_file()
                and {p.name for p in entry.iterdir()}
                <= {"package.json", "package-lock.json", "node_modules"}
            ):
                yield "npx", entry
    occupied = busy | {
        parent for path in busy if path.is_relative_to(HOME) for parent in path.parents
    }
    for root in roots:
        for name, path in project_items(root, occupied):
            if path.is_dir() and safe(path) and ignored_cache(path):
                yield name, path


def colima(days, apply):
    """Never inherit a remote Docker context or start a VM."""
    sock = HOME / ".colima/default/docker.sock"
    cli = next(
        (
            p
            for p in ("/opt/homebrew/bin/docker", "/usr/local/bin/docker")
            if os.access(p, os.X_OK)
        ),
        None,
    )
    if not cli or not sock.is_socket() or not safe(sock):
        print("Colima unavailable, skipped")
        return
    print(f"Colima unused build cache older than {days} days (excluded from estimate)")
    if apply:
        subprocess.run(
            [
                cli,
                "--host",
                f"unix://{sock}",
                "builder",
                "prune",
                "--all",
                "--force",
                "--filter",
                f"until={days * 24}h",
            ],
            env={
                "HOME": str(HOME),
                "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            },
            check=True,
            timeout=600,
            stdout=subprocess.DEVNULL,
        )


def clean(args):
    percent, before = usage()
    print(
        datetime.datetime.now().isoformat(timespec="seconds"),
        f"disk {percent}% free {before:.2f} GiB",
    )
    if args.command == "auto" and percent < args.threshold:
        print("Below threshold, skipped.")
        return
    apply = args.command != "preview"
    cutoff = time.time() - args.days * 86400
    busy = active_paths()
    if not busy:
        raise RuntimeError("No open-file information available")
    counts = collections.Counter()
    sizes = collections.Counter()
    skipped = 0
    print("Cleaning" if apply else "Preview", f"older than {args.days} days")
    for name, path in items(args.root, busy):
        try:
            if (
                not path.exists()
                or path.is_symlink()
                or path.lstat().st_mtime >= cutoff
            ):
                continue
            if name in {"Go", "Homebrew", "pnpm"} and not path.is_file():
                continue
            size = inspect_tree(path, cutoff, busy if path.is_dir() else {path} & busy)
            if size is None:
                continue
            if args.verbose:
                print(name, path)
            if apply:
                if path.is_dir():
                    if not shutil.rmtree.avoids_symlink_attacks:
                        raise RuntimeError("Safe directory removal unavailable")
                    current = active_paths()
                    if not current or inspect_tree(path, cutoff, current) is None:
                        continue
                    shutil.rmtree(path)
                else:
                    path.unlink()
            counts[name] += 1
            sizes[name] += size
        except OSError as error:
            skipped += 1
            if args.verbose:
                print(error, file=sys.stderr)
    for name, size in sizes.most_common():
        print(f"{name:14} {counts[name]:7} items  {size / GIB:7.3f} GiB")
    print(
        f"Total {sum(sizes.values()) / GIB:.3f} GiB (allocated blocks), errors {skipped}"
    )
    if args.colima:
        colima(args.days, apply)
    if apply:
        percent, after = usage()
        print(
            f"disk {percent}% free {after:.2f} GiB, net change {after - before:+.2f} GiB"
        )
    if skipped:
        raise SystemExit(1)


def schedule(args):
    domain = f"gui/{os.getuid()}"
    service = f"{domain}/{LABEL}"

    def loaded():
        return (
            subprocess.run(
                ["/bin/launchctl", "print", service], check=False, capture_output=True
            ).returncode
            == 0
        )

    if args.command == "status":
        print("Loaded" if loaded() else "Inactive", PLIST)
        if PLIST.exists():
            print(plistlib.loads(PLIST.read_bytes())["ProgramArguments"])
        print("Log", STATE / "daily.log")
        return
    if PLIST.is_symlink() or (
        PLIST.exists() and plistlib.loads(PLIST.read_bytes()).get("Label") != LABEL
    ):
        raise RuntimeError("Unexpected launch agent file")
    if args.command == "enable" and (
        not PROGRAM.is_file() or not os.access(PROGRAM, os.X_OK)
    ):
        raise RuntimeError(f"Install the executable at {PROGRAM} first")
    if loaded():
        subprocess.run(["/bin/launchctl", "bootout", service], check=True)
    if args.command == "disable":
        PLIST.unlink(missing_ok=True)
        return
    argv = [
        str(PROGRAM),
        "auto",
        "--threshold",
        str(args.threshold),
        "--days",
        str(args.days),
    ]
    if args.colima:
        argv.append("--colima")
    for root in args.root:
        argv.extend(["--root", str(root)])
    job = {
        "Label": LABEL,
        "ProgramArguments": argv,
        "StartCalendarInterval": {"Hour": 4, "Minute": 15},
        "ProcessType": "Background",
        "LowPriorityIO": True,
        "StandardOutPath": str(STATE / "daily.log"),
        "StandardErrorPath": str(STATE / "daily.log"),
    }
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    PLIST.write_bytes(plistlib.dumps(job))
    subprocess.run(["/bin/launchctl", "bootstrap", domain, str(PLIST)], check=True)
    print("Enabled daily at 04:15 local time", PLIST)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command",
        nargs="?",
        default="preview",
        choices=["preview", "clean", "auto", "enable", "disable", "status"],
    )
    parser.add_argument(
        "--days", type=int, default=14, help="minimum age in days (default 14)"
    )
    parser.add_argument(
        "--threshold", type=int, default=80, help="auto trigger percentage (default 80)"
    )
    parser.add_argument(
        "--root", type=Path, action="append", help="project tree under home, repeatable"
    )
    parser.add_argument(
        "--colima",
        action=argparse.BooleanOptionalAction,
        help="include old local Colima build cache",
    )
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()
    if not 1 <= args.days <= 3650 or not 1 <= args.threshold <= 100:
        parser.error("require 1–3650 days and 1–100 percent")
    if args.command in {"preview", "auto", "clean"} and PLIST.is_file():
        saved = plistlib.loads(PLIST.read_bytes())["ProgramArguments"]
        if args.colima is None:
            args.colima = "--colima" in saved
        args.root = args.root or [
            Path(saved[i + 1]) for i, flag in enumerate(saved) if flag == "--root"
        ]
    args.root = args.root or [HOME / "Projects"]
    for root in args.root:
        if (
            not root.is_absolute()
            or root == HOME
            or not root.is_relative_to(HOME)
            or root.resolve() != root
        ):
            parser.error("use an absolute, non-symlink subdirectory of home")
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True)
    if not safe(STATE):
        raise RuntimeError("Unsafe log directory")
    if args.command == "status":
        schedule(args)
        return
    with (STATE / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError("Another cachecare operation is running") from error
        if args.command in {"enable", "disable"}:
            schedule(args)
        else:
            clean(args)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
