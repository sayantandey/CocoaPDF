"""One-request, local conversion process for CocoaPDF Desktop.

Input is a UTF-8 JSON options line followed by PDF bytes up to EOF. Output
is newline-delimited JSON with zero or more progress events and one terminal
result or error. The desktop can cancel a request by stopping its process.
"""

from __future__ import annotations

import base64
import json
import platform
import re
import sys
from itertools import chain
from math import isfinite
from time import perf_counter
from typing import Any, BinaryIO, Callable, Dict, Iterable, Iterator, List, Optional, Sequence, Tuple

from ._version import __version__
from .core import (
	ConvertOptions,
	ConvertResult,
	Converter,
	PdfObj,
	line_text_tokens,
	parse_page_selection,
	plain_text,
)
from .html.css import DEFAULT_CSS
from .ir.semantic import SemanticNode, SourceRef
from .limits import MAX_PAGES


MAX_PDF_BYTES = 64 * 1024 * 1024
MAX_OPTIONS_BYTES = 16 * 1024
_PAGE_PART = re.compile(r"([0-9]+)|([0-9]*)\s*-\s*([0-9]*)")
_PDF_HEADER = re.compile(rb"%PDF-[0-9]\.[0-9]")
_INLINE_KINDS = {
	"text", "strong", "emphasis", "code", "link", "strikethrough", "underline",
	"superscript", "subscript", "mark", "footnote_ref", "cross_reference", "anchor",
}
_NODE_ATTRIBUTES = (
	"level", "ordered", "alignment", "row_count", "column_count", "output_mode",
	"header_rows", "caption", "label", "tag_role", "anchor", "layout", "writing_mode",
	"direction", "field_type", "name", "value", "password", "value_redacted", "source",
	"marker", "row", "col", "rowspan", "colspan", "scope", "alt", "src", "kind",
	"reference_kind", "target_anchor", "lang", "panel_role", "visual_markers",
)
_REPORT_FIELDS = (
	"tool", "version", "pages", "processed_pages", "chars", "segments", "fills", "images",
	"ocr_used", "warnings", "assets", "parser_mode", "encrypted", "active_content",
	"mode_per_page", "semantic_valid", "semantic_errors", "semantic_node_count",
	"semantic_kinds", "markdown_projection", "html_projection", "images_detail",
)
_BOOLEAN_OPTIONS = ("page_breaks", "html_underline", "keep_invisible")
_CHOICE_OPTIONS = {
	"image_mode": ("reference", "embed"),
	"image_markup": ("markdown", "auto", "html"),
	"heading_levels": ("semantic", "flat"),
}
_OPTION_NAMES = {"pages", *_BOOLEAN_OPTIONS, *_CHOICE_OPTIONS}


def _page_specification(value: Any) -> Optional[str]:
	if value is None:
		return None
	if not isinstance(value, str) or len(value) > 512:
		raise ValueError("pages must be a page range such as 1,3-5")
	if not value.strip():
		return None

	def bounded(endpoint: str) -> str:
		# The parser cannot return more than MAX_PAGES. A sentinel just above
		# that limit preserves open and descending ranges without large loops.
		return str(min(int(endpoint), MAX_PAGES + 1)) if endpoint else ""

	parts = []
	for part in value.split(","):
		match = _PAGE_PART.fullmatch(part.strip())
		if match is None:
			raise ValueError("pages must be a page range such as 1,3-5")
		number, start, end = match.groups()
		parts.append(bounded(number) if number is not None else f"{bounded(start)}-{bounded(end)}")
	return ",".join(parts)


def _conversion_options(value: Any) -> ConvertOptions:
	if not isinstance(value, dict):
		raise ValueError("Options must be a JSON object")
	if value.keys() - _OPTION_NAMES:
		raise ValueError("Unrecognized conversion option")
	for name in _BOOLEAN_OPTIONS:
		if name in value and not isinstance(value[name], bool):
			raise ValueError(f"{name} must be true or false")
	for name, choices in _CHOICE_OPTIONS.items():
		if name in value and value[name] not in choices:
			raise ValueError(f"{name} must be one of {', '.join(choices)}")
	return ConvertOptions(
		asset_reference_dir="assets",
		pages=_page_specification(value.get("pages")),
		page_breaks=value.get("page_breaks", False),
		html_underline=value.get("html_underline", True),
		keep_invisible=value.get("keep_invisible", False),
		image_mode=value.get("image_mode", "reference"),
		image_markup=value.get("image_markup", "markdown"),
		heading_level_mode=value.get("heading_levels", "semantic"),
	)


