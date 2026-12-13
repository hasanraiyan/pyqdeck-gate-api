"""
Standalone diagram detector for academic & examination page images.

Uses a fine-tuned YOLOv8n model (class: `diagram-detect-in-gate-paper`) to
locate figures, circuits, plots, flowcharts, and engineering diagrams on
rendered document pages.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from ultralytics import YOLO

DEFAULT_MODEL_PATH = Path(__file__).resolve().parent / "best.pt"
DEFAULT_HF_REPO = "raiyanhasan/pyqdeck-diagram-detector"

BOX_COLORS = [
    (220, 20, 60),    # Crimson
    (30, 144, 255),   # DodgerBlue
    (34, 139, 34),    # ForestGreen
    (255, 140, 0),    # DarkOrange
    (148, 0, 211),    # DarkViolet
    (0, 191, 255),    # DeepSkyBlue
]


def resolve_model_path(model_path: str | Path | None = None, repo_id: str = DEFAULT_HF_REPO) -> Path:
    """Resolve local weights path, falling back to Hugging Face Hub if not found locally."""
    if model_path is not None:
        p = Path(model_path)
        if p.exists():
            return p
        raise FileNotFoundError(f"Model file not found: {p}")

    env_path = os.environ.get("DIAGRAM_MODEL_PATH")
    if env_path and Path(env_path).exists():
        return Path(env_path)

    if DEFAULT_MODEL_PATH.exists():
        return DEFAULT_MODEL_PATH

    from huggingface_hub import hf_hub_download

    downloaded = hf_hub_download(repo_id=repo_id, filename="best.pt")
    return Path(downloaded)


def draw_grid(img_bgr: np.ndarray, step: int = 50, label_step: int = 100) -> np.ndarray:
    """Overlay a pixel coordinate grid onto a BGR image."""
    h, w = img_bgr.shape[:2]
    overlay = img_bgr.copy()

    for x in range(0, w, step):
        color = (220, 220, 220) if x % label_step != 0 else (180, 200, 255)
        cv2.line(overlay, (x, 0), (x, h), color, 1)

    for y in range(0, h, step):
        color = (220, 220, 220) if y % label_step != 0 else (180, 200, 255)
        cv2.line(overlay, (0, y), (w, y), color, 1)

    blended = cv2.addWeighted(overlay, 0.7, img_bgr, 0.3, 0)
    pil_img = Image.fromarray(cv2.cvtColor(blended, cv2.COLOR_BGR2RGB))
    draw = ImageDraw.Draw(pil_img)
    try:
        font = ImageFont.truetype("arial.ttf", 12)
    except OSError:
        font = ImageFont.load_default()

    for x in range(label_step, w, label_step):
        for y_pos in [15, h // 2, max(15, h - 25)]:
            draw.rectangle([x - 2, y_pos - 2, x + 28, y_pos + 12], fill=(255, 255, 255))
            draw.text((x, y_pos), f"{x}", fill=(0, 0, 200), font=font)

    for y in range(label_step, h, label_step):
        for x_pos in [10, w // 2, max(10, w - 40)]:
            draw.rectangle([x_pos - 2, y - 2, x_pos + 32, y + 12], fill=(255, 255, 255))
            draw.text((x_pos, y), f"{y}", fill=(200, 0, 0), font=font)

    return cv2.cvtColor(np.array(pil_img), cv2.COLOR_RGB2BGR)


def annotate_image(img_bgr: np.ndarray, detections: list[dict[str, Any]]) -> np.ndarray:
    """Draw bounding boxes and confidence labels onto a BGR image."""
    pil_img = Image.fromarray(cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB))
    draw = ImageDraw.Draw(pil_img)
    try:
        bold_font = ImageFont.truetype("arialbd.ttf", 14)
    except OSError:
        bold_font = ImageFont.load_default()

    for det in detections:
        idx = det["index"]
        x0, y0, x1, y1 = [int(round(c)) for c in det["box"]]
        color = BOX_COLORS[(idx - 1) % len(BOX_COLORS)]
        draw.rectangle([x0, y0, x1, y1], outline=color, width=3)

        label = f"[#{idx}] {det['conf'] * 100:.0f}% ({x0},{y0},{x1},{y1})"
        bbox = draw.textbbox((x0, y0), label, font=bold_font)
        label_w = bbox[2] - bbox[0] + 8
        label_h = bbox[3] - bbox[1] + 6
        banner_y0 = y0 - label_h if y0 >= label_h else y0
        draw.rectangle([x0, banner_y0, x0 + label_w, banner_y0 + label_h], fill=color)
        draw.text((x0 + 4, banner_y0 + 2), label, fill=(255, 255, 255), font=bold_font)

    return cv2.cvtColor(np.array(pil_img), cv2.COLOR_RGB2BGR)


def detect_diagrams(
    image_path: str | Path,
    model: YOLO | None = None,
    model_path: str | Path | None = None,
    conf: float = 0.25,
    iou: float = 0.7,
    imgsz: int = 640,
    device: str | None = None,
) -> dict[str, Any]:
    """Run diagram detection on a single page image and return structured results."""
    img_path = Path(image_path)
    if not img_path.exists():
        raise FileNotFoundError(f"Image not found: {img_path}")

    img = cv2.imread(str(img_path))
    if img is None:
        raise ValueError(f"Failed to decode image: {img_path}")

    h, w = img.shape[:2]
    if model is None:
        resolved = resolve_model_path(model_path)
        model = YOLO(str(resolved))

    kwargs: dict[str, Any] = {"conf": conf, "iou": iou, "imgsz": imgsz, "verbose": False}
    if device is not None:
        kwargs["device"] = device

    results = model(str(img_path), **kwargs)[0]

    detections: list[dict[str, Any]] = []
    for i, box in enumerate(results.boxes):
        coords = [round(float(c), 1) for c in box.xyxy[0].tolist()]
        score = float(box.conf[0].item())
        cls_id = int(box.cls[0].item())
        cls_name = model.names.get(cls_id, str(cls_id))
        detections.append({
            "index": i + 1,
            "class_id": cls_id,
            "class": cls_name,
            "conf": round(score, 4),
            "box": coords,
        })

    return {
        "file": str(img_path),
        "width": w,
        "height": h,
        "detections": detections,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="PYQDeck Diagram Detector (YOLOv8n)")
    parser.add_argument("image", help="Path to page image")
    parser.add_argument("--model", default=None, help="Path to YOLO .pt weights (default: ./best.pt or HF Hub)")
    parser.add_argument("--conf", type=float, default=0.25, help="Confidence threshold (default: 0.25)")
    parser.add_argument("--iou", type=float, default=0.7, help="NMS IoU threshold (default: 0.7)")
    parser.add_argument("--imgsz", type=int, default=640, help="Inference image size (default: 640)")
    parser.add_argument("--device", default=None, help="Inference device, e.g. 'cpu' or '0'")
    parser.add_argument("--out", default=None, help="Save annotated image to this path")
    parser.add_argument("--grid", action="store_true", help="Overlay coordinate grid on annotated image")
    parser.add_argument("--json", action="store_true", help="Print JSON output to stdout")
    args = parser.parse_args()

    try:
        result = detect_diagrams(
            args.image,
            model_path=args.model,
            conf=args.conf,
            iou=args.iou,
            imgsz=args.imgsz,
            device=args.device,
        )
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)

    if args.out or args.grid:
        img = cv2.imread(args.image)
        if args.grid:
            img = draw_grid(img)
        if result["detections"]:
            img = annotate_image(img, result["detections"])
        out_path = Path(args.out) if args.out else Path("outputs") / f"{Path(args.image).stem}_detected.png"
        out_path.parent.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(out_path), img)
        result["annotatedImage"] = str(out_path)

    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print(f"Image: {result['file']} ({result['width']}x{result['height']})")
        if result["detections"]:
            print(f"Detected {len(result['detections'])} diagram(s):")
            for d in result["detections"]:
                print(f"  [#{d['index']}] conf={d['conf']*100:.1f}% box={d['box']} ({d['class']})")
        else:
            print(f"No diagrams detected with confidence >= {args.conf}")
        if "annotatedImage" in result:
            print(f"Annotated image saved: {result['annotatedImage']}")


if __name__ == "__main__":
    main()
