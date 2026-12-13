---
license: agpl-3.0
pipeline_tag: object-detection
library_name: ultralytics
tags:
  - yolo
  - yolov8
  - object-detection
  - document-layout
  - diagram-detection
  - academic-documents
  - pyqdeck
---

# PYQDeck Diagram Detector (`pyqdeck-diagram-detector`)

A lightweight **YOLOv8n** object detection model fine-tuned to locate diagrams, engineering figures, circuit schematics, plots, and flowcharts on rendered examination and technical document pages.

## About PYQDeck

**PYQDeck GATE** is an examination preparation platform built around structured, searchable, and math-aware previous-year question (PYQ) banks. This detector is **one component of PYQDeck's broader AI-assisted document ingestion pipeline**, which renders PDF pages, extracts native text and Tesseract OCR, detects diagram regions with this model, and auto-crops padded candidate figures for human/AI review and question structuring.

## Model Architecture & Provenance

| Property | Value |
| --- | --- |
| **Architecture** | YOLOv8n (`yolov8n.pt` base checkpoint) |
| **Task** | Object Detection (`detect`) |
| **Classes** | `{0: "diagram-detect-in-gate-paper"}` (1 class) |
| **Input Resolution** | `640 × 640` |
| **Parameters** | `3,138,003` across `130` layers (`8.7 GFLOPs`) |
| **Weights File** | `best.pt` (`6,506,538` bytes) |
| **SHA-256** | `418A962E74A361DE4BBD371B5E16CFA44A3210EC6D99C00D790271AE0ED8905B` |
| **Ultralytics Version** | `8.4.188` |
| **Trained Timestamp** | `2026-10-25T12:38:25+00:00` |
| **Training Config** | 50 epochs (best fitness at epoch 41), `batch=16`, `imgsz=640`, `AdamW` (`lr0=0.002`, `seed=42`, `amp=True`) |
| **Checkpoint License Metadata** | `AGPL-3.0 (https://ultralytics.com/license)` |

> **Overview:** Fine-tuned from Ultralytics `yolov8n.pt` to detect diagrams, figures, circuits, plots, and flowcharts in question papers and technical documents.

## Intended Use Cases

- Detecting figures, circuit diagrams, mechanical/civil schematics, graphs/plots, and flowcharts on rendered PDF pages of technical exams and textbooks.
- Automated pre-cropping of candidate figures with white-space padding before OCR, VLM extraction, or manual curation.
- Filtering out text-only pages in document digitization workflows.

## Installation

```bash
pip install -r requirements.txt
```

Tested on Python `3.13.14` with `ultralytics==8.4.188`, `torch==2.8.0`, `opencv-python==5.0.0.93`, `pillow==12.3.0`, `numpy==2.4.6`, and `huggingface_hub==2.3.0`.

## Quickstart

### 1. Download from Hugging Face

```python
from huggingface_hub import hf_hub_download
from ultralytics import YOLO

weights_path = hf_hub_download(
    repo_id="raiyanhasan/pyqdeck-diagram-detector",
    filename="best.pt",
)
model = YOLO(weights_path)
```

### 2. Python Inference

```python
from predict import detect_diagrams

result = detect_diagrams("examples/engineering_diagram.png", conf=0.25)
print(result)
```

### 3. CLI Inference

```bash
# JSON output + annotated image
python predict.py examples/engineering_diagram.png --conf 0.25 --out outputs/detected.png --json

# With pixel coordinate grid overlay
python predict.py examples/circuit_diagram.png --grid --out outputs/circuit_grid.png
```

### 4. Automatic Diagram Cropping

```bash
# Crops each detected diagram with 15px white-space padding
python crop.py examples/circuit_diagram.png --out-dir outputs/crops --padding 15 --conf 0.25 --json
```

Or in Python:

```python
from crop import crop_diagrams

crops = crop_diagrams("examples/circuit_diagram.png", out_dir="outputs/crops", padding=15)
```

## Input & Output Demonstrations

