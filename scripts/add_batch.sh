#!/bin/sh
# usage: scripts/add_batch.sh CS-2026-set-2 work/b01.json
# Fills type, marks and answers from work/key.json, then adds the questions to the edition.
set -e
edition="$1"
batch="$2"
out="${batch%.json}.out.json"
python scripts/fill_from_key.py work/key.json "$batch" "$out"
pnpm -s gate q add "$edition" "$out"
