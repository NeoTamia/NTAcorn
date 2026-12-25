# Pinned by digest so that the build is reproducible (same image as docker/Dockerfile).
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d
WORKDIR /app
COPY server.ts ./
ENV PORT=3000
EXPOSE 3000
USER bun
CMD ["bun", "server.ts"]
