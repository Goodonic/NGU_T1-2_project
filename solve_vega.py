import json
import os
import re
from pathlib import Path

import extract

try:
    import fitz  # PyMuPDF
except ImportError:
    fitz = None


def empty_fields() -> dict:
    return {
        "contract_number": None,
        "contract_date": None,
        "parties": [],
        "total_amount": None,
    }


def read_pdf_with_fallback(data: bytes):
    if fitz is not None:
        try:
            doc = fitz.open(stream=data, filetype="pdf")
            pages = [{"text": page.get_text("text")} for page in doc]
            return pages, []
        except Exception:
            pass
    return extract.read_pdf(data)


def parse_amount(raw_amount: str | None) -> dict | None:
    if not raw_amount:
        return None
    text = raw_amount.strip()
    match = re.fullmatch(rf"({extract.MONEY_NUMBER})(?:\s+({extract.CURRENCY}))?", text, re.I)
    if not match:
        return None
    unit = (match[2] or "").lower()
    currency = None
    for code, prefixes in (
        ("RUB", ("₽", "руб", "rub", "rur")),
        ("USD", ("$", "доллар", "usd")),
        ("EUR", ("€", "евро", "eur")),
        ("KZT", ("тенге", "kzt")),
        ("CNY", ("юан", "cny")),
    ):
        if unit.startswith(prefixes):
            currency = code
            break
    num_str = re.sub(r"[ .](?=\d{3}(?:[ .,]|$))", "", match[1]).replace(",", ".")
    try:
        value = float(num_str) if "." in num_str else int(num_str)
    except ValueError:
        value = match.group(1).strip()
    return {"value": value, "currency": currency}


def parse_parties(raw_parties: str | None, roles=()) -> list[dict]:
    if not raw_parties:
        return []
    parts = [p.strip() for p in raw_parties.split(" / ") if p.strip()]
    return [{"name": name, "role": roles[i] if i < len(roles) else None}
            for i, name in enumerate(parts)]


def extract_for_file(file_path: Path) -> dict:
    if not file_path.exists():
        return empty_fields()

    data = file_path.read_bytes()
    ext = file_path.suffix.lower()

    try:
        if ext == ".pdf":
            pages, page_words = read_pdf_with_fallback(data)
        elif ext == ".docx":
            pages, page_words = extract.read_docx(data)
        else:
            return empty_fields()

        result = extract.extract(pages, page_words, include_roles=True)
    except Exception:
        return empty_fields()

    return {
        "contract_number": result.get("number"),
        "contract_date": result.get("date"),
        "parties": parse_parties(result.get("parties"), result["roles"]),
        "total_amount": parse_amount(result.get("amount")),
    }


def main() -> None:
    dataset_dir = Path(os.environ["VEGA_DATASET_DIR"])
    output_dir = Path(os.environ["VEGA_OUTPUT_DIR"])
    output_dir.mkdir(parents=True, exist_ok=True)

    inputs_path = dataset_dir / "inputs.json"
    inputs_data = json.loads(inputs_path.read_text(encoding="utf-8"))

    seen_files = set()
    predictions = []

    for doc in inputs_data.get("documents", []):
        for rel_file in doc.get("files", []):
            if rel_file in seen_files:
                continue
            seen_files.add(rel_file)

            file_path = dataset_dir / rel_file
            predictions.append({
                "file": rel_file,
                "fields": extract_for_file(file_path),
            })

    predictions_path = output_dir / "predictions.json"
    predictions_path.write_text(
        json.dumps({"predictions": predictions}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
