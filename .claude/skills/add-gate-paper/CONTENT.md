# Content format

Everything the app shows (papers, syllabus, questions, answers) comes from JSON files in the `content/` folder. One command checks them, one loads them into the database. Short forms are allowed; the importer fills in the rest.

```
content/
  papers.json
  assets.json                       (only when questions use images)
  syllabus/
    CS/2027.json                    one file per syllabus version
    DA/2027.json
  editions/
    CS-2025/
      edition.json
      questions.json
      solutions.json               (optional: hints and worked solution)
    DA-2025/ ...
    CS-2024-set1/ ...               a folder per paper and year (and session, when there is one)
```

## The `gate` tool

One command, `pnpm gate <command>`. Add `--json` to any command for machine-readable output, `--root <folder>` to use another content folder, and `--help` on any command for its options.

```bash
# check and load
pnpm gate validate                  # check the files, change nothing
pnpm gate import                    # validate, then write to the database (new questions stay drafts)
pnpm gate import --dry-run          # validate, list what would be written, and stop
pnpm gate import --edition DA-2024  # only this edition (folder name or id)
pnpm gate import --force            # write everything again, even what did not change
pnpm gate import --publish          # also make the questions visible in the app
pnpm gate import --prune            # also delete questions of an edition that are no longer in its file
# import skips editions, syllabus files and the asset list that are the same as at the last import
pnpm gate publish ed_cs_2025        # show an edition in the app   (unpublish hides it)

# prepare files
pnpm gate topics CS                 # the topic ids a CS question may use
pnpm gate edition init CS 2025      # create content/editions/CS-2025 (--session "Set 1" for papers held in sets)
pnpm gate edition status            # per edition: done, missing numbers, errors
pnpm gate q add CS-2025 file.json   # add questions (a list or one object); stdin when no file
pnpm gate q add CS-2025 --replace   # overwrite questions with the same number
pnpm gate q show CS-2025 7 8        # print questions as text, to check against the paper
pnpm gate q rm CS-2025 7            # remove a question
pnpm gate asset fig_x image.png     # copy an image into public/images and list it in assets.json

# read the official PDFs (pages from 1)
pnpm gate pdf upload <file-or-url>  # upload to UploadThing online CDN (alias: push)
pnpm gate pdf fetch <url>           # download to work/
pnpm gate pdf info work/cs2025.pdf
pnpm gate pdf text work/cs2025.pdf --pages 3-5
pnpm gate pdf image work/cs2025.pdf --page 4 --clip 40,120,300,300 --asset fig_cs_2025_q9 --alt "A binary tree"

# the database in DATABASE_URL
pnpm gate db migrate
pnpm gate db stats
pnpm gate db reset --yes            # DELETE all content; without --yes it only shows what would go
```

`q add` checks the edition after adding and puts the file back if that would make errors, so a bad question never lands in the files. Importing again is safe: rows are matched by id and updated, and a question that was already published stays published.

## papers.json

```json
[
  { "code": "CS", "name": "Computer Science and Information Technology" },
  { "code": "DA", "name": "Data Science and Artificial Intelligence" }
]
```

## syllabus/CS/2027.json

```json
{
  "paper": "CS",
  "id": "sv_cs_2027",
  "label": "GATE 2027 syllabus",
  "fromYear": 2027,
  "toYear": 2027,
  "documentUrl": "https://official-site/CS-syllabus.pdf",
  "sections": [
    {
      "name": "Core subjects",
      "officialCode": "CS",
      "subjects": [
        {
          "id": "algorithms",
          "name": "Algorithms",
          "topics": [
            { "id": "sorting", "name": "Sorting" },
            {
              "id": "complexity",
              "name": "Complexity",
              "subtopics": [{ "id": "recurrences", "name": "Recurrences" }]
            }
          ]
        }
      ]
    }
  ]
}
```

- Ids are lowercase letters, digits, `-` and `_`.
- **Subject and topic ids are shared by all papers and years.** Use the same id for Algorithms in CS and in DA, and the app marks it "shared". A topic id belongs to one subject for good.
- `fromYear` to `toYear` is the years of questions this syllabus covers. A question counts for a syllabus version when its edition's year is inside.
- `documentUrl` is optional; it adds the PDF icon in the app.

## editions/CS-2025/edition.json

```json
{
  "paper": "CS",
  "year": 2025,
  "session": "Set 1",
  "organisingInstitute": "IIT Roorkee",
  "durationMinutes": 180,
  "totalQuestions": 65,
  "totalMarks": 100,
  "documents": [
    { "kind": "question_paper", "title": "CS 2025 question paper", "officialUrl": "https://..." },
    { "kind": "answer_key", "title": "CS 2025 answer key", "officialUrl": "https://..." }
  ]
}
```

Only `paper` and `year` are required. Defaults: 180 minutes, 65 questions, 100 marks, and the standard GATE marking scheme (MCQ loses 1/3 or 2/3, MSQ and NAT lose nothing). Give `markingScheme: { "rules": [...] }` to change it. `session` is for papers held in several sets: "Set 1", "Set 2" (shown in the app as "GATE 2026 · Set 1").

The edition id is made from the paper, year and session: `ed_cs_2025`, `ed_cs_2026_set_1`. Question ids: `q_cs_2025_07`.

## editions/CS-2025/questions.json

A list. Smallest useful question:

```json
{
  "n": 7,
  "type": "MCQ",
  "marks": 1,
  "content": "Which sort is stable?",
  "options": { "A": "Quick sort", "B": "Merge sort", "C": "Heap sort", "D": "Selection sort" },
  "topics": ["sorting"],
  "answer": "B",
  "page": 3
}
```

