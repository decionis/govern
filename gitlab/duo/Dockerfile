# The Govern for GitLab flow image: GitLab's Duo workflow image, unchanged, plus a pinned Node and
# the flow's client. Built and pushed by .github/workflows/gitlab-duo.yml; pin it by digest.
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node

# Keep GitLab's supported sandbox (SRT) toolchain and execution defaults.
FROM registry.gitlab.com/gitlab-org/duo-workflow/default-docker-image/workflow-generic-image:v0.4.11@sha256:1cb2c2eaa6290c75c4ce176d90b1dce0eecb0487368e3ad5ec728cda2e73d7ac
COPY --from=node /usr/local/bin/node /opt/govern/bin/node
COPY gitlab/duo/govern-duo.mjs /opt/govern/govern-duo.mjs
COPY LICENSE NOTICE /opt/govern/
RUN /opt/govern/bin/node --version && /opt/govern/bin/node --check /opt/govern/govern-duo.mjs
LABEL org.opencontainers.image.source="https://github.com/decionis/govern" \
      org.opencontainers.image.description="Govern for GitLab: the Duo flow image" \
      org.opencontainers.image.licenses="Apache-2.0"
