"""
Automatic diagram cropping utility for PYQDeck Diagram Detector.

Detects diagrams on a page image and saves each region as a separate PNG
with configurable white-space padding so labels, terminals, and axes are
not clipped.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

import cv2

from predict import detect_diagrams


def crop_diagrams(
    image_path: str | Path,
    out_dir: str | Path = "crops",
    model_path: str | Path | None = None,
    conf: float = 0.25,
    padding: int = 15,
    imgsz: int = 640,
    device: str | None = None,
) -> dict[str, Any]:
    """Detect diagrams on an image and save padded crops to `out_dir`."""
    result = detect_diagrams(
        image_path=image_path,
        model_path=model_path,
        conf=conf,
        imgsz=imgsz,
        device=device,
    )

    img = cv2.imread(str(image_path))
    if img is None:
        raise ValueError(f"Failed to decode image: {image_path}")

    h, w = img.shape[:2]
    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    stem = Path(image_path).stem
    pad = max(0, int(padding))

    crops: list[dict[str, Any]] = []
    for det in result["detections"]:
        x0, y0, x1, y1 = det["box"]
        px0 = max(0, int(x0 - pad))
        py0 = max(0, int(y0 - pad))
        px1 = min(w, int(round(x1 + pad)))
        py1 = min(h, int(round(y1 + pad)))

        crop_file = out_path / f"{stem}_crop_{det['index']}.png"
        cv2.imwrite(str(crop_file), img[py0:py1, px0:px1])
        crops.append({
            "index": det["index"],
            "conf": det["conf"],
            "box": det["box"],
            "padded_box": [px0, py0, px1, py1],
            "file": str(crop_file),
            "width": px1 - px0,
            "height": py1 - py0,
        })

    return {
        "file": str(image_path),
        "width": w,
        "height": h,
        "padding": pad,
        "crops": crops,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Auto-crop detected diagrams from a page image")
    parser.add_argument("image", help="Path to page image")
    parser.add_argument("--out-dir", default="crops", help="Directory to save cropped PNGs (default: crops)")
    parser.add_argument("--model", default=None, help="Path to YOLO .pt weights (default: ./best.pt or HF Hub)")
    parser.add_argument("--conf", type=float, default=0.25, help="Confidence threshold (default: 0.25)")
    parser.add_argument("--padding", type=int, default=15, help="Padding around bounding box in px (default: 15)")
    parser.add_argument("--imgsz", type=int, default=640, help="Inference image size (default: 640)")
    parser.add_argument("--device", default=None, help="Inference device, e.g. 'cpu' or '0'")
    parser.add_argument("--json", action="store_true", help="Print JSON output to stdout")
    args = parser.parse_args()

    try:
        res = crop_diagrams(
            image_path=args.image,
            out_dir=args.out_dir,
            model_path=args.model,
            conf=args.conf,
            padding=args.padding,
            imgsz=args.imgsz,
            device=args.device,
        )
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)

    if args.json:
        print(json.dumps(res, indent=2))
    else:
        print(f"Processed {res['file']} ({len(res['crops'])} crop(s) saved to {args.out_dir}):")
        for c in res["crops"]:
            print(f"  [#{c['index']}] {c['file']} ({c['width']}x{c['height']}, conf={c['conf']*100:.1f}%)")


if __name__ == "__main__":
    main()
