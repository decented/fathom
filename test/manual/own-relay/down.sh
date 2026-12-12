#!/usr/bin/env bash
# Removes what up.sh made.
docker rm -f fathom-12b-caddy fathom-12b-strfry >/dev/null 2>&1 || true
docker network rm fathom-12b-net >/dev/null 2>&1 || true
docker volume rm fathom-12b-db >/dev/null 2>&1 || true
