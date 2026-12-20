# Headless Firefox with geckodriver; e2e/README.md says how to swap in Chromium.
ARG BASE=selenium/standalone-firefox:latest
FROM $BASE
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv ffmpeg && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir selenium yt-dlp
USER seluser
