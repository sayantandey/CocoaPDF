<div align="center">
<img src="docs/assets/brand/logo/cocoapdf-mark.svg" alt="CocoaPDF document-and-cocoa-bean mark" width="132">
<h1>CocoaPDF</h1>

Convert structured PDFs with selectable text to editable **Markdown**, **HTML**, and **JSON**. CocoaPDF uses PDF-native evidence and runs locally with no OCR or AI.

[![Windows CLI download](https://img.shields.io/badge/Windows-CLI-8A4F32?style=for-the-badge\&logo=windows\&logoColor=white\&labelColor=0078D4)][download-windows]
[![Linux CLI download](https://img.shields.io/badge/Linux-CLI-8A4F32?style=for-the-badge\&logo=linux\&logoColor=000000\&labelColor=EFDECF)][download-linux]
[![macOS CLI download](https://img.shields.io/badge/macOS-CLI-8A4F32?style=for-the-badge\&logo=apple\&logoColor=white\&labelColor=111111)][download-macos]
[![Desktop installers](https://img.shields.io/badge/Desktop-Installers-8A4F32?style=for-the-badge)](desktop/README.md#download-installers)
<br>

[![Verified OpenDataLoader score](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fsayantandey%2FCocoaPDF%2Fodl-badge%2Fbadges%2Fopendataloader.json&style=for-the-badge)](https://raw.githubusercontent.com/sayantandey/CocoaPDF/odl-badge/badges/opendataloader.provenance.json)
[![Verified OpenDataLoader conversion time](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fsayantandey%2FCocoaPDF%2Fodl-badge%2Fbadges%2Fopendataloader-speed.json&style=for-the-badge)](https://raw.githubusercontent.com/sayantandey/CocoaPDF/odl-badge/badges/opendataloader.provenance.json)
[![ODL verification workflow](https://img.shields.io/github/actions/workflow/status/sayantandey/CocoaPDF/opendataloader-report.yml?branch=main&event=workflow_run&style=for-the-badge&label=ODL%20verification)](https://github.com/sayantandey/CocoaPDF/actions/workflows/opendataloader-report.yml)
<br>

[Install](#installation) · [Usage](#usage) · [Python API](#python-api) · [Diagnostics](#diagnostics-and-explainability) · [Examples](#capability-demo)

</div>

[download-windows]: https://github.com/sayantandey/CocoaPDF/releases/latest/download/cocoapdf-windows-x86_64.zip
[download-linux]: https://github.com/sayantandey/CocoaPDF/releases/latest/download/cocoapdf-linux-x86_64.tar.gz
[download-macos]: https://github.com/sayantandey/CocoaPDF/releases/latest/download/cocoapdf-macos.tar.gz
[download-checksums]: https://github.com/sayantandey/CocoaPDF/releases/latest/download/SHA256SUMS.txt
[download-manifest]: https://github.com/sayantandey/CocoaPDF/releases/latest/download/RELEASE.json

## Installation

### CLI and Python package

**Python 3.9 or later** · **No runtime dependencies**

```bash
python -m pip install cocoapdf
cocoapdf input.pdf
```

For a source checkout, use `python -m pip install .` or run
`python run_cocoapdf.py input.pdf` directly from the repository.

Standalone [Windows][download-windows], [Linux][download-linux], and
[macOS][download-macos] packages are available. The macOS archive includes
Apple Silicon and Intel executables. Verify downloads against
[SHA256SUMS.txt][download-checksums] and check the build details in
[RELEASE.json][download-manifest].

### Desktop app

CocoaPDF Desktop adds a local review workspace with PDF overlays, a structure
inspector, batch conversion, and export. Installers include the conversion
engine for Windows x64, Linux x64, and macOS Intel and Apple Silicon.
[Download CocoaPDF Desktop](desktop/README.md#download-installers)

## Usage

```bash
cocoapdf input.pdf                                        # Markdown to stdout
cocoapdf input.pdf -o document.md --assets assets         # Markdown and image files
cocoapdf input.pdf --format html -o document.html         # Semantic HTML
cocoapdf input.pdf --format json -o result.json            # Graph, report, Markdown, and HTML
cocoapdf input.pdf --format both -o output --assets assets # Markdown, HTML, JSON, and report
cocoapdf input.pdf --pages 1,3-5 --page-breaks -o excerpt.md
```

When `--format both` targets a directory, CocoaPDF writes `document.md`,
`document.html`, `document.json`, and `report.json`. Use `--assets` to choose
where referenced files are extracted, or `--image-mode embed` to embed image
bytes as data URIs.

Markdown uses native image syntax by default. Set `--image-markup auto` to
preserve sizing and alignment where Markdown needs generated HTML, or
`--image-markup html` to use generated HTML for all images. Run
`cocoapdf --help` for the full conversion options.

## Capabilities

- **Text and layout.** Reconstructs reading order, headings, paragraphs, lists,
  quotations, code, and inline styles, including multi-column layouts and
  supported bidirectional and vertical writing.
- **Tables.** Recovers ruled and evidence-backed borderless tables, including
  spans, notes, and guarded page continuations. Simple tables use GFM syntax.
- **Figures.** Keeps raster images and available placement, dimensions, links,
  captions, and alternative text. Supported vector figures can be approximated
  as SVG.
- **Navigation and forms.** Resolves supported footnotes, cross-references,
  bookmarks, and internal links. Reads AcroForm fields and widgets as
  documentary data, with password-value redaction.
- **Tagged PDF.** Reconciles structure trees, role maps, marked content,
  `/ActualText`, `/Alt`, and other tag evidence with page geometry. Incomplete
  tags can fall back to geometric reconstruction.

<details>
<summary>PDF and text support</summary>

| Area | Supported features |
| --- | --- |
| Objects | Classic and stream xrefs, hybrid and incremental chains, object streams, indirect lengths, inherited page resources, and stream-aware recovery |
| Filters | Flate, ASCII85, ASCIIHex, RunLength, LZW, and pass-through for supported image filters |
| Graphics | Form XObjects, transformations, paths, alpha, clipping bounds, annotations, marked content, and inline images |
| Fonts | Standard-14 metrics, PDFDocEncoding, WinAnsi and Differences, ToUnicode, CID fonts, and selected predefined Unicode CMaps |
| Writing systems | Ligatures, geometry-derived spacing, `TJ` displacements, vertical `DW2` and `W2` metrics, and Unicode bidirectional processing |

</details>

### Scope and safety policy

CocoaPDF is designed for digitally born reports, manuals, papers, office
exports, accessible PDFs, and forms. Text present only in scanned images stays
in the image. PDF JavaScript, launch actions, and form actions are never
executed. Unsupported or malformed constructs can produce warnings or
conservative fallbacks. CocoaPDF refuses encrypted content it cannot validate.
Resource limits bound PDF objects, recursion, decompression, glyphs, paths,
and images.

## How it works

CocoaPDF parses PDF objects and content operators using Python's standard
library. It extracts glyphs, geometry, graphics, tags, and annotations, then
reconciles them in a semantic document graph.

| Output | What it provides |
| --- | --- |
| Markdown | Editable prose and GFM tables, with generated HTML where semantics such as cell spans or vertical writing require it |
| HTML | A direct graph projection with native sections, tables, figures, note roles, documentary form fields, and print CSS |
| JSON and reports | Typed nodes, confidence, warnings, and available page, glyph, region, MCID, object, and bounding-box references |

## Capability demo

Browse the [committed PDF inputs and exact outputs](examples/README.md) or open
the [rendered side-by-side demo for `main`](https://raw.githack.com/sayantandey/CocoaPDF/main/examples/review.html).
The three first-party PDFs cover tagged structure, complex layout, and
forms/navigation. CI verifies the checked-in outputs. Same-repository PRs get
a commit-pinned rendered link, and forks get a review artifact.

## Benchmark results

The published benchmark evaluated [CocoaPDF `0.1.0` at `59a544a`](https://github.com/sayantandey/CocoaPDF/commit/59a544a3cfc6e94e72dce4f22f2b334819c818e8)
twice against the same 200-document DP-Bench corpus and
[OpenDataLoader-Bench evaluator revision](https://github.com/opendataloader-project/opendataloader-bench/tree/7af1d8f4d0c09f51ea1a5c6ba5f66e993286d109).

| Metric | Mean | Eligible documents |
| --- | ---: | ---: |
| Overall document-macro | 0.9020490607 | 200 |
| NID (reading order) | 0.9086028983 | 200 |
| NID-S (tables removed) | 0.8897361669 | 200 |
| TEDS (table structure) | 0.9251323351 | 42 |
| TEDS-S (structure only) | 0.9300636650 | 42 |
| MHS (heading structure) | 0.8791989022 | 107 |
| MHS-S (structure only) | 0.9415827438 | 107 |

Both runs produced byte-identical Markdown and the same scores, with no
missing or empty predictions and no conversion failures. The live speed badge
reports total timed conversion seconds divided by the verified page count.
See the [full results](validation/benchmarks/opendataloader_bench/RESULTS.md)
and [committed evaluation artifacts](examples/benchmarks/opendataloader-bench/7af1d8f4d0c09f51ea1a5c6ba5f66e993286d109)
for methodology, provenance, and limitations.

## Python API

```python
from cocoapdf import ConvertOptions, convert_file

result = convert_file(
    "input.pdf",
    ConvertOptions(assets_dir="assets", image_mode="reference"),
)
print(result.markdown)
print(result.html)
graph = result.semantic.to_dict()
report = result.report
```

The result also exposes `assets` and `warnings`.

## Diagnostics and explainability

```bash
cocoapdf input.pdf --report report.json --show-low-confidence --min-confidence 0.85
cocoapdf explain input.pdf
cocoapdf trace input.pdf --page 1
cocoapdf overlay input.pdf --page 1 -o overlay.svg
cocoapdf inspect input.pdf
```

Use `explain` to inspect evidence behind semantic decisions, `trace` and
`overlay` to investigate page layout, and `inspect` to see PDF objects,
resources, and interpreted content. The report records graph validation
errors and unresolved decisions. Additional commands include `diff`,
`score`, and `bench`.

## Development and verification

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow, fixture requirements,
and review policy. CI checks Python 3.9 and 3.13 and builds standalone binaries
for Windows, Linux, and both macOS architectures.

```bash
python -m pip install 'flit_core==4.2.0' -e .
python scripts/check_repository_invariants.py
python scripts/refresh_examples.py --check
python -m unittest discover -s tests -v
python -m compileall -q src tests tools scripts validation
```

Flit Core is the pinned build backend and is used by the packaging tests.
For Unicode bidi conformance checks, run `python tools/check_unicode_bidi.py`
with the path to `BidiCharacterTest.txt` or `BidiTest.txt`.

## Releases

Accepted updates to `main` are versioned, tested, smoke-tested, and published
automatically. Compatible fixes can use `release:patch` or a `fix:` PR title.
Other compatible changes default to a minor release. A major release requires
both a one-step `VERSION_MAJOR` increment and the `breaking` label.
See [GitHub Releases](https://github.com/sayantandey/CocoaPDF/releases) for
native packages, manifests, checksums, and release notes.

## License

CocoaPDF uses the [MIT License](LICENSE). See [NOTICE](NOTICE) and
[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) for attribution, incorporated
data, and standalone-runtime licenses.
