import io
import json
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from datetime import date
from functools import cache
from pathlib import Path

from natasha import ORG, PER, DatesExtractor, Doc, MoneyExtractor, MorphVocab, NewsEmbedding, NewsNERTagger, Segmenter

WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
XHTML = "{http://www.w3.org/1999/xhtml}"
TEXT_LIMIT = 512 * 1024 * 1024

DOCUMENT = r"(?:договор|контракт|соглашение)"
DOCUMENT_GEN = r"(?:договора|контракта|соглашения)"
MARK = r"(?:№|\bN[оo°]?\.?(?=\s|\d))"
NUMBER = (
    r"([A-ZА-ЯЁ0-9][A-ZА-ЯЁ0-9._]*(?:[ \t]*[/\\–—-][ \t]*(?!от\b)[A-ZА-ЯЁ0-9][A-ZА-ЯЁ0-9._]*)*)"
)
DOC_EXCLUDED_NUMBER = re.compile(
    r"\b(?:паспорт\w*|доверенност\w*|приложен\w*|акт\w*|сч[её]т\w*|устав\w*|свидетельств\w*|лицензи\w*)\b",
    re.I,
)
DOC_NO_NUMBER = re.compile(
    rf"^\s*{DOCUMENT}\s+(?:б/н|б\s*/\s*н|без\s+номера)\b",
    re.I | re.M,
)
NUMBER_PATTERNS = (
    re.compile(
        rf"^\s*(?:номер|№)\s+{DOCUMENT_GEN}\s*[:№]?\s*(?:\n[ \t]*)?{NUMBER}",
        re.I | re.M,
    ),
    re.compile(
        rf"\b(?:{DOCUMENT}|{DOCUMENT_GEN})\b[^№\n]{{0,80}}?(?:\n[ \t]*)?{MARK}\s*(?:\n[ \t]*)?{NUMBER}",
        re.I,
    ),
    re.compile(
        rf"^\s*{DOCUMENT}(?:\s+(?:поставки|подряда|аренды|услуг|купли-продажи|перевозки|лицензионный))?\s*[:\-–—]?\s*(?:\n[ \t]*|{MARK}\s*)?{NUMBER}",
        re.I | re.M,
    ),
    re.compile(rf"^[ \t]*{MARK}\s*(?:\n[ \t]*)?{NUMBER}", re.I | re.M),
    re.compile(
        rf"^\s*{DOCUMENT}[ \t]+[^\n]{{1,120}}\n[ \t]*(?:{MARK}\s*)?([A-ZА-ЯЁ0-9][A-ZА-ЯЁ0-9._/-]*)(?=\s+(?:от\b|г\.|$))",
        re.I | re.M,
    ),
)
MONTH_WORDS = (
    r"(?:январ[ьяе]|феврал[ьяе]|март[ае]?|апрел[ьяе]|ма[яе]|июн[ьяе]|"
    r"июл[ьяе]|август[ае]?|сентябр[ьяе]|октябр[ьяе]|ноябр[ьяе]|декабр[ьяе])"
)
DATE_LABEL = re.compile(rf"\bдата\s+(?:(?:заключения|подписания)(?:\s+{DOCUMENT_GEN})?|{DOCUMENT_GEN})\s*[:–—-]?\s*", re.I)
ISO_DATE = re.compile(r"\b\d{4}-\d{2}-\d{2}\b")
PREAMBLE_END = re.compile(r"заключили\s+настоящий\s+договор", re.I)
ROLE = (
    r"заказчик|исполнитель|покупатель|продавец|поставщик|подрядчик|"
    r"генподрядчик|арендодатель|арендатор|заимодавец|займодавец|за[её]мщик|"
    r"принципал|агент|лицензиар|лицензиат|доверитель|поверенный|клиент|"
    r"работодатель|работник|страхователь|страховщик|перевозчик|грузоотправитель|экспедитор|субподрядчик|лизингодатель|лизингополучатель|сторона[ -]*[12]"
)
PARTY_LABEL = re.compile(
    rf"^[ \t]*(?:{ROLE})[ \t]*[:–—-][ \t]*(?:\n[ \t]*)?(?!(?:{ROLE})[ \t]*:)(\S[^\n]{{0,169}})$",
    re.I | re.M,
)
ORG_PREFIX = (
    r"ООО|ПАО|ОАО|ЗАО|НАО|АО|НКО|АНО|ФГБУ|ГБУ|МБУ|ФГУП|МУП|"
    r"общество\s+с\s+ограниченной\s+ответственностью|(?:(?:публичное|открытое|закрытое)\s+)?акционерное\s+общество"
)
PERSON_PREFIX = r"ИП|индивидуальный предприниматель|гражданин|гражданка"
PARTY_NAME = re.compile(
    rf'\b(?:(?i:{ORG_PREFIX})\s*(?:«[^»]{{1,120}}»|„[^“]{{1,120}}“|“[^”]{{1,120}}”|"[^"]{{1,120}}")'
    rf'|(?i:{PERSON_PREFIX})\s+[А-ЯЁ][а-яё-]+\s+'
    rf'(?:[А-ЯЁ]\.\s*[А-ЯЁ]\.|[А-ЯЁ][а-яё-]+(?:\s+[А-ЯЁ][а-яё-]+)?))'
)
PARTY_DETAILS = re.compile(r" {2,}|[;,]|\s+(?:в\s+лице|ИНН|КПП|ОГРН|паспорт)\b", re.I)

