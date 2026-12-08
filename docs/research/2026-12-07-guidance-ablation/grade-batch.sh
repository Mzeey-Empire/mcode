# Grades then judges each run id; one chain per task so each grading tree has one user.
# A grade that fails (usually a Vitest worker start timeout) is retried once.
set -u
cd "$(dirname "$0")"
RUNS="${EVAL_ROOT:?set EVAL_ROOT to the eval root}/runs"
for ID in "$@"; do
  if bun eval.mjs grade "$ID" > "$RUNS/$ID/grade-out.txt" 2>&1 || bun eval.mjs grade "$ID" > "$RUNS/$ID/grade-out.txt" 2>&1; then
    bun eval.mjs judge "$ID" > "$RUNS/$ID/judge-out.txt" 2>&1 || echo "judge failed $ID"
    echo "$(date -u +%FT%TZ) graded $ID"
  else
    echo "$(date -u +%FT%TZ) grade failed $ID"
  fi
done
