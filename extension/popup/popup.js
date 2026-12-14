if (typeof globalThis.browser === 'undefined') {
    globalThis.browser = globalThis.chrome;
}

import { loadTranslations, t } from './i18n.js';

const RELEASES_BASE_URL = 'https://github.com/zakius/dlp-ext/releases/latest/download';

const bannerEl = document.getElementById('banner');
const versionTagEl = document.getElementById('version-tag');
const presetsEl = document.getElementById('presets');
const downloadBtn = document.getElementById('download-btn');
const playlistBtn = document.getElementById('playlist-btn');
const downloadsListEl = document.getElementById('downloads-list');
const updateToastEl = document.getElementById('update-toast');
const clearBtn = document.getElementById('clear-btn');
const updateBtn = document.getElementById('update-btn');
const diagBtn = document.getElementById('diag-btn');
const optionsBtn = document.getElementById('options-btn');

let selectedPreset = 'best';
let currentTabUrl = '';
let currentTabCookieStoreId = '';
let currentTabId;
let toastTimer = null;
let platformInfo = { os: 'linux', arch: 'x86-64' };
let currentSettings = {};
const shownExistsToasts = new Set();
let translationsReady = false;
let pendingState = null;

function getConnectorDownloadInfo() {
    const os = platformInfo?.os || 'linux';
    const arch = platformInfo?.arch || 'x86-64';
    const isArm = arch === 'arm64' || arch === 'aarch64' || arch === 'arm';

    let asset = 'ytdlp_connector_linux_amd64';
    let label = 'Linux x64';
    let cmd = `chmod +x ${asset} && ./${asset}`;

    if (os === 'win') {
        asset = 'ytdlp_connector_windows_amd64.exe';
        label = 'Windows x64';
        cmd = `.\\${asset}`;
    } else if (os === 'mac') {
        asset = isArm ? 'ytdlp_connector_macos_arm64' : 'ytdlp_connector_macos_amd64';
        label = isArm ? 'macOS Apple Silicon' : 'macOS Intel';
        cmd = `chmod +x ${asset} && ./${asset}`;
    } else if (os === 'linux') {
        asset = isArm ? 'ytdlp_connector_linux_arm64' : 'ytdlp_connector_linux_amd64';
        label = isArm ? 'Linux ARM64' : 'Linux x64';
        cmd = `chmod +x ${asset} && ./${asset}`;
    }

    return {
        asset,
        label,
        url: `${RELEASES_BASE_URL}/${asset}`,
        cmd,
    };
}

function showToast(message) {
    if (toastTimer) clearTimeout(toastTimer);
    updateToastEl.textContent = message;
    updateToastEl.hidden = false;
    toastTimer = setTimeout(() => {
        updateToastEl.hidden = true;
    }, 4000);
}

function setActivePreset(preset) {
    selectedPreset = preset;
    presetsEl.querySelectorAll('.preset-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.preset === preset);
    });
}

function setBanner(level, text, actionLabel = null, onAction = null, busy = false, progress = null) {
    bannerEl.className = `banner ${level}`;
    bannerEl.textContent = '';

    const msg = document.createElement('div');
    msg.textContent = text;
    bannerEl.appendChild(msg);

    if (busy && progress) {
        const pText = document.createElement('div');
        pText.className = 'banner-code';
        if (progress.stage === 'downloading' && progress.tool) {
            pText.textContent = t('stageDownloading', {
                tool: progress.tool,
                percent: Math.round(progress.percent || 0),
            });
        } else if (progress.stage === 'extracting' && progress.tool) {
            pText.textContent = t('stageExtracting', { tool: progress.tool });
        } else if (progress.message) {
            pText.textContent = progress.message;
        }
        if (pText.textContent) {
            bannerEl.appendChild(pText);
        }
        const track = document.createElement('div');
        track.className = 'progress-track';
        const fill = document.createElement('div');
        fill.className = 'progress-fill';
        fill.style.width = `${Math.max(2, Math.min(100, progress.percent || 0))}%`;
        track.appendChild(fill);
        bannerEl.appendChild(track);
    }

    if (actionLabel && onAction) {
        const btn = document.createElement('button');
        btn.className = 'banner-btn';
        btn.textContent = actionLabel;
        btn.disabled = busy;
        btn.addEventListener('click', onAction);
        bannerEl.appendChild(btn);
    }

    bannerEl.hidden = false;
}

