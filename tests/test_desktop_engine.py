from __future__ import annotations

import base64
import json
import os
import platform
import subprocess
import sys
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from cocoapdf import __version__, convert
from cocoapdf import desktop_engine
from cocoapdf.html.css import DEFAULT_CSS
from cocoapdf.synthetic import image_xobject_rgb, make_pdf, text_op


ROOT = Path(__file__).resolve().parents[1]


class DesktopEngineTests(unittest.TestCase):
	def run_module(self, module, *, args=(), data=b"", cwd=ROOT):
		environment = os.environ.copy()
		if (ROOT / "src").is_dir():
			source_paths = [str(ROOT / "src"), environment.get("PYTHONPATH", "")]
			environment["PYTHONPATH"] = os.pathsep.join(filter(None, source_paths))
		return subprocess.run(
			[sys.executable, "-B", "-m", module, *args],
			input=data,
			cwd=cwd,
			env=environment,
			capture_output=True,
			timeout=30,
			check=False,
		)

	def run_desktop(self, *, args=(), data=b"", cwd=ROOT, returncode=0):
		run = self.run_module("cocoapdf.desktop_engine", args=args, data=data, cwd=cwd)
		self.assertEqual(run.returncode, returncode, (run.stdout[:1000], run.stderr))
		self.assertEqual(run.stderr, b"")
		self.assertTrue(run.stdout.endswith(b"\n"))
		return [json.loads(line) for line in run.stdout.splitlines()]

	def test_probe_sends_one_ready_message(self):
		self.assertEqual(
			self.run_desktop(args=("--probe",)),
			[{"type": "ready", "py": platform.python_version(), "ver": __version__}],
		)

	def test_selected_pdf_conversion_matches_cli_and_writes_no_files(self):
		pdf = make_pdf(
			[
				text_op(72, 720, "Omitted first page"),
				text_op(72, 720, "Café on the selected page")
				+ b"\nq 120 0 0 60 246 500 cm /Im1 Do Q",
				text_op(72, 720, "Third page"),
			],
			xobjects={"Im1": image_xobject_rgb(1, 1, b"\xff\x00\x00")},
		)
		options = {
			"pages": "2-3", "image_mode": "embed", "image_markup": "auto",
			"heading_levels": "flat", "html_underline": False, "page_breaks": True,
		}
		with tempfile.TemporaryDirectory() as name:
			root = Path(name)
			messages = self.run_desktop(
				data=json.dumps(options).encode("utf-8") + b"\n" + pdf, cwd=root
			)
			self.assertEqual(list(root.iterdir()), [])
			pdf_path = root / "selected.pdf"
			pdf_path.write_bytes(pdf)
			cli = self.run_module(
				"cocoapdf",
				args=(
					str(pdf_path), "--format", "json", "--pages", "2-3", "--image-mode", "embed",
					"--image-markup", "auto", "--heading-levels", "flat", "--no-html-underline", "--page-breaks",
				),
				cwd=root,
			)
			self.assertEqual(cli.returncode, 0, cli.stderr)
			self.assertEqual(list(root.iterdir()), [pdf_path])

		progress = messages[:-1]
		self.assertTrue(all(entry["type"] == "progress" for entry in progress))
		self.assertEqual(progress[0]["stage"], "parse")
		self.assertEqual(progress[-1]["stage"], "done")
		self.assertEqual([entry["t"] for entry in progress], sorted(entry["t"] for entry in progress))
		self.assertEqual(
			[(entry["page"], entry["pages"]) for entry in progress if entry["stage"] == "interpret"],
			[(1, 2), (2, 2)],
		)
		self.assertEqual(messages[-1]["type"], "result")
		payload = messages[-1]["payload"]
		cli_output = json.loads(cli.stdout)
		self.assertEqual(payload["markdown"], cli_output["markdown"])
		self.assertEqual(payload["html"], cli_output["html"])
		self.assertEqual(payload["previewCSS"], DEFAULT_CSS)
		self.assertEqual(json.loads(payload["semanticJSON"]), cli_output["semantic_document"])
		self.assertEqual(json.loads(payload["reportJSON"]), cli_output["report"])
		self.assertEqual([page["n"] for page in payload["pages"]], [2, 3])
		self.assertEqual(payload["report"]["processed_pages"], [2, 3])
		self.assertEqual(payload["lines"][0][0], 2)
		self.assertIn("Café", payload["lines"][0][-1])
		self.assertIn("data:image/png;base64,", payload["html"])
		self.assertGreaterEqual(payload["total"], 0)
		self.assertIn("interpret", payload["timings"])

	def test_reference_assets_match_the_public_conversion_api(self):
		pdf = make_pdf(
			[b"q 120 0 0 60 246 500 cm /Im1 Do Q"],
			xobjects={"Im1": image_xobject_rgb(1, 1, b"\xff\x00\x00")},
		)
		messages = self.run_desktop(data=b'{"image_mode":"reference"}\n' + pdf)
		payload = messages[-1]["payload"]
		expected = convert(pdf)
		self.assertEqual(payload["markdown"], expected.markdown)
		self.assertEqual(payload["html"], expected.html)
		self.assertTrue(payload["assets"])
		self.assertEqual({name: base64.b64decode(data) for name, data in payload["assets"].items()}, expected.assets)
		self.assertTrue(any(node["p"] == 1 and len(node["b"]) == 4 for node in payload["nodes"]))

	def test_encrypted_pdf_keeps_core_refusal_report(self):
		pdf = make_pdf([text_op(72, 720, "Encrypted page")]).replace(b" /Root ", b" /Encrypt 1 0 R /Root ", 1)
		messages = self.run_desktop(data=b"{}\n" + pdf)
		payload = messages[-1]["payload"]
		self.assertEqual(payload["markdown"], "")
		self.assertEqual(payload["pages"], [])
		self.assertTrue(payload["report"]["encrypted"])
		self.assertEqual(json.loads(payload["reportJSON"]), convert(pdf).report)

	def test_invalid_input_produces_one_structured_error(self):
		cases = {
			b"": "JSON options line",
			b"\xff\n": "invalid JSON",
			b"[]\n": "JSON object",
			b'{"html_underline":"false"}\n': "true or false",
			b'{"image_mode":"unexpected"}\n': "image_mode",
			b'{"pages":"two"}\n': "page range",
			b'{"report_path":"report.json"}\n': "Unrecognized conversion option",
			b"{}\nnot a PDF": "PDF header",
		}
		for data, message in cases.items():
			with self.subTest(data=data):
				events = self.run_desktop(data=data, returncode=1)
				self.assertEqual(len(events), 1)
				self.assertEqual(events[0]["type"], "error")
				self.assertIn(message, events[0]["message"])

	def test_request_sizes_are_checked_before_conversion(self):
		with self.assertRaisesRegex(ValueError, "16 KiB"):
			desktop_engine._read_request(BytesIO(b" " * desktop_engine.MAX_OPTIONS_BYTES + b"\n"))
		pdf = make_pdf([b""])
		with patch.object(desktop_engine, "MAX_PDF_BYTES", len(pdf)):
			self.assertEqual(desktop_engine._read_request(BytesIO(b"{}\n" + pdf))[1], pdf)
			with self.assertRaisesRegex(ValueError, "64 MiB"):
				desktop_engine._read_request(BytesIO(b"{}\n" + pdf + b" "))

	def test_large_page_ranges_are_bounded_without_changing_selection(self):
		pdf = make_pdf([text_op(72, 720, "First page"), text_op(72, 720, "Last page")])
		messages = self.run_desktop(data=b'{"pages":"9999999999999999999999-2"}\n' + pdf)
		self.assertEqual(messages[-1]["payload"]["report"]["processed_pages"], [2])


if __name__ == "__main__":
	unittest.main()
