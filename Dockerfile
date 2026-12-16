FROM node:20-trixie-slim
# The portal image doubles as the default runner environment for project
# update scripts, so it carries git, the docker CLI and compose, plus wget.
# The glibc base is kept for that runner environment; deployment update
# scripts and any host tooling they invoke expect glibc binaries.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        docker-cli \
        docker-compose \
        git \
        openssh-client \
        wget; \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && chmod -R a+rX node_modules
COPY server.js system-metrics.js component-metrics.js wallpaper-images.js index.html labels.json star.svg ./
# Release archives may be extracted with a restrictive umask. Keep the files
# readable when a deployment runs the container as a non-root UID.
RUN chmod 644 package*.json server.js system-metrics.js component-metrics.js wallpaper-images.js index.html labels.json star.svg
ENV PORT=80 DOCKER_SOCKET=/var/run/docker.sock DATA_DIR=/data
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "require('http').get('http://127.0.0.1/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
CMD ["node", "server.js"]
