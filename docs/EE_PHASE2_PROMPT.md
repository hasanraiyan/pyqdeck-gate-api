# Next Phase: EE (2021–2026) — Asset Upload & Question Ingestion

## What Is Already Done (Phase 1 Complete Locally)
- **Syllabus**: `EE` added to `content/papers.json` and `content/syllabus/EE/2027.json` (`sv_ee_2027`), validated and imported into Neon.
- **PDFs & Answer Keys**: Downloaded to `work/ee_pdfs/`:
  - `ee2026.pdf` / `ee2026_Keys.pdf`
  - `ee2025.pdf` / `ee2025_Keys.pdf`
  - `ee2024.pdf` / `ee2024_Keys.pdf`
  - `ee2023.pdf` / `ee2023_Keys.pdf`
  - `ee2022.pdf` / `ee2022_Keys.pdf`
  - `ee2021.pdf` / `ee2021_Keys.pdf`
- **Rendered Pages**: Already rendered with `--ocr --detect --crop --folder-per-page` in `work/ee2026` through `work/ee2021`.
- **Cropped & Verified Assets (197 total)**: All figures and option images are cropped at 3x with 24px white margins, visually verified, and registered locally in `public/images/` and `content/assets.json`:
  - `ee2026_*`: 31 assets
  - `ee2025_*`: 37 assets
  - `ee2024_*`: 36 assets
  - `ee2023_*`: 32 assets
  - `ee2022_*`: 31 assets
  - `ee2021_*`: 30 assets

---

## Copy-Paste Prompt for the Next Agent

```markdown
Read `.claude/skills/add-gate-paper/SKILL.md`, `.claude/skills/add-gate-paper/CONTENT.md`, and `.claude/skills/add-gate-paper/Memory.md` first.

Phase 1 (syllabus, PDF download, page rendering, and 3x diagram cropping) is ALREADY DONE for EE (2021–2026). All 197 EE images are already in `public/images/` and registered locally in `content/assets.json`.

Your task is to finish the UploadThing push and execute **Phase 2 (adding questions, validating, importing, and publishing)** for **EE <YEAR>** (start with `2026`, then `2025`, `2024`, `2023`, `2022`, `2021` — one edition per run/commit):

1. **Upload local assets to UploadThing (once before adding questions)**:
   - Run `pnpm gate assets:upload` to batch-upload all pending local `/static/images/ee*.png` assets to UploadThing and update `content/assets.json`.

2. **Initialize the edition & parse the official answer key** (for `EE-<YEAR>`):
   - Use the already-downloaded PDFs in `work/ee_pdfs/ee<YEAR>.pdf` and `work/ee_pdfs/ee<YEAR>_Keys.pdf` and rendered pages in `work/ee<YEAR>/page-NN/`.
   - Extract and parse the answer key into `work/key.json` (on PowerShell, ensure `work/keys_raw.json` starts at `[` and is UTF-8; if 2021–2023 key is scanned, read the key PNGs and write `work/key.json`).
   - Run `pnpm gate edition init EE <YEAR>` and fill `content/editions/EE-<YEAR>/edition.json` (`organisingInstitute`, `totalQuestions`: 65, `totalMarks`: 100, official PDF URLs, `sourcePageUrl`: `https://gate2027.iitm.ac.in/download`).
   - Run `pnpm gate topics EE` to get the valid `ee-*` and `ga-*` topic IDs.

3. **Read rendered pages two at a time and add question batches**:
   - Read `work/ee<YEAR>/page-NN/page.png`, `text.txt`, and `ocr.txt` (do NOT rely on text extraction alone).
   - Write batches (`work/b01.json`, `work/b02.json`, ...) with `n`, `content`, `options` (for MCQ/MSQ), `topics`, and `page`.
   - Use explicit block objects (`text`, `math`, `code`, `table`, `image`, `svg`) — never embed markdown code fences or raw HTML (`<u>`, `<br>`, `<table>`).
   - For figures/option images, reference the existing `ee<YEAR>_qNN` (and `_a`..`_d`) `assetId`s already in `content/assets.json` (do NOT re-crop unless you spot a missing figure).
   - For 2025+, skip any Visually Impaired (VI) duplicate pages at the end of the PDF.
   - For 2021, map GA Q.1–Q.10 -> `n: 1..10` and Technical Q.1–Q.55 -> `n: 11..65` (matching the `ee2021_q02..q65` asset IDs).
   - Add each batch via `sh scripts/add_batch.sh EE-<YEAR> work/bNN.json`.

4. **Check, import, publish, and push**:
   - Run `pnpm gate edition status` (must be 65/65 questions, 100/100 marks, type counts matching `work/key.json`).
   - Run `pnpm gate validate` (0 errors, 0 warnings).
   - Run `pnpm gate q show EE-<YEAR> 3 17` to spot-check against the paper.
   - Run `pnpm gate import --publish --dry-run` and then `pnpm gate import --publish --edition EE-<YEAR>`.
   - Run `pnpm lint && pnpm typecheck` (and relevant tests), then commit and push `content/` changes.
```
