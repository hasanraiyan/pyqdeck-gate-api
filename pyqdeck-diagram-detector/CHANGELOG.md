# Changelog

All notable changes to `pyqdeck-diagram-detector` are documented in this file.

## [1.0.0] - 2026-12-13

### Added
- Standalone release package extracted from the PYQDeck GATE document ingestion pipeline.
- Pretrained YOLOv8n diagram detection weights (`best.pt`, trained 2026-10-25).
- Standalone inference CLI and Python module (`predict.py`) with optional coordinate grid overlay and Hugging Face Hub download fallback.
- Standalone padded diagram cropping utility (`crop.py`).
- Technical metadata manifest (`model_info.json`), tested `requirements.txt`, quickstart notebook (`notebooks/quickstart.ipynb`), and synthetic CC0 test examples (`examples/`).
