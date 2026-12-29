#!/bin/sh
# Fly.io mounts a new volume with the owner root. The app runs as the user node, so this script
# gives the folder to node first. `exec` keeps the app as process 1, so it receives SIGTERM.
set -e
if [ "$(id -u)" = "0" ]; then
  chown -R node:node /data
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
