# Memory & Reference: Adding GATE Papers to PYQDeck Gate

This file stores accumulated experience, edge cases, and best practices across all processed GATE editions.

---

## 1. Official PDF Download Patterns

Official IIT GATE portal: `https://gate2027.iitm.ac.in`

### Question Papers
- **2026**: `https://gate2027.iitm.ac.in/static/doc/download/2026/QPs/<PAPER><SET>.pdf` (e.g. `CS1.pdf`, `CS2.pdf`, `IN.pdf`, `ME.pdf`)
- **2025**: `https://gate2027.iitm.ac.in/static/doc/download/2025/<PAPER><SET>2025.pdf` (e.g. `CS12025.pdf`, `CS22025.pdf`). For single-set papers (e.g. `BM`, `IN`, `ME`), there is no set number: `ME2025.pdf`, `IN2025.pdf`, `BM2025.pdf`.
- **2024 & earlier**: `https://gate2027.iitm.ac.in/static/doc/download/<YEAR>/<paper>_<year>.pdf` (e.g. `in_2022.pdf`, `in_2021.pdf`, `me_2022.pdf`)

### Answer Keys
- **2026**: `https://gate2027.iitm.ac.in/static/doc/download/2026/Keys/<PAPER>_Keys.pdf`
- **2025**: `https://gate2027.iitm.ac.in/static/doc/download/2025_Key/<PAPER>1_Keys.pdf` for multi-set papers, or `.../2025_Key/<PAPER>_Keys.pdf` (e.g. `ME_Keys.pdf`, `IN_Keys.pdf`) for single-set papers.
- **2022 & older**: `https://gate2027.iitm.ac.in/static/doc/download/<YEAR>/<paper>_<year>_key.pdf` or check directory listing:
  ```bash
  curl -s https://gate2027.iitm.ac.in/download -A "Mozilla/5.0" | grep -i '<paper>.*<year>'
  ```

---

## 2. Answer Key Gotchas & Parsing

1. **Section Split (GA vs Technical)**:
   - In 2022+ papers, the answer key PDF often lists:
     - General Aptitude: Q.1 to Q.10
     - Subject: Q.1 to Q.55 (which corresponds to Q.11 to Q.65 in the paper!)
   - **Crucial**: Map technical Q.1–55 to paper Q.11–65. Check the question paper numbering against the answer key.
2. **Multiple Allowed Answers & OR Ranges**:
   - MCQ/MSQ with multiple keys (e.g. `A;C` or `A OR C`): For MCQ, keep the primary/first key and note the second; for MSQ, both are correct `["A", "C"]`.
   - NAT with multiple valid ranges (e.g. `12.00 to 14.20 OR 18.00 to 28.40 OR 32.00 to 34.20` or `-0.29 to -0.25 OR 0.25 to 0.29`): `scripts/parse_key.py` stores the first range as `key` and preserves the full text in `note`. `scripts/fill_from_key.py` parses the primary range `{ "min": 12, "max": 14.2 }`.
3. **NAT Ranges**:
   - Format: `12 to 14` or `12 : 14` $\to$ `{ "min": 12, "max": 14 }`.
   - Single exact number: `{ "exact": 5 }` or simply `5`.
4. **Marks to All (MTA)**:
   - If a question is cancelled / awarded MTA in the official key, assign full marks range or primary option with a note so that the edition marks sum to exactly 100.
5. **Windows PowerShell JSON Redirection Gotcha**:
   - Running `pnpm gate --json pdf text <key.pdf> > work/keys_raw.json` in PowerShell prepends pnpm runner header lines (`> pyqdeck-gate-api@0.1.0 gate ...`) and writes UTF-16 with BOM. Always ensure the file starts at `[` and is saved as UTF-8 before passing to `scripts/parse_key.py`:
     ```python
     import pathlib
     p = pathlib.Path('work/keys_raw.json')
     text = p.read_text(encoding='utf-8')
     idx = text.find('[')
     p.write_text(text[idx:], encoding='utf-8')
     ```

---

## 3. Block Types, LaTeX Math & Code Formatting

**CRITICAL PRINCIPLE: Always prefer explicit block objects over dumping everything into a single raw text string.**
Embedding code fences, math equations, or HTML into a raw text string triggers regex misparsing in the schema normalizer, causes backslash escaping nightmares (`\\\\dots`, `\\\\{`), and causes severe UI rendering bugs on mobile/web clients.

### 1. Code Blocks
- **NEVER** embed markdown code fences like ````c ... ```` or ````sql ... ```` inside a raw text string. The schema normalizer (`parseTextToBlocks`) only parses tables and math; it **does NOT** convert markdown code blocks into structured `code` blocks!
- Always use explicit `{ "type": "code", "language": "c"|"sql"|"python", "value": "..." }` blocks.
- If code is side-by-side in the PDF (e.g., Producer & Consumer or Thread 1 & Thread 2), structure it cleanly:
  ```json
  [
    "Intro text...",
    "**Producer:**",
    { "type": "code", "language": "c", "value": "do {\n  wait(P);\n  ...\n} while (1);" },
    "**Consumer:**",
    { "type": "code", "language": "c", "value": "do {\n  wait(R);\n  ...\n} while (1);" },
    "Question prompt..."
  ]
  ```

### 2. Math Blocks
- For formulas, equations, generating functions, fractions, matrices, and expressions with sets or dots (e.g. `\{a_n\}`, `\dots`, `\begin{pmatrix}`), use explicit `{ "type": "math", "value": "...", "display": false/true }` blocks.
- **Display math**: For equations on their own line, use `{ "type": "math", "value": "...", "display": true }`.
- **Options with math**: Prefer explicit math blocks in options when complex:
  `"A": [{ "type": "math", "value": "\\frac{3}{(1-x)^2}" }]`
