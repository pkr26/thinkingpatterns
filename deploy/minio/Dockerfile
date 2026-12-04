# Development and CI storage fixture. Copy only the server from the upstream
# image so the test service does not ship the separate MinIO client binary.
FROM cgr.dev/chainguard/minio:latest@sha256:33c0bd052ced5ed23feb802e08c43dc241129ceeccec4182be87fdfb7cccfcf7 AS minio
FROM cgr.dev/chainguard/bash:latest@sha256:7bdd2786df879bb0e981ee3c6e8e85374d82bd1e49aae0b623ab3a145e2dec67

COPY --from=minio /usr/bin/minio /usr/bin/minio
RUN mkdir -p /data /home/nonroot && chown 65532:65532 /data /home/nonroot
ENV HOME=/home/nonroot
USER 65532:65532
ENTRYPOINT ["/usr/bin/minio"]
