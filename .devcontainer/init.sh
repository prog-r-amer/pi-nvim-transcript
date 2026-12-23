#!/bin/sh
set -eu
cd "$(dirname "$0")"
echo "PROJECT_NAME=$1" > .env
