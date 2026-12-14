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

Each open PDF has a document tab. Switch tabs to return to a document's review
position, or close a tab to release its preview. Completed documents can be
reopened from the session library. **Page layout** shows the source appearance
alongside the semantic review. The semantic HTML and Markdown exports reflow
the recovered content.

## Edit PDF (experimental)

| Tool | What you can edit |
| --- | --- |
| Text | Click a text run and edit its contents. Under **Text format and position**, select original characters and choose **Use selection**. Change font, size, color, spacing, width, angle or position. Select **Drag on page** or enter offsets in points. |
| Add text | Place a multiline text box, then select it to update its coordinates, alignment, color or line spacing. |
| Draw | Drag to highlight, draw a line, arrow, rectangle, ellipse or freehand stroke, or insert a PNG or JPEG. Select an added object to update or remove it. |
| Images | Move, scale, replace or remove one occurrence of a supported image. Replacement uses its existing frame. |
| Forms | Fill supported single-line text fields and checkboxes. The editor does not run form scripts. |
| Pages | Rotate or reorder pages, or remove a page when its references allow it. |

**Automatic** uses the PDF font first. If a glyph is missing, CocoaPDF checks
available fonts for coverage, family, style and compatible metrics. You can
also pick a face and choose **Change to the chosen font**. Bundled Liberation
and Noto fonts are licensed under SIL OFL 1.1 for commercial embedding. System
fonts must permit editable embedding and their individual licenses still apply.

Longer text shrinks to fit when possible. Review the scale and preview before
saving. A single-line replacement can contain up to 1,024 characters. Simple
text runs support up to 32 separate, nonoverlapping edited ranges. Some complex
scripts require a whole word. Scans, outlined letters, vertical writing, complex
clipping, XFA and ambiguous font mappings can prevent edits. Signed and
encrypted PDFs are blocked.

**Save edited PDF** suggests a copy. Reopen it to convert the revised text.
The editor checks page references, boxes, annotations and catalog entries
after writing. Earlier text, images and pages can remain recoverable in the
incremental PDF. **Do not use these tools for redaction.**

## Download installers

Sign in to GitHub and open the newest successful Desktop branch run. Its
summary lists the four smoke-tested installers and their archive checksums.
Download the artifact for your system and unzip it. Artifacts expire after 14
days.
[Desktop branch builds](https://github.com/sayantandey/CocoaPDF/actions/workflows/desktop-ci.yml?query=branch%3Afeat%2Fcocoapdf-desktop)

| Platform | Artifact | Installer inside |
| --- | --- | --- |
| Windows x64 | `cocoapdf-desktop-windows-x64` | `.exe` |
| macOS Apple Silicon | `cocoapdf-desktop-macos-arm64` | `.dmg` |
| macOS Intel | `cocoapdf-desktop-macos-x64` | `.dmg` |
| Linux x64 | `cocoapdf-desktop-linux-x64` | `.AppImage` |

The Windows preview installers are unsigned and the macOS previews are
ad-hoc signed. On Linux, make the extracted AppImage executable before
running it.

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
tabs, zoom, page layout, export controls, PDF editing, drawing, undo and redo. The editor tests also
reopen edited PDFs to compare extracted text and the pixels around the edit.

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

The CLI and Python package continue to install and run without the desktop
toolchain. See [CocoaPDF](../README.md) for their usage and release packages.
