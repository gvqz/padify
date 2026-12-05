#!/usr/bin/env bash
# Smoke test for the free-music endpoints added to the Padify API.
# Runs against a fresh local sqlite DB (server/local-music-smoke.db).
set -euo pipefail
cd "$(dirname "$0")/.."

DB=server/local-music-smoke.db
rm -f "$DB"

PORT=3199
TURSO_DATABASE_URL="file:$DB" PORT=$PORT bun server/index.ts &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null || true; rm -f "$DB"' EXIT

for i in $(seq 1 40); do
  if curl -s "http://localhost:$PORT/api/music/capabilities" >/dev/null 2>&1; then break; fi
  sleep 0.25
done

echo "--- capabilities (search needs nothing; resolve needs yt-dlp on this host):"
curl -s "http://localhost:$PORT/api/music/capabilities"
echo

echo "--- search (catalog answers from iTunes with egress, falls back to"
echo "    yt-dlp when set, and 502s when neither can reach the network):"
curl -s -w '\nHTTP %{http_code}\n' "http://localhost:$PORT/api/music/search?q=lofi" | head -c 400
echo

echo "--- direct-search without yt-dlp (expect 503 + clear message):"
curl -s -w '\nHTTP %{http_code}\n' "http://localhost:$PORT/api/music/direct-search?q=lofi"
echo

echo "--- popular (Apple's RSS charts; chart cards with egress, 502 without):"
curl -s -w '\nHTTP %{http_code}\n' "http://localhost:$PORT/api/music/popular" | head -c 400
echo

echo "--- resolve (yt-dlp present: the real search runs; without it: 503; no match: 404):"
curl -s -w '\nHTTP %{http_code}\n' "http://localhost:$PORT/api/music/resolve?trackId=it:696886431&title=Around%20the%20World&artist=Daft%20Punk&durationMs=429000"
echo

echo "--- resolve with bad track id (expect 400):"
curl -s -w '\nHTTP %{http_code}\n' "http://localhost:$PORT/api/music/resolve?trackId=x&title=Around%20the%20World"
echo

echo "--- search with empty q (expect 400):"
curl -s -w '\nHTTP %{http_code}\n' "http://localhost:$PORT/api/music/search?q="
echo

echo "--- MUSIC_OFFLINE=1 boots (the deployment off switch; expect 503s + honest capabilities):"
OFFPORT=3201
TURSO_DATABASE_URL="file:$DB.offline" PORT=$OFFPORT MUSIC_OFFLINE=1 bun server/index.ts &
OFFPID=$!
for i in $(seq 1 40); do
  if curl -s "http://localhost:$OFFPORT/api/music/capabilities" >/dev/null 2>&1; then break; fi
  sleep 0.25
done
curl -s "http://localhost:$OFFPORT/api/music/capabilities"
echo
curl -s -o /dev/null -w 'offline search: HTTP %{http_code}\n' "http://localhost:$OFFPORT/api/music/search?q=lofi"
curl -s -o /dev/null -w 'offline popular: HTTP %{http_code}\n' "http://localhost:$OFFPORT/api/music/popular"
curl -s -o /dev/null -w 'offline resolve: HTTP %{http_code}\n' "http://localhost:$OFFPORT/api/music/resolve?trackId=it:696886431&title=x&artist=y"
kill $OFFPID 2>/dev/null || true
rm -f "$DB.offline"
echo

echo "--- legacy auth still works (signup):"
curl -s -X POST "http://localhost:$PORT/api/auth/signup" -H 'content-type: application/json' \
  -d '{"email":"music@example.com","password":"hunter22"}' | head -c 120
echo

echo "--- music_resolutions table exists:"
bun -e "
const { Database } = require('bun:sqlite');
const db = new Database('$DB', { readonly: true });
const row = db.query(\"select name from sqlite_master where type='table' and name='music_resolutions'\").get();
console.log(row ? 'table music_resolutions: OK' : 'MISSING music_resolutions');
"

echo "--- unknown /api/music route (expect 404):"
curl -s -w '\nHTTP %{http_code}\n' "http://localhost:$PORT/api/music/nope"
echo
echo "SMOKE OK"
