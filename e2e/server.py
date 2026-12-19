# A site for e2e/run.py: its pages need a login cookie, as the browser has and yt-dlp doesn't.
# Each page hands its media out a different way, for one step of extension/fallbacks.js.
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PAGES = {
    # Anyone may load it, so yt-dlp needs no help.
    '/public': ('Public clip', '<video controls src="/media/a.mp4?token=page-token"></video>', False),
    # The signed link is in the markup: the page step.
    '/markup': ('Markup clip', '<video controls src="/media/a.mp4?token=page-token"></video>', True),
    # A script builds the link and the server checks the Referer: the captured step. The login it
    # sends in a header of its own must not reach yt-dlp.
    '/player': ('Player clip', "<script>fetch('/media/' + 'b.mp4?sig=' + 'player-sig', {headers: {'X-Access': 'login'}})</script>", True),
    # An ad in a frame asks for a playlist before the page's player asks for the video.
    '/ad': ('Ad clip', "<iframe src='/adframe'></iframe>"
            "<script>setTimeout(() => fetch('/media/' + 'b.mp4?sig=' + 'player-sig'), 700)</script>", True),
    '/adframe': ('Ad', "<script>fetch('/media/ad.m3u8')</script>", False),
    # In-page navigation: a video plays, the URL changes, another plays. The download is the second.
    '/spa': ('Spa clip', "<script>fetch('/media/old.mp4?sig=old').then(() => {"
             " history.pushState(null, '', '/spa2'); setTimeout(() => fetch('/media/' + 'b.mp4?sig=' + 'player-sig'), 500); })</script>", True),
    # A script fetches a link that expires: the fresh step, once the tab's own link has expired.
    '/fresh': ('Fresh clip', "<script>fetch('/media/c.mp4?t=' + Date.now())</script>", True),
}
TOKEN_LIFETIME_S = 10


class Site(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlparse(self.path)
        query = parse_qs(url.query)
        logged_in = 'session=ok' in (self.headers.get('Cookie') or '')
        if url.path == '/login':
            self.send_response(200)
            self.send_header('Set-Cookie', 'session=ok; Path=/')
            self.send_header('Content-Type', 'text/html')
            self.end_headers()
            self.wfile.write(b'<title>Logged in</title>logged in')
        elif url.path in PAGES or url.path == '/spa2':
            title, body, needs_login = PAGES['/spa' if url.path == '/spa2' else url.path]
            if needs_login and not logged_in:
                return self.send_error(403, 'Log in first')
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.end_headers()
            self.wfile.write(f'<html><head><title>{title}</title></head><body>{body}</body></html>'.encode())
        elif url.path == '/media/a.mp4' and query.get('token') == ['page-token']:
            self.send_media()
        elif url.path == '/media/old.mp4' and query.get('sig') == ['old']:
            self.send_media()
        elif url.path == '/media/b.mp4' and query.get('sig') == ['player-sig'] \
                and (logged_in or (self.headers.get('Referer') == 'http://127.0.0.1:8000/'
                                   and not self.headers.get('X-Access'))):
            self.send_media()
        elif url.path == '/media/ad.m3u8':
            self.send_response(200)
            self.send_header('Content-Type', 'application/vnd.apple.mpegurl')
            self.end_headers()
            self.wfile.write(b'#EXTM3U\n#EXTINF:1,\nold.mp4?sig=old\n#EXT-X-ENDLIST\n')
        elif url.path == '/media/c.mp4' and abs(time.time() * 1000 - int(query.get('t', ['0'])[0])) < TOKEN_LIFETIME_S * 1000:
            self.send_media()
        else:
            self.send_error(403, 'Forbidden')

    def send_media(self):
        self.send_response(200)
        self.send_header('Content-Type', 'video/mp4')
        self.send_header('Content-Length', str(64 << 10))
        self.end_headers()
        self.wfile.write(bytes(64 << 10))

    def log_message(self, fmt, *args):
        print(f'site: {self.command} {self.path} -> {args[1] if len(args) > 1 else ""} '
              f'cookie={"session=ok" in (self.headers.get("Cookie") or "")} ua={(self.headers.get("User-Agent") or "")[:30]}',
              flush=True)


ThreadingHTTPServer(('127.0.0.1', 8000), Site).serve_forever()
