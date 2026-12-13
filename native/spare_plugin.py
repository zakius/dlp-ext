# yt-dlp plugin that turns a yt-dlp process into a warm spare for ytdlp-connector (see spare.go).
#
# The connector starts `yt-dlp --ignore-config --plugin-dirs <dir>` with YTDLP_CONNECTOR_SPARE=1.
# yt-dlp imports this module while loading plugins, after its own imports and option parsing,
# which is the only hook that also runs inside the PyInstaller builds. The module then:
#   1. warms the caches a first download fills (extractor URL regexes, generic extractor, ffmpeg version),
#   2. prints "YTDLP_SPARE|ready" and waits for one JSON line {"cwd": ..., "args": [...]} on stdin,
#   3. prints "YTDLP_SPARE|accept" and runs yt_dlp.main() on those args as a fresh process would.
# main() ends in SystemExit, which the plugin loader lets through, so each spare runs exactly one
# download and exits with its exit code: no yt-dlp state is ever shared between two downloads.
import importlib
import json
import os
import sys
import traceback


def _warm_up(ffmpeg_dir):
    from yt_dlp.extractor import gen_extractor_classes

    # Matching a URL no extractor claims compiles and caches every extractor's _VALID_URL regex.
    for ie in gen_extractor_classes():
        ie.suitable('http://127.0.0.1/')
    from yt_dlp.extractor.generic import GenericIE  # noqa: F401  (its module also imports the YouTube extractors)

    if ffmpeg_dir:
        from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor

        # Fills FFmpegPostProcessor's class-wide version cache for the --ffmpeg-location the job will pass.
        token = FFmpegPostProcessor._ffmpeg_location.set(ffmpeg_dir)
        try:
            FFmpegPostProcessor.get_versions()
        finally:
            FFmpegPostProcessor._ffmpeg_location.reset(token)


def _shorten_reads():
    # yt-dlp prints one progress line per read, and sizes reads to take about 1 s (up to 4 MiB),
    # so below ~4 MB/s the popup updated about once a second. Size them for 0.1 s instead,
    # keeping yt-dlp's small first reads, growth limits and 4 MiB ceiling. --no-resize-buffer still
    # turns resizing off.
    from yt_dlp.downloader.common import FileDownloader

    stock = FileDownloader.best_block_size
    FileDownloader.best_block_size = staticmethod(lambda elapsed_time, bytes_: stock(elapsed_time * 10, bytes_))


def _serve():
    ffmpeg_dir = os.environ.pop('YTDLP_CONNECTOR_FFMPEG_DIR', '')
    try:
        _warm_up(ffmpeg_dir)
    except Exception:
        pass  # A cache left cold only costs the job the time it would have cost anyway.
    try:
        _shorten_reads()
    except Exception:
        pass  # yt-dlp changed; progress keeps its stock cadence.

    sys.stdout.write('YTDLP_SPARE|ready\n')
    sys.stdout.flush()
    line = sys.stdin.buffer.readline()
    if not line:
        os._exit(0)  # The connector closed the pipe: it discarded this spare or exited.
    job = json.loads(line)

    # A fresh yt-dlp process gets /dev/null as stdin.
    devnull = os.open(os.devnull, os.O_RDONLY)
    os.dup2(devnull, 0)
    os.close(devnull)
    os.chdir(job['cwd'])
    # Forget the yt_dlp_plugins packages found through our --plugin-dirs, so the job's own plugin
    # loading searches the user's plugin directories as a fresh process would.
    importlib.invalidate_caches()
    sys.argv = [sys.argv[0], *job['args']]

    sys.stdout.write('YTDLP_SPARE|accept\n')
    sys.stdout.flush()
    import yt_dlp

    try:
        yt_dlp.main()
    except Exception:
        # Uncaught errors would otherwise reach the plugin loader, which reports and swallows them.
        traceback.print_exc()
        sys.exit(1)


if os.environ.pop('YTDLP_CONNECTOR_SPARE', None) == '1':
    _serve()
