# Use matching upstream builds so the compiled Prometheus plugin and Grafana
# agree on their plugin interfaces. The slim image omits the other bundles.
FROM grafana/grafana:nightly-ubuntu@sha256:b2065c3121c99886eceaa593b1cf4a1ef123c9d6882d2ab2922935865925c4cb AS bundles
FROM grafana/grafana:nightly-ubuntu-slim@sha256:0ac4751d8260cd1c47c49fa910a8f6bd3477b358826052143e30cd8f7c373122

COPY --from=bundles /usr/share/grafana/data/plugins-bundled/prometheus/ /usr/share/grafana/data/plugins-bundled/prometheus/