AMOUNT_LABEL = re.compile(
    r"(?P<total>\b(?:общая|полная|итоговая|совокупная)\s+(?:сумма|стоимость|цена)"
    r"(?:\s+(?:настоящего\s+)?(?:договора|контракта|соглашения)|\s+(?:работ|услуг|товаров|товара))?"
    r"|\b(?:итого|всего)\s+к\s+оплате)"
    r"|\b(?:сумма|стоимость|цена)\s+(?:по\s+)?(?:настоящему\s+|настоящего\s+)?(?:договор[ау]|контракт[ау]|соглашени[яю])"
    r"|\b(?:стоимость|цена)\s+(?:выполнения\s+)?(?:работ|услуг|товаров|товара)"
    r"|(?m:^[ \t]*(?:итого|сумма)(?=[ \t]*[:=]))",
    re.IGNORECASE,
)
CURRENCY = (
    r"руб(?:лей|ля|ль)?\.?|₽|RUB|RUR|"
    r"доллар(?:ов|а)?(?:\s+США)?|USD|\$|евро|EUR|€|"
    r"тенге|KZT|юан(?:ь|я|ей)|CNY"
)
MONEY_NUMBER = r"(?:[0-9]{1,3}(?:[ .][0-9]{3})+|[0-9]+)(?:[,.][0-9]{1,2})?"
MONEY = re.compile(
    rf"^\s*(?:(?P<prefix>RUB|USD|EUR|KZT|CNY|[₽$€])\s*)?(?P<number>{MONEY_NUMBER})(?![0-9])"
    rf"(?:\s*\([^()0-9]{{1,160}}\))?\s*(?P<currency>{CURRENCY})?(?!\w)"
    rf"(?:\s+(?P<kopeks>[0-9]{{1,2}})\s*коп(?:еек|ейк[аи])?\.?)?",
    re.IGNORECASE,
)
AMOUNT_LINK = re.compile(
    r"^\s*(?:(?:(?:с учетом|с учётом|включая|без|с)\s+НДС\s*,?\s*)?(?:составляет|равна|составит|установлена\s+в\s+размере|"
    r"устанавливается\s+в\s+размере|определена\s+в\s+размере|в\s+размере)\b\s*)?[:=–—-]?\s*",
    re.IGNORECASE,
)


class DocumentError(Exception):
    pass


