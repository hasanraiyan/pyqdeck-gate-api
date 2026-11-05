"""Turns an official GATE answer key PDF into work/key.json.

usage:
  pnpm gate --json pdf text work/CS2_Keys.pdf > work/keys_raw.json
  python scripts/parse_key.py work/keys_raw.json work/key.json

The key PDF is a table: Q.No, Session, Question Type, Section, Key/Range, Marks.
The text comes out one cell per line, six lines per row.
"""
import json
import re
import sys

raw, out = sys.argv[1], sys.argv[2]
pages = json.load(open(raw, encoding="utf-8"))
lines = [l.strip() for p in pages for l in p["text"].split("\n") if l.strip()]
# Page titles and footers repeat in the middle of the table.
lines = [
    l
    for l in lines
    if not l.startswith(
        ("GATE 20", "Page ", "Answer Key", "Final Answer Key", "Computer Science", "Data Science", "Biomedical Engineering", "Instrumentation Engineering", "Mechanical Engineering", "*MTA", "* MTA")
    )
]
# The page title is also printed mid-table as "<Paper name> (<CODE>)", e.g.
# "Mechanical Engineering (ME)"; it would otherwise be read as part of the last
# key on the page.
lines = [l for l in lines if not re.match(r"^[A-Z][A-Za-z ,&/-]+\([A-Z]{2,3}\)$", l)]
# The table header is repeated on every page, between two rows.
HEADER = {"Q. No.", "Session", "Question Type", "Section", "Key/Range", "Marks"}
lines = [l for l in lines if l not in HEADER]

# The key is a table: Q.No, Session, Type, Section, Key/Range, Marks. Depending on
# the year the cells come out one per line or several to a line, so read the text
# as a stream of words. A row starts at "<n> <session> <MCQ|MSQ|NAT> <section>";
# the key (a letter, "A;C", "MTA" or "12 to 14") runs up to the marks (1 or 2)
# that precede the next question number.
words = " ".join(lines).split()
TYPES = ("MCQ", "MSQ", "NAT")
rows = []
i = 0
expected = 1
while i < len(words):
    w = words[i]
    if (
        w == str(expected)
        and i + 3 < len(words)
        and words[i + 1].isdigit()
        and words[i + 2] in TYPES
    ):
        n, session, qtype, section = expected, words[i + 1], words[i + 2], words[i + 3]
        j = i + 4
        key = []
        while j < len(words):
            if words[j] in ("1", "2") and (
                j + 1 >= len(words) or words[j + 1] == str(n + 1) or words[j + 1] == "MTA"
            ):
                break
            key.append(words[j])
            j += 1
        mark = int(words[j])
        rows.append((n, session, qtype, section, " ".join(key), mark))
        expected += 1
        i = j + 1
    else:
        i += 1
key = {}
for n, session, qtype, section, answer, marks in rows:
    entry = {"type": qtype, "section": section, "key": answer, "marks": marks}
    # Some keys accept two answers ("A, C, D or C, D", "2 to 2 OR 4 to 4"). The
    # content format holds one, so the first is kept and the original is noted.
    alternatives = re.split(r"\s+or\s+", answer, flags=re.I)
    if len(alternatives) > 1:
        entry["note"] = answer
        answer = alternatives[0]
    if qtype != "NAT":
        answer = answer.replace(",", ";").replace(" ", "")
    entry["key"] = answer
    key[n] = entry

# A question number must appear once and the numbers must run 1..N.
numbers = sorted(key)
if numbers != list(range(1, len(numbers) + 1)):
    sys.exit(f"Question numbers are not 1..N: {numbers}")

json.dump(key, open(out, "w", encoding="utf-8"), indent=1)
types = {}
for v in key.values():
    types[v["type"]] = types.get(v["type"], 0) + 1
print(f"{len(key)} questions, {types}, total marks {sum(v['marks'] for v in key.values())}")
