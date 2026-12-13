# yt-dlp plugin that turns a yt-dlp process into a warm spare for ytdlp-connector (see spare.go).
#
# The connector starts `yt-dlp --ignore-config --no-plugin-dirs --plugin-dirs <dir>` with
# YTDLP_CONNECTOR_SPARE=1, so the spare loads this plugin and none of the user's: their config,
# read later by the job, decides about those. yt-dlp imports this module while loading plugins,
# after its own imports and option parsing, which is the only hook that also runs inside the
# PyInstaller builds. The module then:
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

# The connector's options for a spare, followed by the plugin directory. A wrapper script set as
# the yt-dlp path may add its own options around them; the job's arguments replace exactly these four.
_SPARE_OPTIONS = ['--ignore-config', '--no-plugin-dirs', '--plugin-dirs']


def _spare_options_at(argv):
    found = [i for i in range(1, len(argv) - 3) if argv[i:i + 3] == _SPARE_OPTIONS]
    return found[0] if len(found) == 1 else None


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
    at = _spare_options_at(sys.argv)
    if at is None:
        # Unsure where the job's arguments go: the connector then starts yt-dlp directly.
        sys.stderr.write(f'yt-dlp spare: the connector options are not in {sys.argv[1:]!r} exactly once\n')
        os._exit(3)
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
    spare_args = sys.argv[1:]
    sys.argv = [*sys.argv[:at], *job['args'], *sys.argv[at + 4:]]
    # yt-dlp restarts itself from sys.orig_argv after an update; give it the job's arguments too.
    orig = getattr(sys, 'orig_argv', [])
    if orig[-len(spare_args):] == spare_args:
        sys.orig_argv = [*orig[:-len(spare_args)], *sys.argv[1:]]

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
