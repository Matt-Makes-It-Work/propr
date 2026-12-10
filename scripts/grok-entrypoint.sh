#!/bin/bash
set -eu
if [ "$(/usr/bin/id -u)" = 0 ]; then
    export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    store=/home/node/.grok
    user=node
    if [ "${PROPR_GROK_STAGED_CREDENTIALS:-}" = 1 ]; then
        mkdir -p "$store"
        chown -h node:node "$store"
        for file in "$store/auth.json" "$store/config.toml"; do
            if [ -f "$file" ]; then chown -h node:node "$file"; fi
        done
    elif [ ! -d "$store" ]; then
        install -d -o node -g node "$store"
    elif [ "${1:-}" = grok ] && [ "${2:-}" = login ]; then
        owner=$(stat -c '%u:%g' "$store")
        if [ "${owner%%:*}" != 0 ]; then user=$owner; fi
    fi
    command_status=0
    gosu "$user" env HOME=/home/node "$@" || command_status=$?
    . /opt/propr/privileged-post-task.sh
    exit "$command_status"
fi
exec "$@"
