#!/bin/sh
# Image entrypoint: execs tini with the container command, pre-staging a root
# start that declares its run identity. As root with TORUS_RUN_UID and
# TORUS_RUN_GID both set, it appends a passwd entry for the uid under the name
# torus-run when none exists (home from HOME, else /tmp/torus-home) and drops
# to that uid via setpriv before tini, so tini stays PID 1. As root without
# the pair it execs tini as root unchanged — the caller owns the drop. Any
# other identity (the baked torus user, --user <n>) execs tini directly.

if [ "$(id -u)" = "0" ]; then
	if [ "${TORUS_RUN_UID+x}" = "x" ] || [ "${TORUS_RUN_GID+x}" = "x" ]; then
		if [ "${TORUS_RUN_UID+x}" != "x" ]; then
			echo "torus-entrypoint: TORUS_RUN_GID is set but TORUS_RUN_UID is missing — set both or neither" >&2
			exit 1
		fi
		if [ "${TORUS_RUN_GID+x}" != "x" ]; then
			echo "torus-entrypoint: TORUS_RUN_UID is set but TORUS_RUN_GID is missing — set both or neither" >&2
			exit 1
		fi
		# Match by uid field, not by name: torus-run is a name the baked torus
		# user never takes, so `id` resolves the entry by uid. Idempotent.
		if ! awk -F: -v uid="$TORUS_RUN_UID" '$3 == uid { found = 1; exit } END { if (!found) exit 1 }' /etc/passwd >/dev/null 2>&1; then
			home="${HOME:-/tmp/torus-home}"
			printf 'torus-run:x:%s:%s::%s:/bin/bash\n' "$TORUS_RUN_UID" "$TORUS_RUN_GID" "$home" >> /etc/passwd
		fi
		exec setpriv --reuid "$TORUS_RUN_UID" --regid "$TORUS_RUN_GID" --clear-groups tini -- "$@"
	fi
fi
exec tini -- "$@"
