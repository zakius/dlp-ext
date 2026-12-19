# yt-dlp plugin that serves the browser's copy of the download's page (see page.go).
#
# Many sites put signed media URLs straight into their markup, so the copy the browser got with
# its own cookies holds everything yt-dlp needs, without handing it any cookies. The connector
# writes this module and page.json into a directory of their own for one job and passes
# `--plugin-dirs <dir>`. Whenever an extractor (site-specific or generic) asks for that page,
# it gets the browser's copy. Every other request, such as an API call or the media itself,
# goes out as usual.
import io
import json
import os
import urllib.parse

from yt_dlp.extractor.common import InfoExtractor
from yt_dlp.networking import Request, Response
from yt_dlp.utils import update_url_query


def _page_key(url):
    # The fragment never reaches the server, so it can't change the page.
    return urllib.parse.urldefrag(url)[0]


with open(os.path.join(os.path.dirname(__file__), 'page.json'), encoding='utf-8') as f:
    _page = json.load(f)
# yt-dlp takes a response from another URL for a redirect and asks for that URL next, so the copy
# answers for both.
_page_urls = {_page_key(_page['url']), _page_key(_page['finalUrl'])}
_page_body = _page['html'].encode('utf-8')
_stock_request_webpage = InfoExtractor._request_webpage


def _request_webpage(self, url_or_request, *args, data=None, query=None, **kwargs):
    if isinstance(url_or_request, Request):
        url, method, body = url_or_request.url, url_or_request.method, url_or_request.data
    else:
        url, method, body = url_or_request, 'GET', None
    if query:
        url = update_url_query(url, query)
    if data is None and body is None and method == 'GET' and _page_key(url) in _page_urls:
        self.to_screen('Using the page as the browser loaded it')
        headers = {'Content-Type': 'text/html; charset=utf-8'}
        # The URL the browser ended up at, so links in the page resolve as they did there.
        return Response(io.BytesIO(_page_body), _page['finalUrl'], headers, status=200)
    return _stock_request_webpage(self, url_or_request, *args, data=data, query=query, **kwargs)


InfoExtractor._request_webpage = _request_webpage