def _read_request(stream: BinaryIO) -> Tuple[ConvertOptions, bytes]:
	header = stream.readline(MAX_OPTIONS_BYTES + 1)
	if len(header) > MAX_OPTIONS_BYTES:
		raise ValueError("The conversion options exceed 16 KiB")
	if not header.endswith(b"\n"):
		raise ValueError("Expected a JSON options line before the PDF bytes")
	try:
		request = json.loads(header.decode("utf-8"))
	except (ValueError, RecursionError) as exc:
		raise ValueError("The conversion options are invalid JSON") from exc
	options = _conversion_options(request)
	data = stream.read(MAX_PDF_BYTES + 1)
	if len(data) > MAX_PDF_BYTES:
		raise ValueError("The PDF exceeds the 64 MiB desktop limit")
	if _PDF_HEADER.search(data, 0, 1024) is None:
		raise ValueError("The input does not contain a PDF header")
	return options, data


class _Progress:
	def __init__(self, emit: Callable[[Dict[str, Any]], None]):
		self.emit = emit
		self.start = self.changed = perf_counter()
		self.stage: Optional[str] = None
		self.timings: Dict[str, float] = {}

	def advance(self, stage: str, **position: int) -> float:
		now = perf_counter()
		if self.stage is not None:
			self.timings[self.stage] = self.timings.get(self.stage, 0.0) + now - self.changed
		self.changed = now
		self.stage = stage
		elapsed = now - self.start
		self.emit({"type": "progress", "stage": stage, "t": round(elapsed, 3), **position})
		return elapsed


class _DesktopConverter(Converter):
	def __init__(self, data: bytes, options: ConvertOptions, progress: _Progress):
		self.progress = progress
		self.interpreted = 0
		self.selected_page_count = 0
		super().__init__(data, options)

	def _interpret_page(self, page_num: int, page: Dict[str, PdfObj]) -> None:
		if not self.interpreted:
			page_count = len(self._pages)
			selection = parse_page_selection(self.options.pages, page_count)
			self.selected_page_count = page_count if selection is None else len(selection)
		self.interpreted += 1
		self.progress.advance("interpret", page=self.interpreted, pages=self.selected_page_count)
		super()._interpret_page(page_num, page)

	def _postprocess_chars(self) -> None:
		self.progress.advance("clean")
		super()._postprocess_chars()
		self.progress.advance("layout")

	def _report(
		self, pages: List[Dict[str, PdfObj]], regions: Optional[List[Any]] = None
	) -> Dict[str, Any]:
		self.progress.advance("render")
		return super()._report(pages, regions)


def _text_fragments(node: SemanticNode) -> Iterator[str]:
	if node.text and (not node.children or node.attrs.get("actual_text")):
		yield node.text
		return
	for child in node.children:
		yield from _text_fragments(child)
		if child.kind not in _INLINE_KINDS:
			yield " "


def _node_preview(node: SemanticNode, limit: int = 600) -> str:
	fragments = []
	length = 0
	for fragment in _text_fragments(node):
		fragments.append(fragment)
		length += len(fragment)
		if length >= limit:
			break
	return " ".join("".join(fragments).split())[:limit]


def _valid_bbox(value: Any) -> bool:
	return (
		isinstance(value, (list, tuple))
		and len(value) == 4
		and all(isinstance(coordinate, (int, float)) and isfinite(coordinate) for coordinate in value)
	)


def _node_location(node: SemanticNode) -> Tuple[Optional[int], Optional[List[float]]]:
	page, bbox = node.attrs.get("page"), node.attrs.get("bbox")
	if type(page) is int and page > 0 and _valid_bbox(bbox):
		return page, [round(float(coordinate), 1) for coordinate in bbox]

	sources: Iterable[SourceRef] = node.sources
	if not node.sources:
		sources = chain.from_iterable(child.sources for child in node.walk())
	sources = list(sources)
	if type(page) is not int or page < 1:
		page = min((source.page for source in sources if source.page > 0), default=None)
	if not _valid_bbox(bbox):
		boxes = [source.bbox for source in sources if source.page == page and _valid_bbox(source.bbox)]
		if not boxes:
			return page, None
		bbox = (
			min(box[0] for box in boxes),
			min(box[1] for box in boxes),
			max(box[2] for box in boxes),
			max(box[3] for box in boxes),
		)
	return page, [round(float(coordinate), 1) for coordinate in bbox]


def _compact_attribute(value: Any) -> Any:
	if isinstance(value, str):
		return value[:600]
	if value is None or isinstance(value, (bool, int, float)):
		return value
	if isinstance(value, (list, tuple)):
		return [_compact_attribute(item) for item in value[:20]]
	return str(value)[:120]


