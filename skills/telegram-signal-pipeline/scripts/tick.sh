#!/bin/bash
# One "tick" of a no-LLM pipeline, started every 60 s by launchd or a systemd timer.
#
# - Every step runs even if an earlier one fails; the exit code is non-zero
#   only after all steps ran, so the scheduler still records the failure.
# - Logs in $LOG_DIR/*.log are rotated by size and gzipped INLINE: launchd
#   kills background children when the job exits, so `gzip &` would leave
#   half-written archives.
# - Works with macOS /bin/bash 3.2 and Linux bash.
#
# Edit the STEPS section at the bottom. Config via env (set it in the plist or unit):
#   PIPELINE_DIR   folder with your scripts and state (default: folder of this script/..)
#   NODE           node binary (default: `command -v node`); launchd has a minimal PATH,
#                  so set an absolute path there (nvm users: ~/.nvm/versions/node/<v>/bin/node)
#   LOG_DIR        default: $PIPELINE_DIR/logs
#   ROTATE_MAX_MB  default 50, ROTATE_KEEP default 10

set -u
PIPELINE_DIR="${PIPELINE_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
NODE="${NODE:-$(command -v node)}"
LOG_DIR="${LOG_DIR:-$PIPELINE_DIR/logs}"
LOG="$LOG_DIR/tick.log"
ROTATE_MAX_BYTES=$(( ${ROTATE_MAX_MB:-50} * 1024 * 1024 ))
ROTATE_KEEP="${ROTATE_KEEP:-10}"
ARCHIVE_DIR="$LOG_DIR/archive"
FAILED=0

mkdir -p "$LOG_DIR"
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

file_size() { stat -f%z "$1" 2>/dev/null || stat -c%s "$1" 2>/dev/null || echo 0; }

rotate_log() {
  local file="$1" size base dest
  [ -f "$file" ] || return 0
  size=$(file_size "$file")
  [ "$size" -gt "$ROTATE_MAX_BYTES" ] || return 0
  mkdir -p "$ARCHIVE_DIR"
  base=$(basename "$file" .log)
  dest="$ARCHIVE_DIR/$base.$(date -u +%Y%m%dT%H%M%SZ).log"
  mv "$file" "$dest" || return 1
  nice -n 19 gzip -f "$dest" || return 1
  ls -1t "$ARCHIVE_DIR/$base".*.log.gz 2>/dev/null | tail -n +$((ROTATE_KEEP + 1)) | while read -r old; do rm -f "$old"; done
}

for f in "$LOG_DIR"/*.log; do
  [ -e "$f" ] || continue
  rotate_log "$f" || echo "$(now) rotate failed: $f" >> "$LOG"
done

# run_step <name> <logfile> <command...>
run_step() {
  local name="$1" out="$2" rc
  shift 2
  "$@" >> "$out" 2>&1
  rc=$?
  if [ "$rc" -ne 0 ]; then
    FAILED=1
    echo "$(now) step $name failed exit=$rc" >> "$out"
    [ "$out" = "$LOG" ] || echo "$(now) step $name failed exit=$rc" >> "$LOG"
  fi
  return 0
}

SCRIPTS="$PIPELINE_DIR/scripts"
STATE="$PIPELINE_DIR/state"

# ---- STEPS: edit below ------------------------------------------------------
# 1. Inbox -> queue. --inbox must match the inbox "dir" in the plugin config.
run_step inbox_consumer "$LOG" "$NODE" "$SCRIPTS/inbox_consumer.mjs" \
  --inbox "$STATE/telegram-triggers/inbox/signals" --queue "$STATE/queue.json" --max-age-minutes 5
# 2. Your worker(s): read pending tasks from state/queue.json, do the work,
#    write results and enqueue reports with notify.mjs enqueue.
# run_step worker "$LOG_DIR/worker.log" "$NODE" "$SCRIPTS/my_worker.mjs"
# 3. Send queued reports (at most 5 per tick to respect Telegram rate limits).
run_step notify "$LOG" "$NODE" "$SCRIPTS/notify.mjs" flush --outbox "$STATE/outbox" --max 5
# -----------------------------------------------------------------------------

exit $FAILED
