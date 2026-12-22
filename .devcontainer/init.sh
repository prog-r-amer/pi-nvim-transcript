#!/bin/sh
set -eu
cd "$(dirname "$0")"

# Override with CONTAINER_ENGINE=docker|podman if both are installed
engine="${CONTAINER_ENGINE:-}"
if [ -z "$engine" ]; then
  if ! command -v docker >/dev/null 2>&1 ||
     docker --version 2>/dev/null | grep -qi podman; then
    engine=podman
  else
    engine=docker
  fi
fi

userns=""
if [ "$engine" = podman ] &&
   [ "$(podman info --format '{{.Host.Security.Rootless}}')" = true ]; then
  userns="keep-id"
fi

{
  echo "PROJECT_NAME=$1"
  echo "USERNS_MODE=$userns"
} > .env