The `examples/` directory contains synthetic, CC0-safe `1190 × 1684` (A4 at 2× scale) examination-style pages and their verified detection outputs in `examples/outputs/`:

| Sample Page | Category | Detections (`conf >= 0.25`) | Confidence(s) | Mean CPU Latency |
| --- | --- | --- | --- | --- |
| `examples/engineering_diagram.png` | Engineering beam diagram | `1` | `0.8956` | `140.28 ms` |
| `examples/circuit_diagram.png` | Op-amp RC circuit | `1` | `0.7961` | `134.45 ms` |
| `examples/graph_plot.png` | Frequency response plot | `1` | `0.5914` | `113.72 ms` |
| `examples/flowchart.png` | Algorithm flowchart | `2` (overlapping) | `0.5087`, `0.4357` | `135.95 ms` |
| `examples/text_only_negative.png` | Text-only negative example | `0` | — | `120.67 ms` |

Sample JSON output for `examples/engineering_diagram.png`:

```json
{
  "file": "examples/engineering_diagram.png",
  "width": 1190,
  "height": 1684,
  "detections": [
    {
      "index": 1,
      "class_id": 0,
      "class": "diagram-detect-in-gate-paper",
      "conf": 0.8956,
      "box": [146.2, 273.5, 1061.9, 642.8]
    }
  ]
}
```

## Verified Performance Metrics

### Validation Metrics (Stored in Checkpoint)

At best fitness checkpoint (**epoch 41** of 50):

| Metric | Value |
| --- | --- |
| **Precision (B)** | `0.92816` (`92.82%`) |
| **Recall (B)** | `0.92306` (`92.31%`) |
| **mAP@50 (B)** | `0.96389` (`96.39%`) |
| **mAP@50-95 (B)** | `0.72493` (`72.49%`) |

At final epoch (**epoch 50**): Precision `0.90763`, Recall `0.96429`, mAP@50 `0.95863`, mAP@50-95 `0.72152`.

### Local CPU Inference Latency

Measured on CPU (`torch 2.8.0+cpu`, CUDA unavailable) across 5 timed runs per `1190 × 1684` page after warmup:
- **Overall mean latency:** `129.01 ms` per page (~7.75 pages/sec on CPU)
- **Range across runs:** `103.28 ms` – `225.81 ms`

## Known Limitations

- **Single generic class:** Outputs a single class (`diagram-detect-in-gate-paper`) and does not distinguish sub-types (circuit vs. plot vs. flowchart).
- **Overlapping boxes on tall/sparse diagrams:** At `conf=0.25` and `iou=0.7`, tall flowcharts or multi-part figures may yield a secondary overlapping candidate box (observed on `examples/flowchart.png`). Raising `--conf 0.50` or lowering `--iou` reduces duplicate boxes.
- **Small labels / terminals near edges:** Bounding boxes may sit tightly against axis labels or ground symbols; use `crop.py --padding 15` (or `20`) when extracting figures.
- **Domain shift:** Trained specifically on GATE-style examination pages; scanned/skewed documents or dense multi-column journal layouts may require confidence tuning or further fine-tuning.
- **No public ground-truth test benchmark:** Held-out test metrics on an external public dataset are not available.

## Licensing & Attribution

- The `best.pt` checkpoint embeds Ultralytics' **`AGPL-3.0`** license metadata because it is fine-tuned from `yolov8n.pt` (Ultralytics YOLOv8).
- Commercial use without AGPL-3.0 compliance requires an Ultralytics Enterprise license.
- Base model credit: [Ultralytics YOLOv8](https://github.com/ultralytics/ultralytics).

## Citation

```bibtex
@misc{pyqdeck2026diagram,
  title  = {PYQDeck Diagram Detector: YOLOv8n for Examination Document Figure Extraction},
  author = {PYQDeck Team},
  year   = {2026},
  url    = {https://huggingface.co/raiyanhasan/pyqdeck-diagram-detector}
}
```