function renderMissingConnectorBanner() {
    const info = getConnectorDownloadInfo();
    bannerEl.className = 'banner error';
    bannerEl.textContent = '';

    const msg = document.createElement('div');
    msg.textContent = t('connectorMissing');
    bannerEl.appendChild(msg);

    const code = document.createElement('div');
    code.className = 'banner-code';
    code.textContent = info.cmd;
    bannerEl.appendChild(code);

    const actions = document.createElement('div');
    actions.className = 'banner-actions';

    const dlBtn = document.createElement('button');
    dlBtn.className = 'banner-btn';
    dlBtn.textContent = t('downloadConnectorBtn', { platform: info.label });
    dlBtn.addEventListener('click', () => {
        browser.tabs.create({ url: info.url });
    });
    actions.appendChild(dlBtn);

    const copyBtn = document.createElement('button');
    copyBtn.className = 'banner-btn';
    copyBtn.textContent = t('copyInstallCmdBtn');
    copyBtn.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(info.cmd);
            showToast(t('installCmdCopied'));
        } catch {
            // ignore
        }
    });
    actions.appendChild(copyBtn);

    bannerEl.appendChild(actions);
    bannerEl.hidden = false;
}

function renderBanner(state) {
    if (state.connectionError) {
        renderMissingConnectorBanner();
        return;
    }

    if (state.connectorOutdated && state.connectorInfo) {
        setBanner(
            'error',
            t('connectorOutdated', {
                current: state.connectorInfo.version,
                required: state.minConnectorVersion,
            }),
            state.busyAction === 'self-update' ? t('updatingConnector') : t('updateConnectorBtn'),
            () => browser.runtime.sendMessage({ type: 'self-update' }),
            state.busyAction === 'self-update',
            state.busyProgress
        );
        return;
    }

    if (state.connectorUpdate?.available) {
        setBanner(
            'warn',
            t('connectorUpdateAvailable', {
                latest: state.connectorUpdate.latestVersion,
                current: state.connectorUpdate.currentVersion,
            }),
            state.busyAction === 'self-update' ? t('updatingConnector') : t('updateConnectorBtn'),
            () => browser.runtime.sendMessage({ type: 'self-update' }),
            state.busyAction === 'self-update',
            state.busyProgress
        );
        return;
    }

    if (state.extensionUpdate?.available) {
        const isChromium = browser.runtime.getURL('').startsWith('chrome-extension://');
        // Firefox handles extension updates natively via updates.json (about:addons);
        // opening a raw .xpi download link from GitHub only saves the file without installing it.
        if (isChromium) {
            const hasExtDir = Boolean(currentSettings?.chromiumExtDir?.trim());
            const dlUrl = state.extensionUpdate.chromiumZipUrl || state.extensionUpdate.releaseUrl;

            if (hasExtDir) {
                setBanner(
                    'warn',
                    t('extensionUpdateAvailable', {
                        latest: state.extensionUpdate.latestVersion,
                        current: state.extensionUpdate.currentVersion,
                    }),
                    state.busyAction === 'ext-update' ? t('updatingExtension') : t('updateExtensionBtn'),
                    () => browser.runtime.sendMessage({ type: 'update-chromium-ext' }),
                    state.busyAction === 'ext-update',
                    state.busyProgress
                );
                return;
            }
            if (dlUrl) {
                setBanner(
                    'warn',
                    t('extensionUpdateAvailable', {
                        latest: state.extensionUpdate.latestVersion,
                        current: state.extensionUpdate.currentVersion,
                    }),
                    t('downloadExtensionBtn'),
                    () => browser.tabs.create({ url: dlUrl })
                );
                return;
            }
        }
    }

    const tools = state.connectorInfo?.tools;
    if (tools && !tools.ytdlp?.found) {
        setBanner(
            'error',
            t('ytdlpMissing'),
            state.busyAction === 'setup-tools' ? t('installingTools') : t('installToolsBtn'),
            () => browser.runtime.sendMessage({ type: 'setup-tools' }),
            state.busyAction === 'setup-tools',
            state.busyProgress
        );
        return;
    }
    if (tools && !tools.jsRuntime?.found) {
        setBanner(
            'warn',
            t('jsRuntimeMissing'),
            state.busyAction === 'setup-tools' ? t('installingTools') : t('installToolsBtn'),
            () => browser.runtime.sendMessage({ type: 'setup-tools' }),
            state.busyAction === 'setup-tools',
            state.busyProgress
        );
        return;
    }

    bannerEl.hidden = true;
}

