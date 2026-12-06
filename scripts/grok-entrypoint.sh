#!/bin/sh
set -eu
if [ "$(/usr/bin/id -u)" = 0 ]; then
    export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    mkdir -p /home/node/.grok
    chown -h node:node /home/node/.grok
    for file in /home/node/.grok/auth.json /home/node/.grok/config.toml; do
        if [ -f "$file" ]; then chown -h node:node "$file"; fi
    done
    exec gosu node env HOME=/home/node "$@"
fi
exec "$@"
