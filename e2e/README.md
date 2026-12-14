# End-to-end test of the download fallbacks

`run.py` loads the built extension in headless Firefox or Chromium, logs in to a local test site (`server.py`), and downloads four pages through the real connector and yt-dlp. Each page needs a different step of `extension/fallbacks.js`, and the test checks that each download succeeds through the step it needs. The site log shows that no yt-dlp request carries the login cookie.

Run it from the repo root after `bun run build`:

```sh
docker build -t dlp-ext-e2e e2e
docker run --rm --shm-size 2g -v "$PWD:/src:ro" --entrypoint sh dlp-ext-e2e /src/e2e/run.sh
```

For Chromium, build with `--build-arg BASE=selenium/standalone-chromium:latest -t dlp-ext-e2e-chromium`, and run that image with `-e E2E_BROWSER=chromium`.
