# The application of the M5 acceptance (tests/m5/run.ts), on the same pinned Bun image as the sample
# app. The run builds it as an image for most criteria; criterion 6 builds it from the fake GitHub.
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d
WORKDIR /app
COPY server.ts ./
ENV PORT=3000
EXPOSE 3000
# A fresh named volume mounted on /data takes this ownership, so the bun user can write in it.
RUN mkdir /data && chown bun:bun /data
USER bun
CMD ["bun", "server.ts"]
