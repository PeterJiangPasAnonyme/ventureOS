#!/bin/bash
# Sweep RELATIVE_FLOOR and chunk/section sizes through the full eval.
set -euo pipefail
cd "$(dirname "$0")/.."

PSQL="/opt/homebrew/opt/postgresql@17/bin/psql"
DB="postgresql://postgres@127.0.0.1:5433/ventureos"
OUT_DIR="/tmp/ventureos-sweep"
mkdir -p "$OUT_DIR"
SUMMARY="$OUT_DIR/summary.tsv"
echo -e "name\tfloor\tchunk\toverlap\tsection\treseed\tproduct\tanswers\toverall\tfeatures" > "$SUMMARY"

stop_dev() {
  if [ -f "$OUT_DIR/dev.pid" ]; then
    kill "$(cat "$OUT_DIR/dev.pid")" 2>/dev/null || true
    wait "$(cat "$OUT_DIR/dev.pid")" 2>/dev/null || true
    rm -f "$OUT_DIR/dev.pid"
  fi
  pkill -f "next dev" 2>/dev/null || true
  sleep 1
}

start_dev() {
  stop_dev
  RETRIEVE_RELATIVE_FLOOR="$1" CHUNK_SIZE="$2" CHUNK_OVERLAP="$3" SECTION_SIZE="$4" \
    npm run dev > "$OUT_DIR/dev.log" 2>&1 &
  echo $! > "$OUT_DIR/dev.pid"
  for _ in $(seq 1 40); do
    if curl -sf -o /dev/null http://localhost:3000/login; then
      return 0
    fi
    sleep 1
  done
  echo "dev server did not come up" >&2
  tail -20 "$OUT_DIR/dev.log" >&2
  return 1
}

run_one() {
  local name=$1 floor=$2 cs=$3 ov=$4 ss=$5 reseed=$6
  echo ""
  echo "======== $name  floor=$floor  chunk=$cs/$ov  section=$ss  reseed=$reseed ========"
  export RETRIEVE_RELATIVE_FLOOR=$floor CHUNK_SIZE=$cs CHUNK_OVERLAP=$ov SECTION_SIZE=$ss
  start_dev "$floor" "$cs" "$ov" "$ss"
  if [ "$reseed" = yes ]; then
    npm run db:seed | tail -20
  fi
  $PSQL "$DB" -c "delete from tasks where source='agent';" >/dev/null
  local log="$OUT_DIR/$name.log"
  npm run eval > "$log" 2>&1 || true
  local product answers overall features
  product=$(grep -E "^Product score" "$log" | tail -1 | awk '{print $3}')
  answers=$(grep -E "^Answer score" "$log" | tail -1 | awk '{print $3}')
  overall=$(grep -E "^Overall score" "$log" | tail -1 | awk '{print $3}')
  features=$(awk '
    /^Copilot answers$/,/^Product score/ {
      if ($0 ~ /[.]{2,} [0-9]+\/[0-9]+/) {
        name=$1
        for (i=2;i<=NF;i++) if ($i ~ /[0-9]+\/[0-9]+/) { printf "%s %s; ", name, $i; break }
      }
    }
  ' "$log")
  echo -e "$name\t$floor\t$cs\t$ov\t$ss\t$reseed\t${product:-?}\t${answers:-?}\t${overall:-?}\t$features" | tee -a "$SUMMARY"
}

# Phase 1: lower the floor on the current chunks. No reseed.
run_one F85 0.85 1200 150 900 no
run_one F80 0.80 1200 150 900 no
run_one F75 0.75 1200 150 900 no
run_one F70 0.70 1200 150 900 no

# Phase 2: chunk / section sizes, each reseeded, at 0.85 and a lower floor.
run_one S800    0.85 800  100 600  yes
run_one S800L   0.70 800  100 600  no
run_one OV300   0.85 1200 300 900  yes
run_one OV300L  0.70 1200 300 900  no
run_one BIG     0.85 1600 200 1200 yes
run_one BIGL    0.70 1600 200 1200 no

# Restore the seeded corpus and defaults so the app is back where we started.
export RETRIEVE_RELATIVE_FLOOR=0.85 CHUNK_SIZE=1200 CHUNK_OVERLAP=150 SECTION_SIZE=900
npm run db:seed | tail -10
start_dev 0.85 1200 150 900

echo ""
echo "Sweep finished. Summary: $SUMMARY"
column -t -s $'\t' "$SUMMARY"
