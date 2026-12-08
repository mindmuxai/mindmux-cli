#!/bin/sh
# MindMux managed integration runtime v1
set -eu
base=$(CDPATH= cd -P -- "${0%/*}" && pwd -P)
release=$(CDPATH= cd -P -- "$base/current" && pwd -P)
case "$release" in "$base"/releases/*) ;; *) echo 'MindMux runtime is invalid. Run mmx update --refresh-integrations.' >&2; exit 1 ;; esac
exec "$release/node" "$release/package/bin/mmx.mjs" "$@"
