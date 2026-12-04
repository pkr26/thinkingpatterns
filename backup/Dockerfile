# Keep the server and backup clients on the same immutable upstream base.
FROM postgres:19-alpine@sha256:cac45fb483caee3668946088a1c0532db89d5285c28dbfeac889b4068296e06f AS database

USER root
# Install patched Alpine packages and use Alpine's privilege-drop helper in
# place of the separately bundled gosu binary. Fail the build if upstream
# changes how its entrypoint calls gosu.
RUN apk upgrade --no-cache \
    && apk add --no-cache su-exec \
    && test "$(grep -Fc 'exec gosu postgres "$BASH_SOURCE" "$@"' /usr/local/bin/docker-entrypoint.sh)" = 1 \
    && sed -i 's/exec gosu postgres /exec su-exec postgres /' /usr/local/bin/docker-entrypoint.sh \
    && ! grep -Fw gosu /usr/local/bin/docker-entrypoint.sh \
    && rm /usr/local/bin/gosu

FROM database AS backup

RUN apk add --no-cache openssl python3
COPY backup_mac.py /usr/local/bin/mindpattern-backup-mac
RUN chmod 0755 /usr/local/bin/mindpattern-backup-mac \
    && mkdir -p /backups \
    && chown postgres:postgres /backups
USER postgres