def read_docx(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entry = archive.getinfo("word/document.xml")
        if entry.file_size > TEXT_LIMIT:
            raise DocumentError("Текст документа слишком большой.")
        xml = ET.fromstring(archive.read(entry))
        extras = []
        for name in sorted(archive.namelist()):
            if re.fullmatch(r"word/(?:header|footer)\d*\.xml", name):
                info = archive.getinfo(name)
                if info.file_size <= TEXT_LIMIT:
                    h_xml = ET.fromstring(archive.read(info))
                    h_lines = [
                        "".join(t.text or "" for t in p.iter(WORD + "t")).strip()
                        for p in h_xml.iter(WORD + "p")
                    ]
                    merged = " ".join(line for line in h_lines if line)
                    if merged:
                        extras.append(merged)
    paragraphs = []
    for paragraph in xml.iter(WORD + "p"):
        parts = []
        for node in paragraph.iter():
            if node.tag == WORD + "t":
                parts.append(node.text or "")
            elif node.tag == WORD + "tab":
                parts.append(" ")
            elif node.tag == WORD + "br":
                parts.append("\f" if node.get(WORD + "type") == "page" else "\n")
            elif node.tag == WORD + "lastRenderedPageBreak":
                if not parts or parts[-1] != "\f":
                    parts.append("\f")
        paragraphs.append("".join(parts))
    pages = []
    for section in "\n".join(paragraphs).split("\f"):
        lines = section.strip("\n").split("\n")
        pages.extend({"text": "\n".join(lines[i:i + 40])} for i in range(0, len(lines), 40))
    if extras:
        pages.insert(0, {"text": "\n".join(extras)})
    return pages, []


def read_pdf(data):
    if b"%PDF-" not in data[:1024]:
        raise DocumentError("Файл не является PDF.")
    with tempfile.TemporaryDirectory() as directory:
        output = Path(directory) / "document.txt"
        result = subprocess.run(
            ["pdftotext", "-bbox-layout", "-enc", "UTF-8", "-", str(output)],
            input=data,
            stderr=subprocess.DEVNULL,
            timeout=12,
        )
        if result.returncode:
            raise DocumentError("Не удалось прочитать PDF. Проверьте, что файл открывается без пароля.")
        if output.stat().st_size > 512 * 1024 * 1024:
            raise DocumentError("Текст документа слишком большой.")
        try:
            xml = ET.parse(output)
        except ET.ParseError as error:
            raise DocumentError("Не удалось прочитать текстовый слой PDF.") from error
    pages, page_words = [], []
    for page in xml.iter(XHTML + "page"):
        width, height = float(page.get("width")), float(page.get("height"))
        lines, words, offset = [], [], 0
        for line in page.iter(XHTML + "line"):
            parts = []
            for word in line.iter(XHTML + "word"):
                value = word.text or ""
                if not value:
                    continue
                if parts:
                    offset += 1
                parts.append(value)
                x1, y1, x2, y2 = (float(word.get(key)) for key in ("xMin", "yMin", "xMax", "yMax"))
                if width > 0 and height > 0:
                    box = [round(part, 6) for part in (x1 / width, y1 / height, (x2 - x1) / width, (y2 - y1) / height)]
                    words.append((offset, offset + len(value), box))
                offset += len(value)
            if parts:
                lines.append(" ".join(parts))
                offset += 1
        pages.append({"text": "\n".join(lines), "width": width, "height": height})
        page_words.append(words)
    return pages, page_words


def located(value, match, group=0, offset=0):
    start, end = match.span(group)
    return value, [(offset + start, offset + end)]


def _normalize_two_digit_year(year):
    if year is None:
        return None
    if year < 100:
        return 2000 + year if year <= 69 else 1900 + year
    if year < 1970:
        return year + 100
    return year


def find_number(text):
    head = text[:2500]
    if DOC_NO_NUMBER.search(head) and not re.search(rf"^\s*{DOCUMENT}\s*№\s*\S", head, re.I | re.M):
        return None

    best = None
    for p_idx, pattern in enumerate(NUMBER_PATTERNS):
        for match in pattern.finditer(text):
            raw = match[1].rstrip(".")
            number = re.sub(r"[ \t]+", "", raw)
            if not number or len(number) > 64 or number.casefold() in {"от", "дата", "г", "договора", "контракта", "соглашения"}:
                continue
            if not re.search(r"[0-9]", number):
                continue
            ctx_before = text[max(0, match.start() - 40):match.start()]
            ctx_after = text[match.end():min(len(text), match.end() + 30)]
            if DOC_EXCLUDED_NUMBER.search(ctx_before):
                continue
            if re.match(r"\s*(?:г\.|года|год)\b", ctx_after, re.I) and re.fullmatch(r"\d{1,4}", number):
                continue

            score = 30 - p_idx * 5
            if re.search(rf"\b{DOCUMENT_GEN}?\b", ctx_before, re.I):
                score += 10
            if match.start() < 1200:
                score += 5
            if "/" in number or "-" in number:
                score += 2
            cand = (score, -match.start(1), number, [(match.start(1), match.start(1) + len(raw))])
            if best is None or cand[:2] > best[:2]:
                best = cand
    return (best[2], best[3]) if best else None


def _collect_date_candidates(region, offset, extractor):
    clean = re.sub(r'["«»„“”]', " ", region)
    clean_norm = re.sub(r"(?<=\d)[/z-](?=\d)", ".", clean)
    candidates = []

    for match in ISO_DATE.finditer(region):
        try:
            value = date.fromisoformat(match[0]).isoformat()
        except ValueError:
            continue
        candidates.append((match.start(), match.end(), value))

    for match in re.finditer(r"\b(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{2,4})\b", clean_norm):
        day, month, year = int(match[1]), int(match[2]), _normalize_two_digit_year(int(match[3]))
        try:
            value = date(year, month, day).isoformat()
        except ValueError:
            continue
        candidates.append((match.start(), match.end(), value))

    month_map = {
        "январ": 1, "феврал": 2, "март": 3, "апрел": 4, "ма": 5, "июн": 6,
        "июл": 7, "август": 8, "сентябр": 9, "октябр": 10, "ноябр": 11, "декабр": 12,
    }
    for match in re.finditer(
        rf"(?:«?(\d{{1,2}})»?|(\d{{1,2}})-?[её]?\s*)?\s*({MONTH_WORDS})\s+(\d{{2,4}})(?:\s*г\.?|\s+года)?",
        clean, re.I,
    ):
        day = int(match[1] or match[2] or 1)
        m_prefix = match[3][:5].lower()
        month = next((v for k, v in month_map.items() if m_prefix.startswith(k[:4])), None)
        year = _normalize_two_digit_year(int(match[4])) if match[4] else None
        if not (month and year):
            continue
        try:
            value = date(year, month, day).isoformat()
        except ValueError:
            continue
        candidates.append((match.start(), match.end(), value))

    for match in extractor(clean_norm):
        year, month, day = match.fact.year, match.fact.month, match.fact.day
        if not (year and month and day):
            continue
        year = _normalize_two_digit_year(year)
        try:
            value = date(year, month, day).isoformat()
        except ValueError:
            continue
        candidates.append((match.start, match.stop, value))

    scored = []
    for left, right, value in candidates:
        ctx_before = clean[max(0, left - 60):left]
        ctx_after = clean[right:min(len(clean), right + 30)]
        score = 0
        if re.search(rf"\b(?:дата\s+(?:заключения|подписания)|{DOCUMENT}\s+от)\b", ctx_before, re.I):
            score += 25
        elif re.search(r"\bот\b", ctx_before, re.I) and not re.search(
            r"\b(?:сч[её]т\w*|акт\w*|накладн\w*|упд\b|доверенност\w*|приложен\w*)",
            ctx_before,
            re.I,
        ):
            score += 15
        if offset < 800:
            score += 10
        elif offset < 2500:
            score += 5
        if re.search(r"\b(?:паспорт\w*|выдан\w*|кем\s+выдан|доверенност\w*|устав\w*|свидетельств\w*|рождени\w*)\b", ctx_before, re.I):
            score -= 40
        if re.search(r"\b(?:действует\s+до|срок\s+действ\w*|окончани\w*|истека[её]т|до)\b", ctx_before, re.I):
            score -= 25
        if re.search(r"\b(?:сч[её]т\w*|акт\w*|накладн\w*|упд\b)", ctx_before, re.I):
            score -= 35
        if re.match(r"\s*(?:г\.|года)\s*$", ctx_after) and score == 0:
            score += 2
        adj_left = left - (1 if left and region[left - 1] in '"«„“' else 0)
        scored.append((score, -(offset + adj_left), value, [(offset + adj_left, offset + right)]))
    return scored


def find_date(text):
    extractor = DatesExtractor(MorphVocab())
    if number := find_number(text[:2500]):
        left, right = number[1][0]
        text = text[:left] + " " * (right - left) + text[right:]

    heading = re.search(rf"^\s*{DOCUMENT}\b", text[:2500], re.I | re.M)
    start = heading.start() if heading else 0
    above_start = max(0, start - 350)
    header = re.split(
        r"\bименуем\w*|заключили\s+настоящий\s+(?:договор|контракт|соглашение)",
        text[above_start:start + 1300], maxsplit=1, flags=re.I,
    )[0]

    regions = [(above_start, header, False)]
    for match in DATE_LABEL.finditer(text[:3500]):
        regions.append((match.end(), text[match.end():match.end() + 80], True))
    if reference := re.search(rf"\b{DOCUMENT}\b[^\n]{{0,120}}?\s+от\s+", header[:400], re.I):
        regions.append((above_start + reference.end(), header[reference.end():reference.end() + 80], True))

    all_candidates = []
    for offset, region, require_start in regions:
        for score, neg_pos, value, spans in _collect_date_candidates(region, offset, extractor):
            if require_start:
                prefix = region[:spans[0][0] - offset]
                if prefix.strip():
                    continue
            all_candidates.append((score, neg_pos, value, spans))

    if not all_candidates:
        return None
    best = max(all_candidates, key=lambda item: (item[0], item[1]))
    if best[0] <= -20:
        return None
    return best[2], best[3]


@cache
def money_extractor():
    return MoneyExtractor(MorphVocab())


def find_amount(text):
    best, best_score = None, 0
    for label in AMOUNT_LABEL.finditer(text):
        tail = text[label.end():label.end() + 350]
        link = AMOUNT_LINK.match(tail)
        region = tail[link.end():]
        offset = label.end() + link.end()
        score = 3 if label["total"] else (2 if re.search(DOCUMENT, label.group(), re.I) else 1)
        if score <= best_score:
            continue
        # Не принимать «1,5 млн рублей» за сумму 1,5 без валюты.
        if re.match(rf"{MONEY_NUMBER}\s*(?:тыс\w*|млн|миллион\w*|млрд|миллиард\w*|р)\b", region, re.I):
            money = next(iter(money_extractor()(region)), None)
            if money and money.start == 0:
                unit = "₽" if money.fact.currency == "RUB" else money.fact.currency
                amount = f"{money.fact.amount:.2f}".removesuffix(".00").replace(".", ",")
                best = (f"{amount} {unit}", [(offset, offset + money.stop)])
                best_score = score
            continue
        match = MONEY.match(region)
        if not match:
            continue
        number = match["number"]
        currency = match["prefix"] or match["currency"]
        if not currency and not re.search(r"[:=]|составля|равна|размере", link.group(), re.IGNORECASE):
            continue
        if re.match(r"\s*(?:%|процент)", tail[link.end() + match.end():], re.IGNORECASE):
            continue
        if match["kopeks"] and not re.search(r"[.,]\d{1,2}$", number):
            number = f"{number},{match['kopeks'].zfill(2)}"
        if currency:
            currency = "₽" if currency.lower().startswith("руб") or currency.upper() in {"RUB", "RUR"} else currency
        value = f"{number} {currency}" if currency else number
        best = located(value, match, offset=offset)
        best_score = score
    return best


def find_parties(text):
    spans = []
    for match in PARTY_LABEL.finditer(text):
        name = PARTY_NAME.match(text, match.start(1))
        value = name[0] if name else PARTY_DETAILS.split(match[1], maxsplit=1)[0].rstrip()
        if value and not re.match(rf"(?:{ROLE})\s*:|(?:ИНН|КПП|ОГРН|адрес|телефон)\b", value, re.I):
            spans.append((match.start(1), match.start(1) + len(value)))

    preamble = PREAMBLE_END.split(text[:5000], maxsplit=1)[0]
    spans.extend(match.span() for match in PARTY_NAME.finditer(preamble))
    if len(set(" ".join(text[start:end].split()).casefold() for start, end in spans)) < 2:
        doc = Doc(preamble.replace("\n", " "))
        doc.segment(Segmenter())
        doc.tag_ner(NewsNERTagger(NewsEmbedding()))
        for span in doc.spans:
            if span.type not in (ORG, PER):
                continue
            before = preamble[max(0, span.start - 50):span.start]
            if re.search(r"\b(?:в\s+лице|директор\w*)\b[^,]*$", before, re.I):
                continue
            prefix = re.search(rf"\b(?:{ORG_PREFIX}|{PERSON_PREFIX})\s*[«„\"]?$", before, re.I)
            start = span.start - len(prefix[0]) if prefix else span.start
            end = span.stop + (preamble[span.stop:span.stop + 1] in ('»', '“', '"'))
            if not any(start < right and end > left for left, right in spans):
                spans.append((start, end))

    names = {}
    for start, end in spans:
        name = " ".join(text[start:end].split())
        names.setdefault(name.casefold(), (name, (start, end)))
    first_two = list(names.values())[:2]
    if first_two:
        return " / ".join(name for name, _ in first_two), [span for _, span in first_two]


def make_anchors(spans, pages, page_words):
    anchors = []
    offset = 0
    for index, page in enumerate(pages):
        for start, end in spans:
            first, last = max(0, start - offset), min(len(page["text"]), end - offset)
            if first < last:
                anchor = {"page": index + 1, "start": first, "end": last}
                if page_words:
                    anchor["boxes"] = [
                        box for left, right, box in page_words[index] if left < last and right > first
                    ]
                anchors.append(anchor)
        offset += len(page["text"]) + 1
    return anchors


def party_roles(text, spans):
    roles = []
    for index, (start, end) in enumerate(spans):
        before = text[max(0, start - 80):start]
        limit = spans[index + 1][0] if index + 1 < len(spans) else len(text)
        after = text[end:min(limit, end + 500)]
        role = re.search(rf"\b({ROLE})\s*[:–—-]\s*$", before, re.I)
        if not role:
            role = re.search(
                rf'\b(?:именуем\w*|далее|в\s+дальнейшем)\b[\s\w,()–—-]{{0,45}}?[«„“"]?({ROLE})\b',
                after, re.I,
            )
        roles.append(role[1].capitalize() if role else None)
    return roles


def extract(pages, page_words, *, include_roles=False):
    text = "\n".join(page["text"] for page in pages).translate(str.maketrans("\u00a0\u2007\u202f\u2009\x00", "     "))
    if not re.search(r"[А-Яа-яЁёA-Za-z0-9]", text):
        raise DocumentError("В файле не найден текстовый слой.")
    fields = {
        "number": find_number(text),
        "date": find_date(text),
        "amount": find_amount(text),
        "parties": find_parties(text),
    }
    values, anchors = {}, {}
    for field, result in fields.items():
        value, spans = result or (None, [])
        values[field] = value
        spans = [(start, start + len(text[start:end].rstrip())) for start, end in spans]
        anchors[field] = make_anchors(spans, pages, page_words)
    if include_roles:
        values["roles"] = party_roles(text, fields["parties"][1]) if fields["parties"] else []
    return {**values, "preview": {"pages": pages, "anchors": anchors}}


def main():
    data = sys.stdin.buffer.read()
    try:
        pages, page_words = read_pdf(data) if sys.argv[1] == "pdf" else read_docx(data)
    except (KeyError, ET.ParseError, zipfile.BadZipFile, RuntimeError):
        sys.exit(print_error("Не удалось прочитать структуру DOCX."))
    except DocumentError as error:
        sys.exit(print_error(str(error)))
    except subprocess.TimeoutExpired:
        sys.exit(print_error("Чтение PDF заняло слишком много времени."))

    try:
        print(json.dumps(extract(pages, page_words), ensure_ascii=False))
    except DocumentError as error:
        sys.exit(print_error(str(error)))


def print_error(message):
    print(message, file=sys.stderr)
    return 2


if __name__ == "__main__":
    main()
