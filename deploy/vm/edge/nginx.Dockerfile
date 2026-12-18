# The ingress image (VM design sections 2 and 4): the pinned upstream
# unprivileged nginx (uid 101), with security updates applied at build time,
# as the gateway image applies Debian's, so the CI scan of fixable HIGH and
# CRITICAL findings passes. CI builds and scans it; the deploy workflow builds
# it for linux/amd64 and pushes it by digest.
#
# The upstream image pins nginx and its modules to its own patch release, from
# nginx.org's signed Alpine repository (its key ships in the image), which
# Alpine's mirrors do not carry. The upstream image can lag an nginx security
# fix (CI image scan 2026-11-20: 1.30.6 had fixed CRITICAL findings), so the
# build re-pins them to the newest 1.30.x from that repository.
FROM nginxinc/nginx-unprivileged:1.30.6-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
USER root
RUN apk upgrade --no-cache \
 && apk add --no-cache --upgrade \
      --repository "https://nginx.org/packages/alpine/v$(cut -d. -f1,2 /etc/alpine-release)/main" \
      'nginx~1.30' 'nginx-module-geoip~1.30' 'nginx-module-image-filter~1.30' \
      'nginx-module-njs~1.30' 'nginx-module-xslt~1.30'
USER 101
