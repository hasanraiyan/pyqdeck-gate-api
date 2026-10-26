import argparse
import json
import os
import sys
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

def draw_grid(img_np, step=50, label_step=100):
    """Draws subtle pixel coordinate grid and numbers onto the image."""
    h, w = img_np.shape[:2]
    overlay = img_np.copy()
    
    # 50px minor grid lines
    for x in range(0, w, step):
        color = (220, 220, 220) if x % label_step != 0 else (180, 200, 255)
        thickness = 1 if x % label_step != 0 else 1
        cv2.line(overlay, (x, 0), (x, h), color, thickness)
        
    for y in range(0, h, step):
        color = (220, 220, 220) if y % label_step != 0 else (180, 200, 255)
        thickness = 1 if y % label_step != 0 else 1
        cv2.line(overlay, (0, y), (w, y), color, thickness)

    # Blend grid gently so it doesn't obscure the diagrams
    cv2.addWeighted(overlay, 0.7, img_np, 0.3, 0, img_np)

    # Convert to PIL for clear text labels
    pil_img = Image.fromarray(cv2.cvtColor(img_np, cv2.COLOR_BGR2RGB))
    draw = ImageDraw.Draw(pil_img)
    try:
        font = ImageFont.truetype("arial.ttf", 12)
    except:
        font = ImageFont.load_default()

    # Draw coordinate numbers along the grid
    for x in range(label_step, w, label_step):
        # Draw at top and periodically in vertical intervals
        for y_pos in [15, h // 2, h - 25]:
            draw.rectangle([x - 2, y_pos - 2, x + 28, y_pos + 12], fill=(255, 255, 255, 220))
            draw.text((x, y_pos), f"{x}", fill=(0, 0, 200), font=font)

    for y in range(label_step, h, label_step):
        for x_pos in [10, w // 2, w - 40]:
            draw.rectangle([x_pos - 2, y - 2, x_pos + 32, y + 12], fill=(255, 255, 255, 220))
            draw.text((x_pos, y), f"{y}", fill=(200, 0, 0), font=font)

    return cv2.cvtColor(np.array(pil_img), cv2.COLOR_RGB2BGR)

def main():
    parser = argparse.ArgumentParser(description="Diagram detector and grid overlay tool for GATE papers")
    parser.add_argument("image", help="Path to the page image")
    parser.add_argument("--model", default=os.environ.get("DIAGRAM_MODEL_PATH", "D:/model/best.pt"), help="Path to YOLO model")
    parser.add_argument("--out", default=None, help="Where to save annotated output image")
    parser.add_argument("--conf", type=float, default=0.25, help="Confidence threshold")
    parser.add_argument("--grid", action="store_true", help="Overlay coordinate grid on the image")
    parser.add_argument("--grid-only", action="store_true", help="Only draw coordinate grid without running YOLO")
    parser.add_argument("--step", type=int, default=50, help="Grid minor step in pixels")
    parser.add_argument("--label-step", type=int, default=100, help="Grid major step for labels")
    parser.add_argument("--json", action="store_true", help="Output JSON results to stdout")
    args = parser.parse_args()

    if not os.path.exists(args.image):
        print(f"Error: image not found: {args.image}", file=sys.stderr)
        sys.exit(1)

    img = cv2.imread(args.image)
    if img is None:
        print(f"Error: failed to load image: {args.image}", file=sys.stderr)
        sys.exit(1)

    h, w = img.shape[:2]
    basename = os.path.splitext(os.path.basename(args.image))[0]

    detections = []

    if not args.grid_only:
        if not os.path.exists(args.model):
            print(f"Error: model file not found: {args.model}", file=sys.stderr)
            sys.exit(1)

        from ultralytics import YOLO
        model = YOLO(args.model)
        results = model(args.image, conf=args.conf, verbose=False)[0]

        for i, box in enumerate(results.boxes):
            coords = [round(float(c), 1) for c in box.xyxy[0].tolist()]
            conf = float(box.conf[0].item())
            cls_id = int(box.cls[0].item())
            cls_name = model.names.get(cls_id, str(cls_id))
            detections.append({
                "index": i + 1,
                "box": coords,
                "conf": round(conf, 4),
                "class": cls_name,
            })

    # Draw grid if requested or if grid-only
    if args.grid or args.grid_only:
        img = draw_grid(img, step=args.step, label_step=args.label_step)

    # Draw detection bounding boxes
    if not args.grid_only and detections:
        # Convert to PIL for crisp anti-aliased boxes and labels
        pil_img = Image.fromarray(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
        draw = ImageDraw.Draw(pil_img)
        try:
            font = ImageFont.truetype("arial.ttf", 14)
            bold_font = ImageFont.truetype("arialbd.ttf", 14)
        except:
            font = ImageFont.load_default()
            bold_font = font

        colors = [
            (220, 20, 60),    # Crimson
            (30, 144, 255),   # DodgerBlue
            (34, 139, 34),    # ForestGreen
            (255, 140, 0),    # DarkOrange
            (148, 0, 211),    # DarkViolet
            (0, 191, 255),    # DeepSkyBlue
        ]

        for det in detections:
            idx = det["index"]
            x0, y0, x1, y1 = [int(round(c)) for c in det["box"]]
            color = colors[(idx - 1) % len(colors)]

            # Draw 3px outline rectangle
            draw.rectangle([x0, y0, x1, y1], outline=color, width=3)

            # Label text
            label = f"[#{idx}] {det['conf']*100:.0f}% ({x0},{y0},{x1},{y1})"
            bbox = draw.textbbox((x0, y0), label, font=bold_font)
            label_w = bbox[2] - bbox[0] + 8
            label_h = bbox[3] - bbox[1] + 6

            # Label banner above or inside the box
            banner_y0 = y0 - label_h if y0 >= label_h else y0
            banner_y1 = banner_y0 + label_h
            draw.rectangle([x0, banner_y0, x0 + label_w, banner_y1], fill=color)
            draw.text((x0 + 4, banner_y0 + 2), label, fill=(255, 255, 255), font=bold_font)

        img = cv2.cvtColor(np.array(pil_img), cv2.COLOR_RGB2BGR)

    out_file = args.out
    if not out_file:
        suffix = "grid" if args.grid_only else ("detected_grid" if args.grid else "detected")
        out_dir = os.path.join("work", "detected")
        os.makedirs(out_dir, exist_ok=True)
        out_file = os.path.join(out_dir, f"{basename}_{suffix}.png")
    else:
        os.makedirs(os.path.dirname(os.path.abspath(out_file)), exist_ok=True)

    cv2.imwrite(out_file, img)

    result_data = {
        "file": args.image,
        "width": w,
        "height": h,
        "detections": detections,
        "annotatedImage": out_file
    }

    if args.json:
        print(json.dumps(result_data, indent=2))
    else:
        print(f"Annotated image saved: {out_file} ({w}x{h})")
        if detections:
            print(f"Detected {len(detections)} diagram(s):")
            for d in detections:
                print(f"  [#{d['index']}] conf: {d['conf']*100:.1f}%, box: {d['box']} ({d['class']})")
        elif not args.grid_only:
            print("No diagrams detected with confidence >= " + str(args.conf))

if __name__ == "__main__":
    main()
