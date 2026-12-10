if (typeof globalThis.browser === 'undefined') {
    globalThis.browser = globalThis.chrome;
}

import { loadTranslations, t } from '../popup/i18n.js';

const ytdlpPathInput = document.getElementById('ytdlp-path');
const downloadDirInput = document.getElementById('download-dir');
const chromiumExtDirGroup = document.getElementById('chromium-ext-dir-group');
const chromiumExtDirInput = document.getElementById('chromium-ext-dir');
const uiLanguageSelect = document.getElementById('ui-language');
const defaultPresetSelect = document.getElementById('default-preset');
const cookieModeSelect = document.getElementById('cookie-mode');
const ytdlpArgsInput = document.getElementById('ytdlp-args');
const notificationsCheckbox = document.getElementById('notifications-enabled');
const autoUpdateCheckbox = document.getElementById('auto-update-ytdlp');
const statusElement = document.getElementById('status');
const form = document.getElementById('options-form');
const resetBtn = document.getElementById('reset-btn');
const doctorBtn = document.getElementById('doctor-btn');
const doctorOutput = document.getElementById('doctor-output');

const DEFAULTS = {
    ytdlpPath: 'yt-dlp',
    downloadDir: '',
    chromiumExtDir: '',
    uiLanguage: 'auto',
    defaultPreset: 'best',
    cookieMode: 'ask',
    ytdlpArgs: '',
    notificationsEnabled: true,
    autoUpdateYtdlp: true,
};

let statusTimer = null;

function showStatus(msg) {
    if (statusTimer) clearTimeout(statusTimer);
    statusElement.textContent = msg;
    statusElement.hidden = false;
    statusTimer = setTimeout(() => {
        statusElement.hidden = true;
    }, 3000);
}

async function loadOptions() {
    const result = await browser.storage.local.get(DEFAULTS);
    ytdlpPathInput.value = result.ytdlpPath;
    downloadDirInput.value = result.downloadDir;
    chromiumExtDirInput.value = result.chromiumExtDir || '';
    uiLanguageSelect.value = result.uiLanguage || 'auto';
    defaultPresetSelect.value = result.defaultPreset;
    cookieModeSelect.value = result.cookieMode || 'ask';
    ytdlpArgsInput.value = result.ytdlpArgs;
    notificationsCheckbox.checked = Boolean(result.notificationsEnabled);
    autoUpdateCheckbox.checked = Boolean(result.autoUpdateYtdlp);
}

async function saveOptions(e) {
    e.preventDefault();
    let cookieMode = cookieModeSelect.value || 'ask';
    if (cookieMode === 'auto') {
        try {
            const granted = await browser.permissions.request({
                permissions: ['cookies'],
                origins: ['http://*/*', 'https://*/*'],
            });
            if (!granted) {
                cookieMode = 'ask';
                cookieModeSelect.value = 'ask';
                showStatus(t('cookiePermissionDenied'));
            }
        } catch {
            // ignore if permissions API unavailable
        }
    }
    await browser.storage.local.set({
        ytdlpPath: ytdlpPathInput.value.trim() || 'yt-dlp',
        downloadDir: downloadDirInput.value.trim(),
        chromiumExtDir: chromiumExtDirInput.value.trim(),
        uiLanguage: uiLanguageSelect.value || 'auto',
        defaultPreset: defaultPresetSelect.value || 'best',
        cookieMode,
        ytdlpArgs: ytdlpArgsInput.value.trim(),
        notificationsEnabled: notificationsCheckbox.checked,
        autoUpdateYtdlp: autoUpdateCheckbox.checked,
    });
    await loadTranslations();
    showStatus(t('optionsSaved'));
}

async function resetOptions() {
    if (!confirm(t('resetConfirm'))) return;
    await browser.storage.local.set(DEFAULTS);
    await loadOptions();
    showStatus(t('optionsReset'));
}

doctorBtn.addEventListener('click', async () => {
    doctorOutput.hidden = false;
    doctorOutput.textContent = '...';
    const res = await browser.runtime.sendMessage({ type: 'get-diagnostics' });
    const text = res?.error
        ? `Error: ${res.error}`
        : `${res.report}\n--- Recent Log ---\n${res.logTail}`;
    doctorOutput.textContent = text;
    try {
        await navigator.clipboard.writeText(text);
        showStatus(t('diagnosticsCopied'));
    } catch {
        // clipboard may be blocked in some contexts; output is still shown on screen
    }
});

form.addEventListener('submit', saveOptions);
resetBtn.addEventListener('click', resetOptions);

async function init() {
    await loadTranslations();
    if (browser.runtime.getURL('').startsWith('chrome-extension://')) {
        chromiumExtDirGroup.hidden = false;
    }
    try {
        const res = await browser.runtime.sendMessage({ type: 'get-state' });
        if (res?.state?.connectorInfo?.defaultDownloadDir) {
            downloadDirInput.placeholder = res.state.connectorInfo.defaultDownloadDir;
        }
    } catch {
        // ignore if connector not connected yet
    }
    await loadOptions();
}

init();