| Field           | Meaning                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `n`             | Question number in the paper.                                                                                                   |
| `type`          | `MCQ` (one correct), `MSQ` (one or more), `NAT` (a number).                                                                     |
| `marks`         | 1 or 2. Negative marks come from the edition's scheme.                                                                          |
| `content`       | A string (one plain text block) or a list of blocks, below.                                                                     |
| `options`       | MCQ and MSQ only. `{ "A": ..., "B": ... }`; each value is a string or a list of blocks.                                         |
| `topics`        | One or more topic ids from the syllabus files of this paper.                                                                    |
| `answer`        | MCQ `"B"`; MSQ `["A","C"]`; NAT `12`, or a range `{ "min": 11.9, "max": 12.1 }`. NAT can also carry `"unit"` and `"precision"`. |
| `page`          | Page of the question paper PDF (adds "see source" in the app).                                                                  |
| `negativeMarks` | Only to override the scheme for one question.                                                                                   |

### Blocks

A list item can be a plain string (text) or one of:

```json
{ "type": "text", "text": "Plain text" }
{ "type": "markdown", "text": "**bold**, lists, `inline code`, fenced code" }
{ "type": "math", "value": "\\frac{1}{3}", "display": true }
{ "type": "code", "language": "c", "value": "int main() { return 0; }" }
{ "type": "pseudocode", "value": "for i = 1 to n ..." }
{ "type": "table", "header": ["Input", "Output"], "rows": [["1", "2"]] }
{ "type": "image", "assetId": "fig_cs_2025_q4", "caption": "Figure 1" }
{ "type": "svg", "value": "<svg viewBox=\"0 0 240 120\" xmlns=\"http://www.w3.org/2000/svg\">...</svg>", "altText": "Tree with root A", "width": 240, "height": 120 }
```

- Math is LaTeX without the surrounding `$`. In JSON every backslash is doubled: `"\\log n"`.
- Mixed text and formulas are written as a list: `["The value of", {"type":"math","value":"x^2"}, "is"]`.
- Code `language`: `c`, `cpp`, `java` or `python`. Without it the app reads C.
- Images: list them in `assets.json` and put the file in the API's `public/images/` folder; the url is `/static/images/<file>`.
- **Inline diagrams (`svg`)** travel inside the JSON, so they need no asset and work offline. Use them for worked-solution diagrams (trees, graphs, K-maps, CFG/parse trees, pipelines, Gantt charts, address bit fields).
  - Required: `value` (the full `<svg>…</svg>` markup) and `altText` (a short description for screen readers). Optional: `caption`, and `width`/`height` (give both or neither).
  - Allowed elements: `svg, g, path, line, polyline, polygon, rect, circle, ellipse, text, tspan, defs, title, desc, marker` (prefer explicit arrow polygons over markers). Keep it under 20 KB.
  - Forbidden (the checker rejects them): `<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`, `<style>`, `on*=` handlers, `javascript:`, `url(...)`, `@import`, DOCTYPE/ENTITY/XML declarations, and any `href`/`xlink:href` that is not a local `#id`.
  - Give the root a `viewBox` (e.g. `viewBox="0 0 320 200"`); the app scales it to the card width. Use solid `fill`/`stroke` colours with a light/dark-safe palette (e.g. `#64748b`, `#0f766e`, `#b91c1c`), `font-family="sans-serif"`, and short labels — `flutter_svg` does not support CSS, filters, animation or `foreignObject`.
  - Keep diagrams explanatory: label axes/cells/states and highlight the part the solution is talking about. A decorative drawing is worse than none.

```json
[
  {
    "id": "fig_cs_2025_q4",
    "url": "/static/images/cs_2025_q4.png",
    "width": 400,
    "height": 200,
    "altText": "A binary tree"
  }
]
```

## editions/CS-2025/solutions.json

Optional. The hints and worked solution of a question, kept apart from `questions.json` so editing a hint does not rewrite the edition's questions.

```json
{
  "7": {
    "hints": [
      "Which comparison does a stable sort keep?",
      { "type": "math", "value": "O(n \\log n)" }
    ],
    "solution": ["Merge sort keeps equal keys in their original order."]
  },
  "9": { "hints": ["Trace the pointer arithmetic."] }
}
```

Keys are question numbers. An entry needs `hints` (easiest first), a `solution`, or both; each takes the same block forms as `content` above. The app shows the hints only when the student asks, and the solution only after they submit. A question without an entry has none, and a number that is not in `questions.json` is an error. An entry removed from the file is removed from the database on the next import.

### Writing hints and solutions

Write for a student who could not solve the question alone, without padding.

- Hints, easiest first: (1) point to the concept, (2) suggest the method or formula, (3) narrow the next step. Never state the answer.
- Solution: break the question down (what is given, what is asked), explain each rule or formula before using it, show the substitution and arithmetic, then verify the result — substitute back, use a second method, or show why the other options fail.
- Reasoning questions need the relationships or eliminations written out; numerical ones need the derivation; vocabulary and grammar ones should quote the clue in the sentence.
- Never invent facts the question does not state. If a claim cannot be concluded from the clues, say so plainly.
- Adapt the length to the question: two well-explained steps beat five empty ones. Explain why each step is needed, not just what it is.

## What the checker rejects

An answer that is not one of the options; an MCQ with more than one correct option; a NAT with options, or without a number; a topic that is not in any syllabus file of the paper; marks without a rule in the scheme; a question number used twice; bad JSON; an `svg` block with executable or external content (script, foreignObject, event handlers, off-site links, CSS `url(...)`), or one without `altText`. It warns (but does not stop) when the number of questions or the marks do not add up to the edition's totals, when an image is not in `assets.json`, or when an svg has no `viewBox`/size or only one of width/height.