- **Escaping in JSON**: Every backslash in LaTeX is escaped once in JSON: `"\\frac{a}{b}"`, `"\\{a_n\\}"`, `"\\dots"`. Never double-escape into `\\\\dots` or `\\\\{`!

### 3. Plain Sequences and Tuples (Do NOT Wrap in Math)
- Do NOT wrap plain number sequences (`2, 12, 60, ..., _____`) or disk request tuples (`[120, 72, 2], ...`) inside `$$...$$` with `\text{_____}`.
- Keep them as clean, natural text strings: `"2, 12, 60, 240, 720, 1440, _____, 0"`.

### 4. No Raw HTML
- **NEVER** use HTML tags like `<u>`, `<br>`, or `<table>`.
- Flutter markdown does not support `<u>` and displays literal `<u>isbn</u>` in the UI!
- For primary keys or emphasis, use markdown bold `**rollno**` or code blocks instead of `<u>`.
- For multi-line queries or tables, use structured `code` or `table` blocks instead of table cells with `<br>`.

### 5. Markdown Tables
- Text containing pipe tables (`| col1 | col2 |\n|---|---|...`) auto-converts to `{ "type": "table", "header": [...], "rows": [...] }`.
- In table cells, prefer readable unicode symbols (e.g. `⊕`, `X̄`, `x²(t)`) or text rather than complex raw LaTeX, so Flutter's `_TableView` renders cleanly.

### 6. Automated Validator Checks (`pnpm gate validate`)
The content loader (`src/content/load.ts`) actively validates that:
- **No code fences in text**: Rejects any `text` block containing ````.
- **No raw HTML in text**: Rejects any `text` block containing `<u>`, `<br>`, `<table>`, etc.
- **No double-escaped LaTeX**: Rejects any block with `\\\\dots`, `\\\\{`, `\\\\}`.
- If any question fails these checks, `pnpm gate validate` will halt with an error pointing directly to the question (e.g. `editions/CS-2018 > Q50: text block contains markdown code fences (\`\`\`)`).

---

## 4. Diagram & Figure Cropping Best Practices

1. **Resolution & Scale**:
   - Always render at high resolution (scale 3x or 2.5x) using PyMuPDF:
     ```python
     pix = page.get_pixmap(matrix=fitz.Matrix(3.0, 3.0), clip=rect)
     ```
2. **PyMuPDF Image Xrefs vs Page Clipping**:
   - In PyMuPDF, some embedded images (`fitz.Pixmap(doc, xref)`) are 1-bit stencil masks, inverted bitmaps, or transparent overlays. Dumping them directly can yield solid black images!
   - ALWAYS verify cropped images immediately with `read_file`. If an extracted xref is black or inverted, use a high-resolution page clip (`page.get_pixmap(matrix=fitz.Matrix(3.0, 3.0), clip=rect)`), which captures the visual rendered output perfectly.
   - For clean RGB author-embedded photos/diagrams (where xref is not a mask and has no watermark), extracting the xref directly produces pristine watermark-free images.
3. **Padding Around Components**:
   - Never clip circuit terminals, grounds, loops, or labels.
   - Add **+15 to 20px white padding** around the diagram content bounding box.
4. **Table Borders**:
   - Questions in GATE PDFs are enclosed in tables with dark borders.
   - When cropping figures, ensure you clip **inside** the table cell or remove border lines (rows/cols where dark pixels span across) so no black border slivers show up in the mobile app.
5. **Naming Convention**:
   - Format: `<paper><year>_q<nn>.png` (e.g. `in22_q21.png`, `me25_q15.png`).
   - For option images: `<paper><year>_q<nn>_a.png` to `_d.png`.
   - Register every asset via `pnpm gate asset <id> <file> --alt <text>`, which copies it to `public/images/` and registers dimensions in `content/assets.json`.

---

## 5. Database Import & Deployment Workflow

1. **Validate**:
   ```bash
   pnpm gate validate
   ```
   Must output: `0 errors, 0 warnings`.
2. **Import & Publish**:
   ```bash
   pnpm gate import --publish --edition <folder>
   ```
   - Writes directly to AWS Neon PostgreSQL (`DATABASE_URL`).
   - Updates content hashes and triggers embedding regeneration for new or stale questions (takes 30–60s for 65 questions). Wait for the process to output `Search index: {"added":...}`.
3. **Verify**:
   - Check database stats or curl production API:
     ```bash
     curl -s "https://api.gate.pyqdeck.in/api/v1/editions/ed_<paper>_<year>/bundle"
     ```
4. **Deployment & Cache**:
   - Render server caches responses in-memory with a TTL.
   - Pushing commits to `origin main` triggers an automatic Render deploy, restarting the server and clearing the in-memory cache immediately.

---

## 6. Older Papers & Syllabus Coverage (e.g. GATE 2018–2025)

1. **Embedded Answer Keys**:
   - For older papers like 2018, 2019, 2020, the official answer keys are often attached as the final pages of the official question paper PDF itself.
2. **Syllabus `fromYear` Range**:
   - When adding an earlier year (e.g. 2018 or 2025), ensure `fromYear` in `content/syllabus/<PAPER>/2027.json` is updated to include that year (e.g. `"fromYear": 2021` or `2018`). This ensures syllabus topic hits query accurately includes all available past questions.
