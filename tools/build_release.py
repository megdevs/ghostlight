"""Build the Windows app with PyInstaller and package it as a release ZIP.

Usage (from the build virtual environment, see README.md):
    python tools/build_release.py                 # writes dist/Ghostlight.zip
    python tools/build_release.py --version 1.2.0 # writes dist/Ghostlight-1.2.0.zip

The files to bundle or place in the archive are read from the table under
"## Windows release archive" in README.md, so the README stays the single source
of truth. Third-party license texts for everything bundled are collected into
THIRD-PARTY-NOTICES.txt.
"""
import argparse
import re
import subprocess
import sys
import zipfile
from importlib import metadata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SECTION = "## Windows release archive"
BUILD = ROOT / "build"
APP_NAME = "Ghostlight"
# Every bundled third-party package is one of these or one of their dependencies.
# Add a package here when the app starts importing it, so its license is included.
RUNTIME_ROOTS = ("pywebview", "pypdf")
NOTICES = "THIRD-PARTY-NOTICES.txt"
MIT_TEXT = """Copyright (c) {holder}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE."""


def release_files(readme: Path) -> dict:
    """Return {"bundled": [...], "archive root": [...]} from the README table."""
    text = readme.read_text(encoding="utf-8")
    start = text.find(SECTION)
    if start < 0:
        sys.exit(f"README.md has no '{SECTION}' section.")
    section = text[start + len(SECTION):]
    end = section.find("\n## ")
    if end >= 0:
        section = section[:end]

    files = {"bundled": [], "archive root": []}
    for line in section.splitlines():
        line = line.strip()
        if not line.startswith("|") or set(line) <= set("|-: "):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if len(cells) < 3 or cells[2].lower() not in files:
            continue
        for name in re.findall(r"`([^`]+)`", cells[1]):
            if name not in files[cells[2].lower()]:
                files[cells[2].lower()].append(name)
    if not files["bundled"] or not files["archive root"]:
        sys.exit(f"The '{SECTION}' table in README.md needs bundled and archive root files.")
    return files


def runtime_distributions() -> list:
    """The bundled third-party distributions: RUNTIME_ROOTS and their installed requirements."""
    from packaging.requirements import Requirement

    seen, queue = {}, list(RUNTIME_ROOTS)
    while queue:
        name = queue.pop()
        dist = metadata.distribution(name)
        key = dist.metadata["Name"].lower()
        if key in seen:
            continue
        seen[key] = dist
        for spec in dist.requires or []:
            requirement = Requirement(spec)
            if requirement.marker is None or requirement.marker.evaluate({"extra": ""}):
                queue.append(requirement.name)
    return sorted(seen.values(), key=lambda d: d.metadata["Name"].lower())


def license_texts(dist) -> list:
    names = ("LICENSE", "LICENCE", "COPYING", "NOTICE", "AUTHORS")
    found = []
    for file in dist.files or []:
        if ".dist-info" in str(file) and any(n in file.name.upper() for n in names):
            text = Path(file.locate()).read_text(encoding="utf-8", errors="replace").strip()
            if text and text not in found:
                found.append(text)
    return found


def write_notices(path: Path) -> None:
    rule = "=" * 72
    python_license = Path(sys.base_prefix) / "LICENSE.txt"
    if not python_license.is_file():
        sys.exit(f"Could not find Python's license at {python_license}.")
    parts = [f"Ghostlight includes the following third-party software.\n\n{rule}\n"
             f"Python {sys.version.split()[0]}\n{rule}\n\n"
             + python_license.read_text(encoding="utf-8", errors="replace").strip()]
    for dist in runtime_distributions():
        name, version = dist.metadata["Name"], dist.version
        texts = license_texts(dist)
        declared = dist.metadata.get("License-Expression") or dist.metadata.get("License") or "unknown"
        if not texts and declared.strip().upper() in ("MIT", "MIT LICENSE"):
            # Some packages declare MIT without shipping the text; use the standard text and author.
            texts = ["License: MIT (declared in package metadata)\n\n"
                     + MIT_TEXT.format(holder=dist.metadata.get("Author") or name + " authors")]
        if not texts:
            sys.exit(f"No license file found for {name} {version} (declared: {declared}).")
        parts.append(f"{rule}\n{name} {version}\n{rule}\n\n" + "\n\n".join(texts))
    path.write_text("\n\n".join(parts) + "\n", encoding="utf-8")


def build_app(bundled: list) -> Path:
    try:
        import PyInstaller  # noqa: F401
        import webview  # noqa: F401
    except ImportError:
        sys.exit("Run this from the build environment: pip install -r requirements-build.txt")
    command = [sys.executable, "-m", "PyInstaller", str(ROOT / "launch.py"),
               "--name", APP_NAME, "--windowed", "--onedir", "--noconfirm", "--clean",
               "--icon", str(ROOT / "Ghostlight.ico"),
               "--distpath", str(BUILD / "dist"), "--workpath", str(BUILD / "work"),
               "--specpath", str(BUILD)]
    for name in bundled:
        command += ["--add-data", f"{ROOT / name}{';' if sys.platform == 'win32' else ':'}."]
    subprocess.run(command, check=True)
    return BUILD / "dist" / APP_NAME


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--version", help="added to the ZIP name, e.g. 1.2.0")
    parser.add_argument("--out", type=Path, help="output path (overrides --version)")
    args = parser.parse_args()

    files = release_files(ROOT / "README.md")
    listed = files["bundled"] + files["archive root"]
    bad = [f for f in listed if "/" in f or "\\" in f or not (ROOT / f).is_file()]
    if bad:
        print("Missing or invalid release files:", file=sys.stderr)
        for f in bad:
            print(f"  {f}", file=sys.stderr)
        return 1

    app = build_app(files["bundled"])
    notices = BUILD / NOTICES
    write_notices(notices)

    name = f"{APP_NAME}-{args.version}.zip" if args.version else f"{APP_NAME}.zip"
    out = (args.out or ROOT / "dist" / name).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    count = 0
    with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in sorted(app.rglob("*")):
            if path.is_file():
                zf.write(path, arcname=path.relative_to(app).as_posix())
                count += 1
        for f in files["archive root"]:
            zf.write(ROOT / f, arcname=f)
        zf.write(notices, arcname=NOTICES)
    tmp.replace(out)
    count += len(files["archive root"]) + 1

    print(f"Wrote {out} ({out.stat().st_size / 1024 / 1024:.1f} MB, {count} files).")
    print(f"Unpacked app for testing: {app / (APP_NAME + '.exe')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
