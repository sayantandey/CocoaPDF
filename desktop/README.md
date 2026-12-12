# CocoaPDF Desktop

Open a text-layer PDF and compare its source pages with CocoaPDF's output. The
outline, structure tree, and page overlays link back to source evidence. Use
the review panel to inspect confidence, warnings, and source references.

Convert multiple files from the Batch view. The Export dialog saves Markdown,
HTML, semantic JSON, or a diagnostic report. When an export includes several
files or referenced images, CocoaPDF saves a ZIP with relative asset paths.

Conversion and page rendering run locally. The installer includes the Python
engine, PDF.js, and all assets needed for offline use. The library holds open
documents for the session. Theme and conversion preferences are saved on the
device. Desktop opens PDFs up to 64 MiB and saves exports up to 192 MiB.

## Develop and test

From a source checkout with Python 3.9+ and Node.js 22.12+:

```bash
cd desktop
npm ci
npm run start
npm test
npm run smoke
```

Development uses the repository's `.venv` if present and otherwise uses
`python3` on macOS or Linux and `python` on Windows. Set
`COCOAPDF_DESKTOP_PYTHON` to choose another interpreter. The smoke test opens
the app, converts a bundled PDF, and checks the source raster, overlays, review
tabs, and export controls.

## Build an installer

Use the host OS and CPU architecture for the intended package. Install
CPython 3.13.14, Node.js 24.22.3, and the platform build prerequisites for
[electron-builder](https://www.electron.build/multi-platform-build.html).
From the repository root:

```bash
python -m pip install -e '.[build]'
cd desktop
npm ci
npm run package -- --publish never
```

Set `COCOAPDF_BUILD_PYTHON` if the build interpreter has a different executable
name. The build freezes the conversion engine for the host and bundles it
under the app's resources. The output is in `desktop/dist/`.

| Platform | Installer |
| --- | --- |
| Windows x64 | NSIS executable |
| macOS x64 and Apple Silicon | Separate DMGs |
| Linux x64 | AppImage |

The desktop CI workflow builds and smoke-tests these targets and uploads
installers as Actions artifacts. These development installers use ad-hoc
signing on macOS. Public distribution requires Windows signing and macOS
Developer ID signing and notarization.

The CLI and Python package continue to install and run without the desktop
toolchain. See [CocoaPDF](../README.md) for their usage and release packages.
