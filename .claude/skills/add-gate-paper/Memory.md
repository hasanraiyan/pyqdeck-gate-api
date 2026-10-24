# Memory & Reference: Adding GATE Papers to PYQDeck Gate

This file stores accumulated experience, edge cases, and best practices across all processed GATE editions.

---

## 1. Official PDF Download Patterns

Official IIT GATE portal: `https://gate2027.iitm.ac.in`

### Question Papers
- **2026**: `https://gate2027.iitm.ac.in/static/doc/download/2026/QPs/<PAPER><SET>.pdf` (e.g. `CS1.pdf`, `CS2.pdf`, `IN.pdf`)
- **2025**: `https://gate2027.iitm.ac.in/static/doc/download/2025/<PAPER><SET>2025.pdf` (e.g. `CS12025.pdf`)
- **2024 & earlier**: `https://gate2027.iitm.ac.in/static/doc/download/<YEAR>/<paper>_<year>.pdf` (e.g. `in_2022.pdf`, `in_2021.pdf`, `me_2022.pdf`)

### Answer Keys
- **2026**: `https://gate2027.iitm.ac.in/static/doc/download/2026/Keys/<PAPER>_Keys.pdf`
- **2025**: `https://gate2027.iitm.ac.in/static/doc/download/2025_Key/<PAPER>1_Keys.pdf`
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
2. **Multiple Allowed Answers**:
   - MCQ/MSQ with multiple keys (e.g. `A;C` or `A OR C`): For MCQ, keep the primary/first key and note the second; for MSQ, both are correct `["A", "C"]`.
3. **NAT Ranges**:
   - Format: `12 to 14` or `12 : 14` $\to$ `{ "min": 12, "max": 14 }`.
   - Single exact number: `{ "exact": 5 }` or simply `5`.
4. **Marks to All (MTA)**:
   - If a question is cancelled / awarded MTA in the official key, assign full marks range or primary option with a note so that the edition marks sum to exactly 100.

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
2. **Padding Around Components**:
   - Never clip circuit terminals, grounds, loops, or labels.
   - Add **+15 to 20px white padding** around the diagram content bounding box.
3. **Table Borders**:
   - Questions in GATE PDFs are enclosed in tables with dark borders.
   - When cropping figures, ensure you clip **inside** the table cell or remove border lines (rows/cols where dark pixels span across) so no black border slivers show up in the mobile app.
4. **Naming Convention**:
   - Format: `<paper><year>_q<nn>.png` (e.g. `in22_q21.png`, `in22_q31.png`).
   - For option images: `<paper><year>_q<nn>_a.png` to `_d.png`.
   - Register every asset in `content/assets.json` with dimensions (`width`, `height`) and descriptive `altText`.

---

## 5. Database Import & Deployment Workflow

1. **Validate**:
   ```bash
   pnpm gate validate
   ```
   Must output: `0 errors, 0 warnings`.
2. **Import & Publish**:
   ```bash
   pnpm gate import --publish
   ```
   - Writes directly to AWS Neon PostgreSQL (`DATABASE_URL`).
   - Updates content hashes and triggers embedding regeneration for new or stale questions.
3. **Verify**:
   - Check database stats: `pnpm gate db stats` (ensure published count is expected).
   - Curl production API:
     ```bash
     curl -s "https://api.gate.pyqdeck.in/api/v1/editions/ed_<paper>_<year>/bundle"
     ```
4. **Deployment & Cache**:
   - Render server caches responses in-memory with a TTL.
   - Pushing commits to `origin main` triggers an automatic Render deploy, restarting the server and clearing the in-memory cache immediately.

---

## 6. Older Papers & Syllabus Coverage (e.g. GATE 2018)

1. **Embedded Answer Keys**:
   - For older papers like 2018, 2019, 2020, the official answer keys are often attached as the final pages of the official question paper PDF itself.
2. **Syllabus `fromYear` Range**:
   - When adding an earlier year (e.g. 2018), ensure `fromYear` in `content/syllabus/<PAPER>/2027.json` is updated to include that year (e.g. `"fromYear": 2018`). This ensures syllabus topic hits query accurately includes all available past questions.

