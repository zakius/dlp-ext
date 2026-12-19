#!/bin/sh
# Runs e2e/run.py in the e2e image (e2e/Dockerfile), with the repo mounted at /src and
# `bun run build` already done. See e2e/README.md.
set -e
/src/dist/native/ytdlp_connector_linux_amd64 install
export PATH="/opt/venv/bin:$PATH"
if [ "$E2E_BROWSER" = chromium ]; then
	# dist may still hold older versions' zips.
	version=$(python3 -c 'import json; print(json.load(open("/src/extension/manifest.json"))["version"])')
	python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' \
		"/src/dist/yt-dlp_downloader-chromium-$version.zip" /tmp/chromium-ext
	# Chromium looks for native hosts in the profile it runs with (run.py's --user-data-dir).
	mkdir -p /tmp/chromium-profile/NativeMessagingHosts
	cp ~/.config/chromium/NativeMessagingHosts/ytdlp_connector.json /tmp/chromium-profile/NativeMessagingHosts/
fi
python3 /src/e2e/server.py > /tmp/site.log 2>&1 &
sleep 1
status=0
python /src/e2e/run.py || status=$?
echo "--- site log"
cat /tmp/site.log
echo "--- connector log"
tail -60 ~/ytdlp_connector.log 2>/dev/null || true
exit $status
