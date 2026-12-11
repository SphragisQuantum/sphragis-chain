#!/bin/sh
# Keeps a copy of the blocks and the faucet's wallet file, and deletes all but the newest 7.
# The node can keep running. Use it once a day from the server's scheduled jobs (cron):
#   save-copy.sh <blocks folder> <faucet wallet file> <folder for the copies>
set -eu
[ $# -eq 3 ] || { echo "Use: save-copy.sh <blocks folder> <faucet wallet file> <folder for the copies>"; exit 1; }
umask 077
mkdir -p "$3"
new="$3/sphragis-$(date -u +%Y-%m-%d-%H%M%S)"
mkdir "$new.part"
cp "$1/blocks.dat" "$new.part/blocks.dat"
cp "$2" "$new.part/faucet.json"
gzip "$new.part/blocks.dat"
mv "$new.part" "$new" # only finished copies get their real name
ls -d "$3"/sphragis-*[0-9] | sort -r | tail -n +8 | while IFS= read -r old; do rm -r "$old"; done
