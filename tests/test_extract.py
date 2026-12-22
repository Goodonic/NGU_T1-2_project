import io
import shutil
import sys
import unittest
from importlib.util import find_spec
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from zipfile import ZipFile

HAS_NATASHA = find_spec("natasha") is not None
EXAMPLES = Path(__file__).resolve().parents[1] / "examples"

# При отсутствии библиотеки доступны проверки форматирования и правил поиска.
if HAS_NATASHA:
    import extract
else:
    with patch.dict(sys.modules, {"natasha": Mock(ORG="ORG", PER="PER")}):
        import extract


class FieldTests(unittest.TestCase):
    def test_number_with_label_or_line_break(self):
        for text in ("Номер договора: А-17/26", "Договор аренды\n№ А-17/26"):
            with self.subTest(text=text):
                number, [(start, end)] = extract.find_number(text)
                self.assertEqual(number, "А-17/26")
                self.assertEqual(text[start:end], number)

    def test_missing_fields(self):
        text = "Текст без реквизитов"
        self.assertIsNone(extract.find_number(text))
        self.assertIsNone(extract.find_amount(text))

    def test_total_has_priority_over_service_cost(self):
        text = "Стоимость услуг: 500 руб.\nОбщая стоимость договора составляет 15 000 рублей 05 копеек."
        value, [(start, end)] = extract.find_amount(text)
        self.assertEqual(value, "15 000,05 ₽")
        self.assertTrue(text[start:end].startswith("15 000"))

    def test_percentage_is_not_amount(self):
        self.assertIsNone(extract.find_amount("Сумма договора составляет 15%"))

    def test_parties_exclude_details_and_duplicates(self):
        text = 'Заказчик: ООО «Север», ИНН 123\nИсполнитель: ИП Иванов И.И.\nЗаказчик: ООО «Север»'
        names, spans = extract.find_parties(text)
        self.assertEqual(names, "ООО «Север» / ИП Иванов И.И.")
        self.assertEqual([text[start:end] for start, end in spans], names.split(" / "))

    @patch.object(extract, "MorphVocab")
    @patch.object(extract, "DatesExtractor")
    def test_date_selection_skips_invalid_date(self, dates, vocab):
        text = "31.02.2026\n04.03.2026"
        dates.return_value.return_value = [
            SimpleNamespace(start=0, stop=10, fact=SimpleNamespace(year=2026, month=2, day=31)),
            SimpleNamespace(start=11, stop=21, fact=SimpleNamespace(year=2026, month=3, day=4)),
        ]
        self.assertEqual(extract.find_date(text), ("2026-03-04", [(11, 21)]))
        dates.assert_called_once_with(vocab.return_value)

    @unittest.skipUnless(HAS_NATASHA, "Требуется установленная Natasha")
    def test_natasha_russian_date(self):
        self.assertEqual(extract.find_date("г. Омск, «6» декабря 2026 года")[0], "2026-12-06")


class DocumentTests(unittest.TestCase):
    def test_empty_text_layer(self):
        with self.assertRaisesRegex(extract.DocumentError, "текстовый слой"):
            extract.extract([{"text": " \n"}], [])

    def test_invalid_pdf(self):
        with self.assertRaisesRegex(extract.DocumentError, "PDF"):
            extract.read_pdf(b"invalid")

    def test_docx_tab_and_page_break(self):
        buffer = io.BytesIO()
        xml = f"""<w:document xmlns:w="{extract.WORD[1:-1]}">
            <w:p><w:r><w:t>Договор</w:t><w:tab/><w:t>№1</w:t>
            <w:br w:type="page"/><w:t>Сумма</w:t></w:r></w:p>
        </w:document>"""
        with ZipFile(buffer, "w") as archive:
            archive.writestr("word/document.xml", xml)
        pages, words = extract.read_docx(buffer.getvalue())
        self.assertEqual(pages, [{"text": "Договор №1"}, {"text": "Сумма"}])
        self.assertEqual(words, [])

    def test_cross_page_highlight(self):
        pages = [{"text": "ABC"}, {"text": "DEF"}]
        self.assertEqual(extract.make_anchors([(1, 6)], pages, []), [
            {"page": 1, "start": 1, "end": 3},
            {"page": 2, "start": 0, "end": 2},
        ])

    def test_pdf_highlight_only_intersecting_words(self):
        words = [[(0, 3, [0, 0, 0.1, 0.1]), (4, 7, [0.2, 0, 0.1, 0.1])]]
        marks = extract.make_anchors([(4, 7)], [{"text": "ABC DEF"}], words)
        self.assertEqual(marks[0]["boxes"], [[0.2, 0, 0.1, 0.1]])

    def test_service_docx_example(self):
        pages, words = extract.read_docx((EXAMPLES / "dogovor-uslug.docx").read_bytes())
        text = "\n".join(page["text"] for page in pages)
        self.assertEqual(extract.find_number(text)[0], "УС-072/26")
        amount, spans = extract.find_amount(text)
        self.assertEqual(amount, "72 800,00 ₽")
        self.assertEqual(extract.make_anchors(spans, pages, words)[0]["page"], 2)

    @unittest.skipUnless(shutil.which("pdftotext"), "Требуется pdftotext")
    def test_supply_pdf_example(self):
        pages, words = extract.read_pdf((EXAMPLES / "dogovor-postavki.pdf").read_bytes())
        text = "\n".join(page["text"] for page in pages)
        self.assertEqual(extract.find_number(text)[0], "П-041/26")
        amount, spans = extract.find_amount(text)
        self.assertEqual(amount, "186 450,50 ₽")
        mark = extract.make_anchors(spans, pages, words)[0]
        self.assertEqual(mark["page"], 2)
        self.assertTrue(mark["boxes"])


