#!/usr/bin/env bash
# End-to-end smoke test against the docker compose stack:
# create a tenant and an endpoint, send events, wait until all are delivered.
set -euo pipefail

API=${API:-http://localhost:3000}
ADMIN_TOKEN=${ADMIN_TOKEN:-dev-admin-token-change-me}
N=${N:-20}

for _ in $(seq 1 60); do curl -fsS "$API/readyz" >/dev/null 2>&1 && break; sleep 1; done

TOKEN=$(curl -fsS -X POST "$API/admin/tenants" \
  -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"smoke"}' | jq -r .api_key.token)
auth=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')

curl -fsS -X POST "$API/v1/endpoints" "${auth[@]}" -d '{"url":"http://receiver:4000/hooks"}' >/dev/null

for i in $(seq 1 "$N"); do
  curl -fsS -X POST "$API/v1/events" "${auth[@]}" -H "idempotency-key: smoke-$i" \
    -d "{\"type\":\"order.created\",\"payload\":{\"order_id\":$i}}" >/dev/null
done
echo "sent $N events"

for _ in $(seq 1 90); do
  done_n=$(curl -fsS "$API/v1/deliveries?status=succeeded&limit=200" "${auth[@]}" | jq '.data | length')
  echo "delivered: $done_n/$N"
  [ "$done_n" -ge "$N" ] && { echo "smoke test passed"; exit 0; }
  sleep 2
done
echo "smoke test failed: not everything was delivered" >&2
curl -fsS "$API/v1/deliveries?limit=200" "${auth[@]}" | jq '.data[] | {status, attempts, last_error}' >&2
exit 1
