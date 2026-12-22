#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

: "${VEGA_DATASET_DIR:?VEGA_DATASET_DIR is not set}"
: "${VEGA_OUTPUT_DIR:?VEGA_OUTPUT_DIR is not set}"

mkdir -p "$VEGA_OUTPUT_DIR"
python3 solve_vega.py
