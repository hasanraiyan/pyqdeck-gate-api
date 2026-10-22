"""Turns an official GATE answer key PDF into work/key.json.

usage:
  pnpm gate --json pdf text work/CS2_Keys.pdf > work/keys_raw.json
  python scripts/parse_key.py work/keys_raw.json work/key.json

The key PDF is a table: Q.No, Session, Question Type, Section, Key/Range, Marks.
The text comes out one cell per line, six lines per row.
"""
import json
import sys

raw, out = sys.argv[1], sys.argv[2]
pages = json.load(open(raw, encoding="utf-8"))
lines = [l.strip() for p in pages for l in p["text"].split("\n") if l.strip()]

# Everything after the first "Marks" header cell is data. The 2024 keys call it
# "Mark" and add a title and "Final Answer Key" line to every page.
start = next(i for i, l in enumerate(lines) if l in ("Marks", "Mark")) + 1
cells = [
    l
    for l in lines[start:]
    if not l.startswith(("Page ", "Answer Key", "Final Answer Key", "Computer Science"))
]

rows = [cells[i : i + 6] for i in range(0, len(cells), 6)]
rows = [r for r in rows if len(r) == 6 and r[0].isdigit()]
key = {}
for n, session, qtype, section, answer, marks in rows:
    key[int(n)] = {"type": qtype, "section": section, "key": answer, "marks": int(marks)}

# A question number must appear once and the numbers must run 1..N.
numbers = sorted(key)
if numbers != list(range(1, len(numbers) + 1)):
    sys.exit(f"Question numbers are not 1..N: {numbers}")

json.dump(key, open(out, "w", encoding="utf-8"), indent=1)
types = {}
for v in key.values():
    types[v["type"]] = types.get(v["type"], 0) + 1
print(f"{len(key)} questions, {types}, total marks {sum(v['marks'] for v in key.values())}")
