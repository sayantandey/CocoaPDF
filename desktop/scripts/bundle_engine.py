from __future__ import annotations

import argparse
import json
import os
import platform
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
BUILD = ROOT / "desktop" / ".engine-build"
ENGINE_NAME = "cocoapdf-engine"
BINARY_ARCHITECTURES = {"x64": "x86_64", "arm64": "arm64"}
BINARY_FORMATS = {"win32": "PE", "linux": "ELF", "darwin": "Mach-O"}


def bundle(target_arch: str) -> Path:
    sys.path.insert(0, str(ROOT))
    from scripts.build_onefile import PINNED_LICENSES, build_third_party_license_bundle, inspect_binary

    pinned_python = PINNED_LICENSES["cpython"][0].stem.removeprefix("CPython-")
    if platform.python_implementation() != "CPython" or platform.python_version() != pinned_python:
        raise SystemExit(f"The Desktop engine build requires CPython {pinned_python}.")
    licenses = build_third_party_license_bundle(ROOT)
    spec_directory = BUILD / "spec"
    spec_directory.mkdir(parents=True, exist_ok=True)
    command = [
        sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir",
        "--name", ENGINE_NAME,
        "--paths", str(ROOT / "src"),
        "--collect-submodules", "cocoapdf",
        "--distpath", str(BUILD / "dist"),
        "--workpath", str(BUILD / "work"),
        "--specpath", str(spec_directory),
    ]
    if sys.platform == "darwin":
        command.extend(("--target-arch", BINARY_ARCHITECTURES[target_arch]))
    env = os.environ.copy()
    env.setdefault("PYINSTALLER_CONFIG_DIR", str(BUILD / "cache"))
    command.append(str(Path(__file__).with_name("engine_entry.py")))
    subprocess.run(command, cwd=ROOT, env=env, check=True)

    engine_dir = BUILD / "dist" / ENGINE_NAME
    suffix = ".exe" if sys.platform == "win32" else ""
    executable = engine_dir / (ENGINE_NAME + suffix)
    actual = inspect_binary(executable)
    expected = (BINARY_FORMATS[sys.platform], BINARY_ARCHITECTURES[target_arch], 64)
    if actual != expected:
        raise SystemExit(f"Expected {expected} engine, got {actual}.")
    probe = subprocess.run(
        [str(executable), "--probe"],
        cwd=engine_dir, capture_output=True, text=True, check=True, timeout=30,
    )
    status = json.loads(probe.stdout)
    if status.get("type") != "ready" or status.get("py") != pinned_python or not status.get("ver"):
        raise SystemExit("The packaged CocoaPDF engine failed its startup probe.")
    (engine_dir / "THIRD_PARTY_LICENSES.txt").write_bytes(licenses)
    print(f"Verified {actual[0]} {actual[1]} engine, CocoaPDF {status['ver']} on Python {status['py']}.")
    return executable


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Bundle the native CocoaPDF Desktop engine")
    parser.add_argument("target_arch", choices=BINARY_ARCHITECTURES)
    bundle(parser.parse_args().target_arch)