function createButton(label, className, onClick) {
    const btn = document.createElement('button');
    btn.className = className;
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
}

const PRESET_LABEL_KEYS = {
    best: 'presetBest',
    '1080p': 'preset1080p',
    audio: 'presetAudio',
    custom: 'presetCustom',
};

const YTDLP_ERROR_MAP = [
    ['Unsupported URL', 'err_unsupportedUrl'],
    ['Video unavailable', 'err_videoUnavailable'],
    ['Private video', 'err_privateVideo'],
    ['Sign in to confirm your age', 'err_ageRestricted'],
    ['This video is not available', 'err_unavailableInCountry'],
    ['Unable to download webpage', 'err_webpageDownloadError'],
    ['No video formats found', 'err_noVideoFormats'],
    ['Live stream', 'err_liveStream'],
];

function formatDownloadError(item) {
    if (item.errorCode) {
        const key = `err_${item.errorCode}`;
        const translated = t(key);
        if (translated !== key) return translated;
    }
    const raw = item.error || '';
    for (const [needle, key] of YTDLP_ERROR_MAP) {
        if (raw.includes(needle)) {
            return t(key);
        }
    }
    return raw;
}

// How a download got past yt-dlp failing on its own (background.js runFallbacks).
const FALLBACK_LABEL_KEYS = {
    page: { trying: 'tryingPage', via: 'viaPage' },
    captured: { trying: 'tryingCaptured', via: 'viaCaptured' },
    fresh: { trying: 'tryingFresh', via: 'viaFresh' },
};

