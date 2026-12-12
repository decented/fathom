#!/usr/bin/env bash
# Starts the relay of the public-relays run (docs/m4-public-relays.md): strfry (NIP-01/09/42/77, no write policy, 1 MiB events) behind Caddy's internal CA on wss://localhost:47443.
# Containers fathom-12b-strfry and fathom-12b-caddy, network fathom-12b-net, volume fathom-12b-db; down.sh removes all four.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
docker network create fathom-12b-net >/dev/null
docker volume create fathom-12b-db >/dev/null
docker run -d --name fathom-12b-strfry --network fathom-12b-net -v "$here/strfry.conf:/etc/strfry.conf:ro" -v fathom-12b-db:/app/strfry-db dockurr/strfry >/dev/null
docker run -d --name fathom-12b-caddy --network fathom-12b-net -p 127.0.0.1:47443:443 -v "$here/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine >/dev/null
for _ in $(seq 1 30); do
  if curl -sk -m 2 -H 'Accept: application/nostr+json' https://localhost:47443/ | grep -q supported_nips; then echo "relay up on wss://localhost:47443"; exit 0; fi
  sleep 1
done
echo "relay did not come up" >&2; exit 1
