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

**Edit PDF (experimental)** lets you select text on the page and replace a
character, a word, or a run of up to 1,024 characters on one line. The editor
reuses available glyphs in the original font. For missing characters, choose
an embeddable system font or a bundled fallback. For joined letters and marks,
choose a font that covers the whole word. Noto Sans Arabic and Noto Sans
Devanagari work offline.

Longer replacements can shrink to fit the selected area. Check the reported
scale and preview before saving. If the text would be too compressed, shorten
it or try another font. Scans, vertical text, ambiguous reading order, and
some mixed-script layouts are unsupported. Signed or encrypted PDFs cannot
be edited.

You can still reorder, rotate, or remove pages and add separate text labels.
**Save edited PDF** suggests a copy. Reopen the saved file to convert its edited
text. Incremental saves keep earlier revisions recoverable, including replaced
text and removed pages. PDF actions remain inert inside the editor.

Liberation and Noto fonts use the SIL Open Font License 1.1, which permits
embedding in commercial documents. For system fonts, CocoaPDF checks the
font's embedding flags. The installed font's license also applies.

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
tabs, zoom, page layout, export controls, and PDF editing. The editor tests also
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