class ContractVariantsTests(unittest.TestCase):
    def test_spaced_number_preserves_highlight(self):
        text = "Государственный контракт No. А - 15 / 26 от 05.05.26"
        number, [(start, end)] = extract.find_number(text)
        self.assertEqual(number, "А-15/26")
        self.assertEqual(text[start:end], "А - 15 / 26")

    def test_roles_from_preamble_and_labels(self):
        text = ('ООО«Вектор», именуемое далее «Перевозчик», и АО “Склад”, '
                'именуемое в дальнейшем «Грузоотправитель»')
        names, spans = extract.find_parties(text)
        self.assertEqual(names, 'ООО«Вектор» / АО “Склад”')
        self.assertEqual(extract.party_roles(text, spans), ["Перевозчик", "Грузоотправитель"])
        text = 'Заказчик — ООО «Север» ИНН 123\nПодрядчик: ИП Иванов И.И.'
        _, spans = extract.find_parties(text)
        self.assertEqual(extract.party_roles(text, spans), ["Заказчик", "Подрядчик"])

    def test_vega_currency_and_grouping(self):
        import solve_vega
        for raw, value, code in [
            ("3.000,25 USD", 3000.25, "USD"), ("1 250,00 €", 1250, "EUR"),
            ("50 тенге", 50, "KZT"), ("75 юаней", 75, "CNY"), ("100", 100, None),
        ]:
            with self.subTest(raw=raw):
                self.assertEqual(solve_vega.parse_amount(raw), {"value": value, "currency": code})

    @unittest.skipUnless(HAS_NATASHA, "Требуется установленная Natasha")
    def test_multipliers(self):
        text = "Цена контракта с учетом НДС составляет 1,5 млн рублей"
        value, [(start, end)] = extract.find_amount(text)
        self.assertEqual(value, "1500000 ₽")
        self.assertEqual(text[start:end], "1,5 млн рублей")
        self.assertEqual(extract.find_amount("Цена соглашения: 12 тыс. руб.")[0], "12000 ₽")

    @unittest.skipUnless(HAS_NATASHA, "Требуется установленная Natasha")
    def test_date_separate_from_number(self):
        text = "Договор № 12/03/2024\nг. Москва 10.11.2025"
        self.assertEqual(extract.find_date(text)[0], "2025-11-10")
        self.assertEqual(extract.find_date("Контракт № Б-12 от 01.02.24")[0], "2024-02-01")

    @unittest.skipUnless(HAS_NATASHA, "Требуется установленная Natasha")
    def test_vega_docx(self):
        import solve_vega
        result = solve_vega.extract_for_file(EXAMPLES / "dogovor-uslug.docx")
        self.assertEqual(result["parties"], [
            {"name": "ООО «Ясный берег»", "role": "Заказчик"},
            {"name": "ИП Крылова Мария Андреевна", "role": "Исполнитель"},
        ])
        self.assertEqual(result["total_amount"], {"value": 72800, "currency": "RUB"})