function renderDownloads(downloads) {
    downloadsListEl.textContent = '';

    if (!downloads || downloads.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = t('emptyList');
        downloadsListEl.appendChild(empty);
        return;
    }

    for (const item of downloads) {
        const card = document.createElement('div');
        card.className = 'dl-item';

        const title = document.createElement('div');
        title.className = 'dl-title';
        title.textContent = item.title || item.url;
        title.title = item.title ? `${item.title}\n${item.url}` : item.url;
        card.appendChild(title);

        const meta = document.createElement('div');
        meta.className = 'dl-meta';

        const left = document.createElement('span');
        const fallback = FALLBACK_LABEL_KEYS[item.method];
        if (item.status === 'starting') {
            left.textContent = t(fallback ? fallback.trying : 'statusStarting');
        } else if (item.status === 'downloading') {
            const pct = Math.round(item.percent || 0);
            left.textContent = `${t('statusDownloading')} ${pct}%`;
        } else if (item.status === 'processing') {
            left.textContent = t('statusProcessing');
        } else if (item.status === 'complete') {
            if (item.alreadyExists) {
                left.textContent = t('statusAlreadyExists');
                left.className = 'dl-status-exists';
            } else {
                left.textContent = t('statusComplete');
            }
        } else if (item.status === 'cancelled') {
            left.textContent = t('statusCancelled');
        } else {
            left.textContent = t('statusError');
        }

        const right = document.createElement('span');
        const parts = [];
        if (item.preset) {
            const pKey = PRESET_LABEL_KEYS[item.preset];
            parts.push(pKey ? t(pKey) : item.preset);
        }
        if (fallback && item.status !== 'starting' && item.status !== 'error') parts.push(t(fallback.via));
        if (item.status === 'downloading' && item.speed) parts.push(item.speed);
        if (item.status === 'downloading' && item.eta) parts.push(`${t('etaLabel')} ${item.eta}`);
        right.textContent = parts.join(' · ');

        meta.appendChild(left);
        meta.appendChild(right);
        card.appendChild(meta);

        const track = document.createElement('div');
        track.className = 'progress-track';
        const fill = document.createElement('div');
        fill.className = 'progress-fill';
        if (item.status === 'complete') {
            fill.classList.add(item.alreadyExists ? 'exists' : 'complete');
        }
        if (item.status === 'error') fill.classList.add('error');
        fill.style.width = `${Math.max(0, Math.min(100, item.percent || 0))}%`;
        track.appendChild(fill);
        card.appendChild(track);

        if (item.error && item.status === 'error') {
            const errEl = document.createElement('div');
            errEl.className = 'dl-error';
            errEl.textContent = formatDownloadError(item);
            card.appendChild(errEl);
        }

        const actions = document.createElement('div');
        actions.className = 'dl-actions';

        if (item.status === 'starting' || item.status === 'downloading' || item.status === 'processing') {
            actions.appendChild(
                createButton(t('cancel'), 'mini-btn danger', () => {
                    browser.runtime.sendMessage({ type: 'cancel', id: item.id });
                })
            );
        } else {
            if (item.status === 'complete') {
                actions.appendChild(
                    createButton(t('openFolder'), 'mini-btn', () => {
                        browser.runtime.sendMessage({ type: 'open-folder', path: item.filepath || '' });
                    })
                );
            }
            if (item.status === 'error' || item.status === 'cancelled') {
                if (item.status === 'error' && item.accessError && !item.usedCookies && currentSettings?.cookieMode !== 'never') {
                    actions.appendChild(
                        createButton(t('retryWithCookies'), 'mini-btn', async () => {
                            try {
                                const origin = new URL(item.url).origin + '/*';
                                const granted = await browser.permissions.request({
                                    permissions: ['cookies'],
                                    origins: [origin],
                                });
                                if (!granted) {
                                    showToast(t('cookiePermissionDenied'));
                                    return;
                                }
                            } catch {
                                // Some browsers may already grant or handle via optional_permissions
                            }
                            browser.runtime.sendMessage({ type: 'retry-with-cookies', id: item.id });
                        })
                    );
                }
                actions.appendChild(
                    createButton(t('retry'), 'mini-btn', () => {
                        browser.runtime.sendMessage({ type: 'retry', id: item.id });
                    })
                );
            }
            actions.appendChild(
                createButton(t('dismiss'), 'mini-btn', () => {
                    browser.runtime.sendMessage({ type: 'dismiss', id: item.id });
                })
            );
        }

        card.appendChild(actions);
        downloadsListEl.appendChild(card);
    }
}

function formatUpdateToast(updateStatus) {
    if (updateStatus.code === 'all_up_to_date') {
        return t('allUpToDate', { version: updateStatus.version || '' });
    }
    if (updateStatus.code) {
        const key = `updateCode_${updateStatus.code}`;
        const translated = t(key, {
            version: updateStatus.version || '',
            message: updateStatus.message || '',
        });
        if (translated !== key) return translated;
    }
    return updateStatus.message;
}

function renderVersionTag(state) {
    const extVer = browser.runtime.getManifest?.()?.version || '';
    const connVer = state.connectorInfo?.version || '';
    if (!extVer) return;
    if (connVer && connVer !== extVer) {
        versionTagEl.textContent = `v${extVer} / ${connVer}`;
    } else {
        versionTagEl.textContent = `v${extVer}`;
    }
}

