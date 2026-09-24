FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium chromium-sandbox ffmpeg xvfb pulseaudio dbus-x11 tini fonts-liberation fonts-noto-core ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY services/meeting-recorder/package*.json ./
RUN npm ci --omit=dev
COPY public/brand/wiss-meeting-cover-video.png /app/cover.png
RUN ffmpeg -v error -loop 1 -i /app/cover.png -t 1 -r 1 -vf scale=1280:720 -pix_fmt yuv420p /app/cover.y4m \
    && mkdir -p /data /tmp/runtime-node /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
    && chown node:node /data /tmp/runtime-node
COPY services/meeting-recorder/*.mjs ./
COPY services/meeting-recorder/tests ./tests
COPY --chmod=755 services/meeting-recorder/entrypoint.sh ./entrypoint.sh
ENV DISPLAY=:99 XDG_RUNTIME_DIR=/tmp/runtime-node CHROMIUM_PATH=/usr/bin/chromium
USER node
EXPOSE 3001
ENTRYPOINT ["/usr/bin/tini", "--", "/app/entrypoint.sh"]
CMD ["node", "server.mjs"]
