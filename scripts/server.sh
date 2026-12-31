#!/usr/bin/env bash
# Puts a second Octopin on a server of your own: copies the source over, builds the image there and (re)starts the container.
# The library, data and snapshots live in ~/octopin on the server, one mount, so snapshots can be hard links.
# There is no sign-in, so OCTOPIN_IP must be an address that only you can reach, for example the server's Tailscale address.
#
#   OCTOPIN_SSH=user@server OCTOPIN_IP=<address> OCTOPIN_NAMES=<name>[,<name>] scripts/server.sh
set -euo pipefail
HOST=${OCTOPIN_SSH:?the server for ssh, for example user@server}
IP=${OCTOPIN_IP:?the private address of the server}
NAMES=${OCTOPIN_NAMES:?the names people open it with, for example homeserver}
cd "$(dirname "$0")/.."
rsync -az --delete --exclude node_modules --exclude dist --exclude release --exclude build --exclude .git --exclude rust/target ./ "$HOST:apps/octopin-src/"
ssh "$HOST" bash -s -- "$IP" "$NAMES" <<'REMOTE'
set -euo pipefail
IP=$1 NAMES=$2
mkdir -p ~/octopin/library ~/octopin/data ~/octopin/snapshots
cd ~/apps/octopin-src
docker build -q -t octopin:latest . >/dev/null
# Stopped first, so that a write in progress can finish.
docker stop -t 15 octopin >/dev/null 2>&1 || true
docker rm -f octopin >/dev/null 2>&1 || true
docker run -d --name octopin --restart unless-stopped --init --cap-drop ALL --security-opt no-new-privileges --shm-size 512m \
  --user "$(id -u):$(id -g)" -p "$IP:4860:4860" -p "$IP:4861:4861" \
  -e OCTOPIN_HOSTS="$NAMES,$IP" -e OCTOPIN_LIBRARY_LABEL="server: ~/octopin/library" \
  -e OCTOPIN_LIBRARY=/octopin/library -e OCTOPIN_DATA=/octopin/data -e OCTOPIN_SNAPSHOTS=/octopin/snapshots -e OCTOPIN_LINK_BASE="http://${NAMES%%,*}:4860" \
  -v "$HOME/octopin:/octopin" \
  octopin:latest >/dev/null
echo "Octopin is starting on http://$IP:4860"
REMOTE
