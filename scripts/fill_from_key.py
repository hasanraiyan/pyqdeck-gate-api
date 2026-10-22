"""Adds type, marks and answer from the official key to hand-written question entries.

usage: python scripts/fill_from_key.py work/key.json work/b01.json work/o01.json

A batch entry only has what must be read from the paper: n, content, options (for
MCQ/MSQ), topics and page. The key decides type, marks and the answer, so those are
never typed by hand.
"""
import json
import sys

key_file, batch_file, out_file = sys.argv[1:4]
key = {int(k): v for k, v in json.load(open(key_file, encoding="utf-8")).items()}
entries = json.load(open(batch_file, encoding="utf-8"))

ORDER = ["n", "type", "marks", "content", "options", "topics", "answer", "page"]
out = []
for e in entries:
    k = key.get(e["n"])
    if k is None:
        sys.exit(f"Q{e['n']}: not in the answer key")
    e = dict(e)
    e["type"] = k["type"]
    e["marks"] = k["marks"]
    raw = k["key"]
    if k["type"] == "NAT":
        if e.get("options"):
            sys.exit(f"Q{e['n']}: the key says NAT, so it has no options")
        if " to " not in raw:
            sys.exit(
                f"Q{e['n']}: the key says {raw!r} (marks to all?). Set key to '<value> to <value>' "
                "in the key file, with a note, then run again."
            )
        lo, hi = [float(x) for x in raw.split(" to ")]

        def num(v):
            return int(v) if v == int(v) else v

        e["answer"] = num(lo) if lo == hi else {"min": num(lo), "max": num(hi)}
    else:
        if not e.get("options"):
            sys.exit(f"Q{e['n']}: the key says {k['type']}, so it needs options")
        labels = raw.split(";")
        if k["type"] == "MCQ" and len(labels) != 1:
            sys.exit(f"Q{e['n']}: MCQ with key {raw}")
        e["answer"] = labels[0] if k["type"] == "MCQ" else labels
    out.append({f: e[f] for f in ORDER if f in e})

with open(out_file, "w", encoding="utf-8") as f:
    json.dump(out, f, indent=2, ensure_ascii=False)
print(f"{len(out)} questions filled from the key")
