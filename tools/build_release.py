"""Build the Windows release ZIP from the file list in README.md.

Usage (from anywhere, Python 3.8+):
    python tools/build_release.py                 # writes dist/Ghostlight.zip
    python tools/build_release.py --version 1.2.0 # writes dist/Ghostlight-1.2.0.zip

The files to package are read from the table under "## Windows release
archive" in README.md, so the README stays the single source of truth.
"""
import argparse
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SECTION = "## Windows release archive"


def release_files(readme: Path) -> list:
    text = readme.read_text(encoding="utf-8")
    start = text.find(SECTION)
    if start < 0:
        sys.exit(f"README.md has no '{SECTION}' section.")
    section = text[start + len(SECTION):]
    end = section.find("\n## ")
    if end >= 0:
        section = section[:end]

    files = []
    for line in section.splitlines():
        line = line.strip()
        if not line.startswith("|") or set(line) <= set("|-: "):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if len(cells) < 2:
            continue
        for name in re.findall(r"`([^`]+)`", cells[1]):
            if name not in files:
                files.append(name)
    if not files:
        sys.exit(f"No files found in the '{SECTION}' table of README.md.")
    return files


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--version", help="added to the ZIP name, e.g. 1.2.0")
    parser.add_argument("--out", type=Path, help="output path (overrides --version)")
    args = parser.parse_args()

    files = release_files(ROOT / "README.md")
    bad = [f for f in files if "/" in f or "\\" in f or not (ROOT / f).is_file()]
    if bad:
        print("Missing or invalid release files:", file=sys.stderr)
        for f in bad:
            print(f"  {f}", file=sys.stderr)
        if "Ghostlight.exe" in bad:
            print("Build Ghostlight.exe first (see 'Build the Windows launcher' in README.md).",
                  file=sys.stderr)
        return 1

    name = f"Ghostlight-{args.version}.zip" if args.version else "Ghostlight.zip"
    out = (args.out or ROOT / "dist" / name).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)

    tmp = out.with_name(out.name + ".tmp")
    with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for f in files:
            zf.write(ROOT / f, arcname=f)
    tmp.replace(out)

    print(f"Wrote {out} ({out.stat().st_size / 1024:.0f} KB, {len(files)} files):")
    for f in files:
        print(f"  {f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
