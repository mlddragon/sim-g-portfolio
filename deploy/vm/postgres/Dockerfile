# SIM-G PostgreSQL image for the e2-micro VM (design sections 6 and 8): the
# pinned upstream image plus `age` for backup encryption and the two job
# users that peer authentication maps to database roles. Built and scanned in
# CI, promoted by digest like the gateway image.
FROM postgres:17.11-alpine@sha256:e5d2edd28b1f8d40a0a6c0c9cdc545b19b56a0d5d88f94bc11a97d970d4700d0
# The server always starts as postgres (uid 70), so the entrypoint never needs
# gosu to drop privileges; removing it also removes its outdated Go runtime.
# Alpine's security updates are applied at build time, as the ingress and
# gateway images apply theirs (the upstream image lagged a krb5 fix, CI image
# scan 2026-11-12); the image is built once and promoted by digest.
RUN rm -f /usr/local/bin/gosu \
  && apk upgrade --no-cache \
  && apk add --no-cache age=1.3.2-r1 \
  && addgroup -S -g 9001 sim_g_backup \
  && adduser -S -D -H -u 9001 -G sim_g_backup sim_g_backup \
  && addgroup -S -g 9002 sim_g_migrator \
  && adduser -S -D -H -u 9002 -G sim_g_migrator sim_g_migrator
COPY pg_hba.conf pg_ident.conf grant-runtime.sql bootstrap-roles.sql /etc/sim-g/
# Safe by default, without relying on run-time flags: initdb never writes a
# trust rule, and the server has no TCP listener and uses the shipped rules.
ENV POSTGRES_INITDB_ARGS="--auth-local=peer --auth-host=reject"
CMD ["postgres", "-c", "listen_addresses=", "-c", "hba_file=/etc/sim-g/pg_hba.conf", "-c", "ident_file=/etc/sim-g/pg_ident.conf"]
# A no-role default user: a container started without --user cannot peer as
# the superuser. The server runs with --user 70:70; jobs pass 9001 or 9002.
USER 65534:65534
