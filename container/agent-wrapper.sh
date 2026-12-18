#!/bin/sh
unset OPENROUTER_API_KEY
# SAFETY: drop to unprivileged agent so spawned agents cannot enter root-only /srv; fail instead of running as root if setpriv fails.
case "$HOME" in /root | "") HOME=/home/agent ;; esac
exec setpriv --reuid=agent --regid=agent --init-groups -- env HOME="$HOME" "$0.real" "$@"