function renderState(state) {
    renderVersionTag(state);
    renderBanner(state);
    renderDownloads(state.downloads);
    if (state.downloads) {
        for (const d of state.downloads) {
            if (
                d.status === 'complete' &&
                d.alreadyExists &&
                d.completedAt &&
                Date.now() - d.completedAt < 8000 &&
                !shownExistsToasts.has(d.id)
            ) {
                shownExistsToasts.add(d.id);
                showToast(`${t('statusAlreadyExists')}: ${d.title || d.url}`);
                break;
            }
        }
    }
    if (state.updateStatus && Date.now() - state.updateStatus.at < 8000) {
        showToast(formatUpdateToast(state.updateStatus));
    }
}

presetsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.preset-btn');
    if (!btn) return;
    setActivePreset(btn.dataset.preset);
});

async function triggerDownload(playlist = false) {
    if (!currentTabUrl) {
        showToast(t('unsupportedPage'));
        return;
    }
    const res = await browser.runtime.sendMessage({
        type: 'download',
        url: currentTabUrl,
        preset: selectedPreset,
        playlist,
        cookieStoreId: currentTabCookieStoreId,
        tabId: currentTabId,
    });
    if (res?.duplicate) {
        showToast(t('alreadyDownloading'));
    } else if (res && !res.ok && res.error) {
        showToast(res.error);
    }
}

downloadBtn.addEventListener('click', () => triggerDownload(false));
playlistBtn.addEventListener('click', () => triggerDownload(true));

clearBtn.addEventListener('click', () => {
    browser.runtime.sendMessage({ type: 'clear-history' });
});

updateBtn.addEventListener('click', () => {
    showToast(t('checkingUpdates'));
    browser.runtime.sendMessage({ type: 'check-update', force: true });
});

diagBtn.addEventListener('click', async () => {
    const res = await browser.runtime.sendMessage({ type: 'get-diagnostics' });
    const text = res?.error
        ? `Diagnostics error: ${res.error}`
        : `${res.report}\n--- Recent Log ---\n${res.logTail}`;
    try {
        await navigator.clipboard.writeText(text);
        showToast(t('diagnosticsCopied'));
    } catch {
        showToast(text.slice(0, 120));
    }
});

optionsBtn.addEventListener('click', () => {
    browser.runtime.openOptionsPage();
});

browser.runtime.onMessage.addListener((message) => {
    if (message.type === 'state-update' && message.state) {
        if (!translationsReady) {
            pendingState = message.state;
        } else {
            renderState(message.state);
        }
    }
});

function looksLikePlaylistUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        return u.searchParams.has('list') || u.pathname.includes('/playlist');
    } catch {
        return false;
    }
}

async function init() {
    await loadTranslations();
    translationsReady = true;

    try {
        platformInfo = await browser.runtime.getPlatformInfo();
    } catch {
        // fallback to defaults
    }

    try {
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        const url = tabs[0]?.url || '';
        currentTabCookieStoreId = tabs[0]?.cookieStoreId || '';
        currentTabId = tabs[0]?.id;
        if (url.startsWith('http://') || url.startsWith('https://')) {
            currentTabUrl = url;
            downloadBtn.disabled = false;
            playlistBtn.hidden = !looksLikePlaylistUrl(url);
        } else {
            currentTabUrl = '';
            downloadBtn.disabled = true;
            playlistBtn.hidden = true;
            downloadBtn.title = t('unsupportedPage');
        }
    } catch {
        downloadBtn.disabled = true;
        playlistBtn.hidden = true;
    }

    const res = await browser.runtime.sendMessage({ type: 'get-state' });
    if (res?.settings) {
        currentSettings = res.settings;
        if (res.settings.defaultPreset) {
            setActivePreset(res.settings.defaultPreset);
        }
    }
    const initialState = pendingState || res?.state;
    pendingState = null;
    if (initialState) {
        renderState(initialState);
    }
}

init();
