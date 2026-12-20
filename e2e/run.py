# Drives the extension in headless Firefox or Chromium (E2E_BROWSER) against e2e/server.py and
# checks which step of extension/fallbacks.js each page downloads through. Run by e2e/run.sh.
import json
import os
import subprocess
import sys
import time

from selenium import webdriver

SITE = 'http://127.0.0.1:8000'
FIREFOX = os.environ.get('E2E_BROWSER', 'firefox') == 'firefox'
# page to open, seconds to leave it open first (to let its link expire), the step expected to
# succeed, the file it must download, the kinds of streams that file must hold, and what the
# connector log must say of how the step chose it (None: not checked). A page may move itself to another URL (pushState): the download is of the URL the
# tab shows then.
CASES = [
    ('/public', 0, 'plain', 'public', None, None),
    ('/markup', 0, 'page', 'markup', None, None),
    ('/player', 0, 'captured', 'b.mp4', None, None),
    ('/ad', 0, 'captured', 'b.mp4', None, None),
    ('/spa', 0, 'captured', 'b.mp4', None, None),
    # extension/hook.js saw the player append the files.
    ('/dash', 0, 'captured', 'v.mp4', 'video,audio', 'with the sound from http://127.0.0.1:8000/media/s.mp4?... (as the player appended them;'),
    ('/fresh', 12, 'fresh', 'c.mp4', None, None),
]

if FIREFOX:
    from selenium.webdriver.firefox.options import Options
    from selenium.webdriver.firefox.service import Service

    ext_id, ext_uuid = 'ytdlp-downloader@example.com', '6d0c3f5e-1b9a-4c2e-9f4e-2a1b3c4d5e6f'
    opts = Options()
    opts.add_argument('-headless')
    opts.set_preference('extensions.webextensions.uuids', json.dumps({ext_id: ext_uuid}))
    # System access lets the chrome context below open an extension page.
    driver = webdriver.Firefox(options=opts, service=Service(service_args=['--allow-system-access']))
    driver.install_addon('/src/extension', temporary=True)
    popup = f'moz-extension://{ext_uuid}/popup/popup.html'
else:
    opts = webdriver.ChromeOptions()
    opts.add_argument('--headless=new')
    opts.add_argument('--load-extension=/tmp/chromium-ext')
    opts.add_argument('--user-data-dir=/tmp/chromium-profile')
    opts.add_argument('--disable-features=DisableLoadExtensionCommandLineSwitch')
    driver = webdriver.Chrome(options=opts)
    popup = 'chrome-extension://pppkojhiibifapofajmalniikgomljnm/popup/popup.html'
driver.set_script_timeout(30)

site_tab = driver.current_window_handle
driver.get(SITE + '/login')
if FIREFOX:
    # WebDriver may not navigate to extension pages; the browser's own UI code may open one.
    with driver.context(driver.CONTEXT_CHROME):
        driver.execute_script(
            'gBrowser.addTab(arguments[0], {triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal()});',
            popup,
        )
    time.sleep(2)
    control_tab = next(h for h in driver.window_handles if h != site_tab)
else:
    time.sleep(2)  # the service worker starts
    driver.switch_to.new_window('tab')
    control_tab = driver.current_window_handle
    driver.get(popup)
    time.sleep(1)


def ext(script, *args):
    """Runs script in the extension page, with the WebExtension API as `api`."""
    driver.switch_to.window(control_tab)
    return driver.execute_async_script(
        'const done = arguments[arguments.length - 1]; const api = globalThis.browser || chrome;'
        f'(async () => {{ {script} }})(...arguments).then(done, (e) => done("error: " + e));',
        *args,
    )


def leftovers():
    """Hidden tabs (Firefox) or extra windows (Chromium) a hidden load left open."""
    if FIREFOX:
        return ext('return (await api.tabs.query({ hidden: true })).length;')
    return ext('return (await api.windows.getAll()).length - 1;')


failures = []
def streams(path):
    """The kinds of streams a downloaded file holds, such as 'video,audio'."""
    out = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', path],
                         capture_output=True, text=True)
    return ','.join(sorted(out.stdout.split(), reverse=True))


def logged(download_id):
    """What the connector log says of a download."""
    with open(os.path.expanduser('~/ytdlp_connector.log')) as f:
        return ''.join(line for line in f if f'Download {download_id}' in line)


for path, linger, expected, expected_file, expected_streams, expected_how in CASES:
    driver.switch_to.window(site_tab)
    driver.get(SITE + path)
    time.sleep(2 + linger)
    url = driver.current_url
    started = ext(
        '''const [url] = arguments;
        const tab = (await api.tabs.query({})).find((t) => t.url === url); // patterns take no port
        return api.runtime.sendMessage({ type: "download", url, preset: "best", tabId: tab.id,
                                         cookieStoreId: tab.cookieStoreId });''',
        url,
    )
    print(f'{path}: started {started}', flush=True)
    deadline = time.time() + 90
    item = None
    while time.time() < deadline:
        downloads = ext('return (await api.runtime.sendMessage({ type: "get-state" })).state.downloads;')
        item = next((d for d in downloads if d['url'] == url), None)
        if item and item['status'] in ('complete', 'error', 'cancelled'):
            break
        time.sleep(0.5)
    left = leftovers()
    summary = {k: item.get(k) for k in ('status', 'method', 'title', 'filepath', 'error')} if item else None
    print(f'{path}: {summary}; left open: {left}', flush=True)
    got_streams = streams(item['filepath']) if expected_streams and item and item.get('filepath') else None
    if got_streams is not None:
        print(f'{path}: streams {got_streams}', flush=True)
    how_ok = not expected_how or (item and expected_how in logged(item['id']))
    if not how_ok:
        print(f'{path}: the log doesn\'t say "{expected_how}"', flush=True)
    if (not item or item['status'] != 'complete' or item.get('method') != expected or left or not how_ok
            or expected_file not in (item.get('filepath') or '') or got_streams != expected_streams):
        failures.append(path)

driver.quit()
print('FAILED: ' + ', '.join(failures) if failures else 'ALL PASSED', flush=True)
sys.exit(1 if failures else 0)
