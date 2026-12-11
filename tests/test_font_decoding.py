from __future__ import annotations

import unittest

from cocoapdf import convert
from cocoapdf.core import Font
from cocoapdf.fonts.decoding import CMapMapping, parse_tounicode
from cocoapdf.synthetic import hex_text_op, make_pdf


class ToUnicodeRangeParsingTests(unittest.TestCase):
	def test_pdf_whitespace_inside_hex_strings_in_all_mapping_forms(self) -> None:
		mapping = parse_tounicode(
			b"1 begincodespacerange\n<8 100> <81 FF>\nendcodespacerange\n"
			b"1 beginbfchar\n<81\t41> % Unicode uppercase A\n<00\n41>\n"
			b"% <81 F0> <00 40>\nendbfchar\n"
			b"2 beginbfrange\n<81 42> <81 43> <00\f42>\n"
			b"<81 44> <81 45> [<00\r44> <00\x0045>]\nendbfrange"
		)

		self.assertEqual(mapping.code_space_ranges, [(b"\x81\x00", b"\x81\xff")])
		self.assertEqual(mapping, {b"\x81" + bytes([value]): chr(value) for value in range(65, 70)})

	def test_conversion_preserves_mappings_with_formatted_hex(self) -> None:
		cmap = (
			b"/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n"
			b"1 begincodespacerange\n<00> <FF>\nendcodespacerange\n"
			b"1 beginbfchar\n<58> <00 43 00 61 00 66 00 E9>\nendbfchar\n"
			b"endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend"
		)
		cmap_stream = b"<< /Length %d >>\nstream\n" % len(cmap) + cmap + b"\nendstream"
		font = (
			b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica "
			b"/Encoding /WinAnsiEncoding /ToUnicode TOUNICODE 0 R >>"
		)

		pdf = make_pdf(
			[hex_text_op(72, 720, b"X", "F5")], extra_fonts={"F5": (font, cmap_stream)}
		)
		result = convert(pdf)

		self.assertEqual(result.markdown, "Café\n")
		self.assertIn("Café", result.html)

	def test_array_destinations_are_not_reinterpreted_as_scalar_range(self) -> None:
		cmap = b"""
		1 begincodespacerange
		<0000> <FFFF>
		endcodespacerange
		2 beginbfchar
		<002C> <0048>
		<002F> <0049>
		endbfchar
		1 beginbfrange
		<0355> <0358> [<002C> <003B> <003A> <002E>]
		endbfrange
		"""
		mapping = parse_tounicode(cmap)

		self.assertEqual(mapping[b"\x00,"], "H")
		self.assertEqual(mapping[b"\x00/"], "I")
		self.assertNotIn(b"\x00-", mapping)
		self.assertEqual(
			[mapping[code.to_bytes(2, "big")] for code in range(0x0355, 0x0359)],
			[",", ";", ":", "."],
		)

	def test_scalar_and_array_forms_coexist_in_one_range_block(self) -> None:
		cmap = b"""
		2 beginbfrange
		<01> <03> <0041>
		<10> <12> [<0061> <0062> <0063>]
		endbfrange
		"""
		mapping = parse_tounicode(cmap)

		self.assertEqual([mapping[bytes([code])] for code in range(1, 4)], ["A", "B", "C"])
		self.assertEqual([mapping[bytes([code])] for code in range(0x10, 0x13)], ["a", "b", "c"])

	def test_short_array_does_not_fabricate_unlisted_destinations(self) -> None:
		mapping = parse_tounicode(
			b"1 beginbfrange\n<10> <13> [<0041> <0042>]\nendbfrange"
		)

		self.assertEqual(mapping[b"\x10"], "A")
		self.assertEqual(mapping[b"\x11"], "B")
		self.assertNotIn(b"\x12", mapping)
		self.assertNotIn(b"\x13", mapping)

	def test_array_preserves_multicodepoint_and_surrogate_destinations(self) -> None:
		mapping = parse_tounicode(
			b"1 beginbfrange\n<20> <21> [<00660069> <D83DDE00>]\nendbfrange"
		)

		self.assertEqual(mapping[b"\x20"], "fi")
		self.assertEqual(mapping[b"\x21"], "\U0001f600")

	def test_unterminated_array_cannot_restart_as_a_scalar_range(self) -> None:
		mapping = parse_tounicode(
			b"1 beginbfchar\n<2C> <0048>\nendbfchar\n"
			b"1 beginbfrange\n<10> <13> [<2C> <3B> <3A>\nendbfrange"
		)

		self.assertEqual(mapping[b","], "H")
		for code in range(0x10, 0x14):
			self.assertNotIn(bytes([code]), mapping)
		self.assertNotIn(b"-", mapping)

	def test_mismatched_width_and_descending_source_ranges_are_ignored(self) -> None:
		mapping = parse_tounicode(
			b"2 beginbfrange\n"
			b"<01> <0003> <0041>\n"
			b"<10> <0F> [<0061> <0062>]\n"
			b"endbfrange"
		)

		self.assertEqual(mapping, {})

	def test_range_expansion_is_bounded(self) -> None:
		mapping = parse_tounicode(
			b"1 beginbfrange\n<00000000> <00010000> <0041>\nendbfrange"
		)

		self.assertEqual(mapping, {})


class CompositeFontDecodingTests(unittest.TestCase):
	def test_codespace_takes_priority_and_mapping_fallback_prefers_longest_code(self) -> None:
		mapping = CMapMapping()
		mapping.add_codespace(b"\x00", b"\x7f")
		mapping.update({b"A": "A", b"A\x81": "B", b"\x81": "C", b"\x81@": "D"})
		font = Font("F5", composite=True, encoding="Identity-H", to_unicode=mapping)

		self.assertEqual(
			font.decode(b"A\x81@\xff\xff\x81@"),
			[
				(b"A", "A", 1000.0),
				(b"\x81@", "D", 1000.0),
				(b"\xff\xff", "", 1000.0),
				(b"\x81@", "D", 1000.0),
			],
		)


if __name__ == "__main__":
	unittest.main()
