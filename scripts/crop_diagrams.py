"""Reusable 3x PDF diagram cropper with watermark-aware trim, 24px white margin,
edge-touch warnings, and 4x4 contact-sheet generation.

Usage:
  python scripts/crop_diagrams.py <pdf_path> <render_dir> <specs_json> <out_dir> [--sheet-prefix <prefix>]

specs_json format: list of [asset_id, page_1based, det_idx_1based_or_null, [dx0, dy0, dx1, dy1] or [x0, y0, x1, y1]]
- When det_idx is an integer: reads <render_dir>/page-NN/detections.json[det_idx-1]
  and applies pixel offsets [dx0, dy0, dx1, dy1] relative to page.png.
- When det_idx is null: uses [x0, y0, x1, y1] directly in PDF points.
"""

import argparse
import json
import os
import numpy as np
import pymupdf
from PIL import Image, ImageDraw, ImageOps


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf_path")
    ap.add_argument("render_dir")
    ap.add_argument("specs_json")
    ap.add_argument("out_dir")
    ap.add_argument("--sheet-prefix", default=None)
    ap.add_argument("--margin", type=int, default=24)
    ap.add_argument("--scale", type=float, default=3.0)
    ap.add_argument("--dark-thresh", type=int, default=180)
    args = ap.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    doc = pymupdf.open(args.pdf_path)
    mat = pymupdf.Matrix(args.scale, args.scale)
    specs = json.load(open(args.specs_json, encoding="utf-8"))

    saved: list[tuple[str, str, tuple[int, int]]] = []
    for aid, pno, didx, coords in specs:
        page = doc[pno - 1]
        if didx is not None:
            pdir = os.path.join(args.render_dir, f"page-{pno:02d}")
            dets = json.load(open(os.path.join(pdir, "detections.json"), encoding="utf-8"))
            d = dets[didx - 1]
            bx0, by0, bx1, by1 = d.get("box", d.get("bbox"))
            dx0, dy0, dx1, dy1 = coords
            pg_im = Image.open(os.path.join(pdir, "page.png"))
            sx = page.rect.width / pg_im.width
            sy = page.rect.height / pg_im.height
            rect = pymupdf.Rect(
                (bx0 + dx0) * sx,
                (by0 + dy0) * sy,
                (bx1 + dx1) * sx,
                (by1 + dy1) * sy,
            )
        else:
            rect = pymupdf.Rect(*coords)

        pix = page.get_pixmap(matrix=mat, clip=rect)
        img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
        arr = np.array(img)
        mask = np.any(arr < args.dark_thresh, axis=2)
        ys, xs = np.where(mask)
        if len(xs) > 0:
            x0 = max(0, int(xs.min()))
            y0 = max(0, int(ys.min()))
            x1 = min(pix.width, int(xs.max()) + 1)
            y1 = min(pix.height, int(ys.max()) + 1)
            if x0 == 0 or y0 == 0 or x1 == pix.width or y1 == pix.height:
                print(f"WARN edge-touch {aid}: {x0},{y0},{x1},{y1} vs {pix.width}x{pix.height}")
            img = img.crop((x0, y0, x1, y1))

        # Always add guaranteed white margin AFTER trimming (never clamp to clip rect)
        img = ImageOps.expand(img, border=args.margin, fill=(255, 255, 255))
        out = os.path.join(args.out_dir, f"{aid}.png")
        img.save(out)
        saved.append((aid, out, img.size))

    print(f"Saved {len(saved)} crops to {args.out_dir}")

    if args.sheet_prefix:
        sheet_dir = os.path.dirname(args.sheet_prefix) or "."
        os.makedirs(sheet_dir, exist_ok=True)
        cols, rows, cw, ch = 4, 4, 360, 260
        for s in range(0, len(saved), cols * rows):
            chunk = saved[s : s + cols * rows]
            sheet = Image.new("RGB", (cols * cw, rows * ch), (245, 245, 245))
            draw = ImageDraw.Draw(sheet)
            for idx, (aid, out, sz) in enumerate(chunk):
                r, c = divmod(idx, cols)
                x0, y0 = c * cw, r * ch
                draw.rectangle([x0 + 2, y0 + 2, x0 + cw - 3, y0 + ch - 3], outline=(180, 180, 180), fill=(255, 255, 255))
                draw.text((x0 + 8, y0 + 6), f"{aid} ({sz[0]}x{sz[1]})", fill=(0, 120, 0))
                im = Image.open(out)
                im.thumbnail((cw - 16, ch - 32))
                sheet.paste(im, (x0 + 8, y0 + 24))
            sp = f"{args.sheet_prefix}_{s // (cols * rows) + 1}.png"
            sheet.save(sp)
            print(f"Saved {sp}")


if __name__ == "__main__":
    main()
