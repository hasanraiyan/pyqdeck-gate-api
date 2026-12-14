---
name: add-gate-paper
description: Add a real GATE question paper (only one paper per submission, from a specific year and set) to PYQDeck Gate - download the official question paper and answer key PDFs, read every page as an image, write the questions in the content format, check, import into the Neon database and publish. Use when the user gives a GATE question paper PDF link (e.g. https://gate2027.iitm.ac.in/static/doc/download/2026/QPs/CS2.pdf), asks to add a paper/year/set, or asks to add a syllabus.
---

# Add a GATE paper to PYQDeck Gate

Work in `pyqdeck-gate-api` (the backend repo). The format is in `CONTENT.md`; the tool is `pnpm gate` (`pnpm gate --help`). Content goes through files in `content/`, then the importer writes it to the database in `DATABASE_URL` (Neon, the same one the live API `https://api.gate.pyqdeck.in` reads). Never type answers, marks or types by hand: they come from the official answer key.

## 0. Find the files

- Question papers: `https://gate2027.iitm.ac.in/static/doc/download/<YEAR>/QPs/<NAME>.pdf` (CS1, CS2, DA, ME, ...).
- Answer keys: `https://gate2027.iitm.ac.in/static/doc/download/<YEAR>/Keys/<NAME>_Keys.pdf` for 2026, but `.../download/2025_Key/CS1_Keys.pdf` for multi-set 2025 (and 2025 multi-set papers are `.../download/2025/CS12025.pdf`). For single-set papers (e.g. ME, IN, BM) there is no set number: `.../download/2025/ME2025.pdf` and `.../download/2025_Key/ME_Keys.pdf`. The folder differs by year: always list the download page first.
- Not sure of the names? `curl -s https://gate2027.iitm.ac.in/download -A "Mozilla/5.0" | grep -o 'static/doc/download/<YEAR>[^"]*'`. Older years use another pattern (`<year>/cs_<year>.pdf`).
- Syllabus: `https://gate2027.iitm.ac.in/static/doc/GATE2027_Syllabus/<CODE>_GATE2027_Syllabus.pdf`.
- Local PDF files: If a local PDF is provided by the user, upload it to cloud via `pnpm gate pdf upload <path/to/pdf>` and use the returned CDN URL in `edition.json`.

## Adding a syllabus (new paper or new syllabus version)

When adding a syllabus (or when adding a new paper for the first time):

1. **Download and read the syllabus PDF**:
   ```bash
   pnpm gate pdf fetch https://gate2027.iitm.ac.in/static/doc/GATE2027_Syllabus/<CODE>_GATE2027_Syllabus.pdf work/<CODE>_GATE2027_Syllabus.pdf
   pnpm gate pdf text work/<CODE>_GATE2027_Syllabus.pdf --pages 1-5
   ```
2. **Register the paper** in `content/papers.json` if not already present:
   ```json
   { "code": "<CODE>", "name": "<Full Paper Name>" }
   ```
3. **Create `content/syllabus/<CODE>/2027.json`**:
   - `paper`: Paper code (e.g. `"IN"`).
   - `id`: Version id, format `sv_<code_lower>_<year>` (e.g. `"sv_in_2027"`).
   - `label`: `"GATE 2027 syllabus"`.
   - `fromYear`: Starting year covered (e.g. `2021`).
   - `toYear`: Ending year covered (e.g. `2027`).
   - `documentUrl`: Link to official syllabus PDF.
   - `sections`: Single section `name: "Subjects"`, with `subjects: [...]`.
   - **Subject IDs**: Lowercase kebab-case (e.g. `engineering-mathematics`, `signals-and-systems`). Reuse shared subject IDs across papers where applicable.
   - **Topic and subtopic IDs**: Technical topics must start with `<paper>-` (e.g. `in-linear-algebra`, `in-matrix-algebra`). Use lowercase letters, numbers, `-` and `_` (max 63 chars).
   - **General Aptitude**: Always include the shared `general-aptitude` subject as the final subject, copying its exact structure and `ga-...` topic IDs from existing syllabi (e.g., `BM/2027.json`).
4. **Validate and import**:
   ```bash
   pnpm gate validate          # 0 errors, 0 warnings
   pnpm gate topics <CODE>     # verify topic hierarchy
   pnpm gate import            # load into database
   ```

## Two-Phase Workflow (Mandatory)

Always execute paper additions in **two phases** so work is fast and zero orphan files are left in the cloud:

1. **Phase 1 — Download, Crop, Verify & Upload Assets First**:
   - Download the question paper and answer key PDFs (`pnpm gate pdf fetch ...`) and render with `--ocr --detect --crop --folder-per-page`.
   - Find every figure and option image across the requested paper/sets (using YOLO detections + inspecting the rendered pages).
   - Crop each image cleanly (3x resolution, 15–20px padding, no table border lines or question text), visually verify every crop with the Read tool, and register locally with `pnpm gate asset <id> <file> --alt "..."` (stays local in `public/images/` and `content/assets.json`).
   - Once **all** crops are verified, run `pnpm gate assets:upload` to batch-upload them to UploadThing before starting Phase 2.
2. **Phase 2 — Add Questions, Validate & Publish**:
   - Only after Phase 1 is complete, read the pages and write question batches (`work/bNN.json` + `sh scripts/add_batch.sh ...`) referencing the already-uploaded `assetId`s.
   - Run `pnpm gate edition status`, `pnpm gate validate`, and `pnpm gate import --publish --edition <folder>`.

## 1. Set up

> [!IMPORTANT]
> **Always run the full ingestion render command before starting any task**:
> Before adding questions or inspecting the paper, **ALWAYS** render with `--ocr`, `--detect`, `--crop`, and `--folder-per-page`. This generates per-page directories containing the rendered `page.png`, native `text.txt`, Tesseract `ocr.txt`, YOLO `detections.json`, annotated `page_detected.png`, and auto-cropped candidate diagrams `crop-*.png`.

```bash
pnpm gate pdf fetch <question paper url> work/<NAME>.pdf
pnpm gate pdf fetch <answer key url>     work/<NAME>_Keys.pdf
# ALWAYS use --ocr --detect --crop --folder-per-page before starting:
pnpm gate pdf render work/<NAME>.pdf --ocr --detect --crop --folder-per-page --outdir work/<name>
pnpm gate edition init <PAPER> <YEAR> --session "Set 2"   # only if the paper has sets
pnpm gate --json pdf text work/<NAME>_Keys.pdf > work/keys_raw.json
# On PowerShell: ensure work/keys_raw.json starts at '[' and is saved as UTF-8
python scripts/parse_key.py work/keys_raw.json work/key.json            # prints counts by type and marks: check them
pnpm gate topics <PAPER>                                                 # valid topic ids
```

- **Single-session vs Multi-set**: For 2014+ online multi-set papers, each set is a different paper (`--session "Set N"`). For pre-2014 offline papers (e.g. 2013), booklet codes (A, B, C, D) contain the same questions scrambled: initialize without `--session` (slug `<PAPER>-<YEAR>`, e.g. `CS-2013`) and use Booklet Code A as the canonical sequence.

Then fill `content/editions/<PAPER>-<YEAR>[-set-N]/edition.json`: `organisingInstitute` (the paper footer says it), `totalQuestions` 65, `totalMarks` 100 (check against the key), and both `documents` (official URLs, `sourcePageUrl` https://gate2027.iitm.ac.in/download). The folder and ids come from the session: "Set 2" gives `CS-2026-set-2`, `ed_cs_2026_set_2`, `q_cs_2026_set_2_07`.

Look at `work/key.json` once before reading the paper: an entry with a `note` has two accepted answers (the first is kept), and a key of `MTA` (marks to all) cannot be stored as it is, see rule "Marks to all" below. Scanned keys (older years) have no text: read the key PNGs and write `work/key.json` by hand in the same shape.

The first 10 questions are General Aptitude (topics `ga-...`, shared by every paper). Technical questions use the `<paper>-...` topic ids.

## 2. Read the paper, two pages at a time

Read the page folders (`work/<name>/page-NN/page.png`, `text.txt`, `ocr.txt`, and detections) with the Read tool, two at a time. Text extraction (`pdf text`) is not enough: math, tables, code and figures need the picture. For each question write an entry in `work/bNN.json` with only: `n`, `content`, `options` (MCQ/MSQ), `topics`, `page`.

- `content`: a flat list of strings and block objects (or a string if purely plain text). **Always prefer explicit block objects (`text`, `math`, `code`, `table`, `image`, `svg`)**:
  - **Diagrams in solutions**: use an inline `svg` block for trees, graphs, K-maps, CFG/parse trees, pipelines, Gantt charts and bit fields, instead of describing them in prose. Required `altText`; keep the markup under 20 KB; no `<script>`, `<foreignObject>`, `<style>`, event handlers, external links, `url(...)` or animation. See CONTENT.md for the allowed element set.
  - **Code**: NEVER embed markdown fences (````c ... ````) inside a text string; the normalizer does not parse markdown code fences into code blocks. Always use `{ "type": "code", "language": "c"|"sql"|"python", "value": "..." }`.
  - **Math**: For formulas, generating functions, matrices, equations, or expressions with sets or dots (e.g. `\{a_n\}`, `\dots`), use explicit `{ "type": "math", "value": "...", "display": false/true }` blocks. Avoid relying on `$..$` inside text strings to prevent escaping bugs (`\\\\dots`, `\\\\{`).
  - **Sequences and tuples**: Plain integer sequences (`2, 12, 60, ..., _____`) or disk request tuples are natural text, do NOT wrap them in `$$...$$` with `\text{_____}`.
  - **No raw HTML**: Never use `<u>`, `<br>`, or `<table>`. Use markdown bold `**...**` or code blocks instead.
- `options`: `{ "A": "...", "B": [{ "type": "math", "value": "..." }] }`. For math options, prefer explicit `math` blocks: `"A": [{ "type": "math", "value": "\\frac{3}{(1-x)^2}" }]`. Options that are pictures are `image` blocks.
- Figures: crop from the PDF at high resolution (3x PyMuPDF via `scripts/crop_diagrams.py` or `--scale 3`). Page is 595x842 points. Always trim to dark pixels (`< 180` to ignore watermarks), check for `edge-touch` warnings, and apply `ImageOps.expand(..., border=24, fill=(255,255,255))` **after** cropping so every side has a guaranteed 24px white margin (never clamp padding to the clip rect). When cropping from GATE tables, clip strictly inside table borders to avoid dark border slivers. Visually verify every crop (using 4x4 contact sheets or individual Read calls), register locally with `pnpm gate asset <id> <file> --alt "..."` or `npx tsx scripts/register_assets_local.ts <manifest.json>` (stays local in `public/images/` and `assets.json` so re-crops never leave orphan files in the cloud), and reference it as `{ "type": "image", "assetId": "<id>" }`. Name assets `<paper><year>_qNN` (or set-specific `<paper><year>s<set>_qNN`), `_a`..`_d` for option images.
- Detailed gotchas, download patterns, and key parsing tips are documented in `Memory.md` in this skill folder.
- Topics: pick the most specific leaf from `pnpm gate topics`. One or two per question.
- `page`: the page of the question paper PDF.
- Questions that are NAT have no `options`.

Papers where every question has its own page (DA 2024) can take 8 questions per batch; keep to 5 when a batch has many figures. Add each batch (1 or 2 pages at a time for dense pages):

```bash
sh scripts/add_batch.sh CS-2026-set-2 work/b01.json
```

This fills type, marks and answer from `work/key.json`, validates the whole edition, and puts the file back if anything is wrong. It refuses a question number that already exists (use `pnpm gate q add ... --replace` to redo one).

## 3. Write the files in UTF-8 (this has bitten us)

- Create JSON with the Write tool, not shell heredocs: quotes and backslashes break in the shell.
- In JSON every LaTeX backslash is doubled: `"\\frac{1}{2}"`.
- If you edit a file with Python, always `open(path, encoding='utf-8')` and write with `encoding='utf-8'`. A file written in the Windows default encoding turned `’` into a broken character once; `pnpm gate validate` now rejects any `�`.
- Curly quotes and dashes in the paper: keep them as the real characters (’ “ ” –).

## 4. Check, import, verify

```bash
pnpm gate edition status        # 65/65, marks 100/100, and the type counts must equal the key's
pnpm gate validate              # 0 errors, 0 warnings (checks schema, assets, topics, and strict block types: code, math, no raw HTML/fences)
pnpm gate q show <edition> 3 17 # read a few back against the paper
pnpm gate assets:upload         # batch-upload all verified local assets to UploadThing and update assets.json
pnpm gate import --publish --dry-run   # what would be written: only the new edition (and assets) should be listed
pnpm gate import --publish --edition <folder>   # writes only that edition to Neon and makes it visible
curl -s "https://api.gate.pyqdeck.in/api/v1/questions?paper=CS&year=2026&limit=1"
```

- `pnpm gate validate` strictly verifies typing integrity: it rejects raw markdown code fences (```) or HTML tags (<u>, <br>) inside `text` blocks, and catches double-escaped LaTeX (`\\\\dots`, `\\\\{`). All content must use explicit block objects (`text`, `math`, `code`, `table`, `image`).

`import` without `--publish` leaves new questions as drafts; `pnpm gate publish ed_cs_2026_set_2` shows them later. Importing again is safe (rows are matched by id) and quick: editions, syllabus files and assets that did not change since the last import are skipped (`--dry-run` lists what would be written, `--edition <folder>` limits it, `--force` writes everything). Daily flow: `git pull`, `pnpm gate import --publish`, commit, push. An unfinished edition folder in `content/editions/` is imported like a finished one when no `--edition` is given, so use `--edition <finished folder>` (or keep the unfinished one out) until it is done. Do NOT run `pnpm gate db reset` unless the user asks: it deletes everything.

If a figure image is new, the live server only has it after the API is deployed again (images are baked into the Docker image from `public/images/`). Say so to the user.

## 5. Finish

`pnpm lint && pnpm typecheck && pnpm test`, then commit and push the backend (`content/`, `public/images/`, `scripts/` changes). Commit messages end with the usual Co-Authored-By lines. `work/` is gitignored.

Report to the user (in Hinglish): the counts from `edition status`, which figures were cropped, any question where the topic or the reading was a judgment call, and that the API needs a redeploy for new images.

## Rules of thumb

- Marks to all: if the key says `MTA` for a question, the format has no way to say it. Set that entry in `work/key.json` to the correct value (`"key": "1 to 1"`, with a `note`), add the batch, and tell the user which question it was and what you stored. Never leave the edition at 64/65.
- Keep this skill's two copies (`~/.claude/skills/add-gate-paper/` and the repo's `.claude/skills/add-gate-paper/`) identical when you change one.

- The official key is the source of truth for type, marks, answers. If a question looks like it contradicts the key, keep the key and tell the user.
- Both sets of a year are separate editions; some questions may repeat between sets. Add them as they are.
- Do not paraphrase the question text. Copy it as printed.
- Do not skip a hard question (figures, circuits): crop the figure and put it in.
