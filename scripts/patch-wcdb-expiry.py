#!/usr/bin/env python3
"""Remove the hard-coded 2026-09-30 expiry from WeFlow's macOS WCDB library.

WeFlow 26.5.25 (and the 4.3.0 source tree) ships a macOS arm64
``libwcdb_api.dylib`` with two date checks that both expire at
2026-09-30 23:59:59 local time:

* ``InitProtection`` at file offset 0x6cc4
* ``wcdb_init`` at file offset 0x6e30

Both are ``B.LE`` branches that fall through to the failure path once the
current time passes the limit.  Replacing them with unconditional branches
keeps the rest of the library's integrity checks intact while allowing the
already-installed app to open the local WeChat database again.

Usage:
    python3 scripts/patch-wcdb-expiry.py
    python3 scripts/patch-wcdb-expiry.py --app /Applications/WeFlow.app
    python3 scripts/patch-wcdb-expiry.py --source /path/to/WeFlow
    python3 scripts/patch-wcdb-expiry.py --source-only --source /path/to/WeFlow
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path


RELATIVE_LIBRARY = Path(
    "Contents/Resources/resources/wcdb/macos/universal/libwcdb_api.dylib"
)
SOURCE_LIBRARY = Path("resources/wcdb/macos/universal/libwcdb_api.dylib")

# (file offset, original instruction, patched instruction, description)
PATCHES = (
    (0x6CC4, b"\x8d\x00\x00\x54", b"\x04\x00\x00\x14", "InitProtection expiry"),
    (0x6E30, b"\x8d\x06\x00\x54", b"\x34\x00\x00\x14", "wcdb_init expiry"),
)


def patch_library(path: Path) -> bool:
    if not path.is_file():
        raise SystemExit(f"library not found: {path}")

    data = bytearray(path.read_bytes())
    changed = False
    for offset, original, patched, label in PATCHES:
        current = bytes(data[offset : offset + 4])
        if current == patched:
            print(f"  already patched: {label}")
            continue
        if current != original:
            raise SystemExit(
                f"unexpected bytes at 0x{offset:x} ({current.hex()}); "
                f"this file is not the expected WeFlow 26.5.25/4.3.0 library"
            )
        data[offset : offset + 4] = patched
        changed = True
        print(f"  patched {label} at 0x{offset:x}")

    if changed:
        path.write_bytes(data)
        subprocess.run(
            ["codesign", "--force", "--sign", "-", str(path)],
            check=True,
        )
    return changed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--app",
        default="/Applications/WeFlow.app",
        help="installed WeFlow.app (default: /Applications/WeFlow.app)",
    )
    parser.add_argument(
        "--source",
        default=None,
        help="WeFlow source checkout root; when set, also patch its resources/.../libwcdb_api.dylib",
    )
    parser.add_argument(
        "--source-only",
        action="store_true",
        help="patch only the source tree (requires --source), not the installed app",
    )
    args = parser.parse_args()

    if sys.platform != "darwin":
        raise SystemExit("this patch is for the macOS arm64 build only")

    app = Path(args.app)
    source = Path(args.source).expanduser() if args.source else None

    if args.source_only and source is None:
        raise SystemExit("--source-only requires --source /path/to/WeFlow")

    if not args.source_only:
        library = app / RELATIVE_LIBRARY
        print(f"installed app: {library}")
        if patch_library(library):
            # Re-signing the bundle keeps macOS's resource seal and the
            # keychain access prompt consistent with the patched library.
            subprocess.run(
                ["codesign", "--force", "--deep", "--sign", "-", str(app)],
                check=True,
            )
            print("  re-signed the app bundle")
        else:
            print("  no changes needed")

    if source is not None:
        source_library = source / SOURCE_LIBRARY
        print(f"source tree:   {source_library}")
        if not source_library.is_file():
            raise SystemExit(f"source tree library not found: {source_library}")
        patch_library(source_library)
    elif not args.source_only:
        print("source tree:   skipped (pass --source /path/to/WeFlow to patch it too)")

    print("done")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
