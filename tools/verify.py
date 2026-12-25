#!/usr/bin/env python3
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright 2026 Anton (darkcite)
"""Does the live app match the public code? (docs/P2P-CHAT.md §17.2)

    git clone https://github.com/darkcite/ephem && cd ephem
    python3 tools/verify.py            # live site  = this checkout, file by file
    python3 tools/verify.py --build    # this checkout's app/pkg = what its source builds
    python3 tools/verify.py --at DIR   # a copy saved from a browser instead of the live site

The first check needs only Python. The second runs ./build.sh in a temporary copy and needs the
toolchain of tools/toolchain.txt. Together: the live app is what the source says. A check from
your computer says what the site served to it, not what it serves to somebody else; compare the
build id this prints with the one at the bottom of Settings in your app.
"""
import argparse
import base64
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIVE = "https://darkcite.github.io/ephem/app/"
MODULES = ["ephem_bg.wasm", "ephem_tor_bg.wasm", "ephem_pow.wasm", "ephem.js", "ephem_tor.js"]


def sri(data: bytes) -> str:
    return "sha384-" + base64.b64encode(hashlib.sha384(data).digest()).decode()


def manifest(sw: bytes) -> tuple[str, dict[str, str]]:
    """The build id and the files (with their hashes) that a service worker accepts."""
    text = sw.decode()
    version = re.search(r'^const VERSION = [\'"]([0-9a-f]+)[\'"]', text, re.M)
    lists = re.findall(r"^const (?:FILES|TOR_FILES|LANG_FILES) = (\{.*?\});", text, re.M)
    if not version or len(lists) < 2:
        raise SystemExit("sw.js: no version or file list in it: not a build of Ephem")
    return version[1], {name: want for part in lists for name, want in json.loads(part).items()}


def git(*args: str) -> str:
    return subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True, check=False).stdout.strip()


def compare_site(read, where: str) -> bool:
    """Every file the live service worker names, and sw.js itself, against this checkout."""
    live = read("sw.js")
    version, files = manifest(live)
    ours, _ = manifest((ROOT / "app/sw.js").read_bytes())
    print(f"{where}: build {version}")
    print(f"this checkout: build {ours} (commit {git('rev-parse', '--short', 'HEAD') or 'unknown'}{', with local changes' if git('status', '--porcelain', 'app') else ''})")
    bad = [] if live == (ROOT / "app/sw.js").read_bytes() else ["sw.js"]
    for name, want in files.items():
        path = "index.html" if name == "./" else name
        served, local = read(path), ROOT / "app" / path
        if sri(served) != want or not local.exists() or local.read_bytes() != served:
            bad.append(path)
    for name in bad:
        print(f"  DIFFERENT {name}")
    if bad and version != ours:
        print("The builds differ: check out the commit that is live (git pull, or wait a minute after a push).")
    print(f"{len(files) + 1 - len(bad)} of {len(files) + 1} files are the same")
    return not bad


def compare_build() -> bool:
    """app/pkg against a build of this checkout's source in another directory."""
    with tempfile.TemporaryDirectory(prefix="ephem-verify-") as tmp:
        copy = pathlib.Path(tmp) / "source"
        copy.mkdir()
        for name in git("ls-files", "-co", "--exclude-standard").splitlines():
            if (ROOT / name).is_file():
                (copy / name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, copy / name)
        print("building (several minutes)…", flush=True)
        run = subprocess.run(["./build.sh"], cwd=copy, env={**os.environ, "CARGO_TARGET_DIR": str(copy / "target")}, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, check=False)
        notes = [line for line in run.stderr.splitlines() if re.match(r"note: not|[<>] |error", line)]
        print("\n".join(notes))
        if run.returncode:
            raise SystemExit(f"build.sh failed:\n{run.stderr[-2000:]}")
        ok = True
        for name in MODULES:
            a, b = (d / "app/pkg" / name for d in (ROOT, copy))
            same = a.read_bytes() == b.read_bytes()
            ok &= same
            print(f"  {'same     ' if same else 'DIFFERENT'} {name}  {hashlib.sha256(b.read_bytes()).hexdigest()}")
        return ok


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--build", action="store_true", help="rebuild the modules from source and compare")
    p.add_argument("--at", metavar="DIR", help="compare a saved copy of app/ instead of the live site")
    p.add_argument("--site", default=LIVE, help=f"another address (default {LIVE})")
    a = p.parse_args()
    if a.build:
        ok = compare_build()
    elif a.at:
        ok = compare_site(lambda name: (pathlib.Path(a.at) / name).read_bytes(), a.at)
    else:
        def fetch(name: str) -> bytes:
            with urllib.request.urlopen(a.site + name, timeout=60) as r:
                return r.read()
        ok = compare_site(fetch, a.site)
    print("OK" if ok else "NOT THE SAME")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