def _compact_node(node: SemanticNode) -> Dict[str, Any]:
	page, bbox = _node_location(node)
	attrs = {
		key: _compact_attribute(node.attrs[key])
		for key in _NODE_ATTRIBUTES
		if key in node.attrs and node.attrs[key] not in (None, "", [], ())
	}
	children = [_compact_node(child) for child in node.children if child.kind not in _INLINE_KINDS]
	data = {
		"id": node.id,
		"k": node.kind,
		"c": round(node.confidence, 3),
		"p": page,
		"b": bbox,
		"t": _node_preview(node),
		"e": [[e.kind, round(e.confidence, 3), e.detail[:140]] for e in node.evidence[:8]],
		"w": node.warnings[:8],
		"g": sum(len(source.glyph_ids) for source in node.sources),
		"m": sum(len(source.mcids) for source in node.sources),
		"r": sorted({region for source in node.sources for region in source.region_ids})[:6],
		"o": len({ref for source in node.sources for ref in source.object_refs}),
		"ps": node.source_pages(),
	}
	if attrs:
		data["a"] = attrs
	if children:
		data["ch"] = children
	return data


def _compact_report(source: Dict[str, Any]) -> Dict[str, Any]:
	report = {key: source[key] for key in _REPORT_FIELDS}
	report["anchor_count"] = len(source["anchors"])
	report["regions"] = [
		{
			"id": region["id"],
			"page": region["page"],
			"kind": region["kind"],
			"bbox": region["bbox"],
			"confidence": region["confidence"],
			"evidence": [item["kind"] for item in region.get("evidence", [])],
		}
		for region in source["regions"]
	]
	return report


def _result_payload(converter: Converter, result: ConvertResult) -> Dict[str, Any]:
	semantic = result.semantic
	metadata = semantic.metadata if semantic else {}
	tagged = metadata.get("tagged_pdf", {})
	lines = []
	for page, items in sorted(converter.lines_by_page.items()):
		for line in items:
			content = plain_text(line_text_tokens(line)).strip()
			if content:
				coords = [round(value, 1) for value in (line.x0, line.y0, line.x1, line.y1, line.size)]
				lines.append([page, *coords, content[:160]])
	return {
		"engine": f"CocoaPDF {__version__}",
		"markdown": result.markdown,
		"html": result.html,
		"previewCSS": DEFAULT_CSS,
		"nodes": [_compact_node(node) for node in semantic.children] if semantic else [],
		"report": _compact_report(result.report),
		"meta": {
			"title": metadata.get("title"),
			"producer": metadata.get("producer"),
			"creator": metadata.get("creator"),
			"language": metadata.get("language"),
			"outline": bool(metadata.get("outline")),
			"tagged": bool(tagged.get("present")),
			"bindings": tagged.get("bindings", 0),
			"conflicts": len(tagged.get("conflicts", [])),
		},
		"pages": [
			{"n": page, "w": round(width, 2), "h": round(height, 2)}
			for page, (width, height) in sorted(converter.page_sizes.items())
		],
		"lines": lines,
		"assets": {
			name: base64.b64encode(data).decode("ascii") for name, data in sorted(result.assets.items())
		},
		"semanticJSON": json.dumps(semantic.to_dict() if semantic else {}, indent=2, allow_nan=False),
		"reportJSON": json.dumps(result.report, indent=2, allow_nan=False),
	}


def _emit(event: Dict[str, Any]) -> None:
	print(json.dumps(event, separators=(",", ":"), allow_nan=False), flush=True)


def main(argv: Optional[Sequence[str]] = None) -> int:
	args = list(sys.argv[1:] if argv is None else argv)
	if args == ["--probe"]:
		_emit({"type": "ready", "py": platform.python_version(), "ver": __version__})
		return 0
	try:
		if args:
			raise ValueError("Expected --probe or a conversion request on stdin")
		options, data = _read_request(sys.stdin.buffer)
		progress = _Progress(_emit)
		progress.advance("parse")
		converter = _DesktopConverter(data, options, progress)
		payload = _result_payload(converter, converter.convert())
		payload["total"] = round(progress.advance("done"), 4)
		payload["timings"] = {stage: round(duration, 4) for stage, duration in progress.timings.items()}
		_emit({"type": "result", "payload": payload})
	except BrokenPipeError:
		return 1
	except Exception as exc:
		_emit({"type": "error", "message": str(exc)[:600] or "CocoaPDF could not convert this input"})
		return 1
	return 0


if __name__ == "__main__":
	raise SystemExit(main())
