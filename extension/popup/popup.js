import { loadTranslations, t } from './i18n.js';

const statusElement = document.getElementById('status');
const progressBar = document.getElementById('progress-bar');
const errorElement = document.getElementById('error');
const downloadBtn = document.getElementById('download-btn');
const cancelBtn = document.getElementById('cancel-btn');
const clearBtn = document.getElementById('clear-btn');
const shutdownBtn = document.getElementById('shutdown-btn');
const optionsBtn = document.getElementById('options-btn');

let isDownloading = false;
let lastError = null;

// Load saved error state
async function loadErrorState() {
    try {
        const result = await browser.storage.local.get('lastError');
        if (result.lastError) {
            showError(result.lastError);
        }
    } catch (error) {
        console.error('Error loading saved state:', error);
    }
}

// Save error state
async function saveErrorState(error) {
    try {
        if (error) {
            await browser.storage.local.set({ lastError: error });
        } else {
            await browser.storage.local.remove('lastError');
        }
    } catch (error) {
        console.error('Error saving state:', error);
    }
}

// Update UI based on download state
function updateUI(state) {
    isDownloading = state;
    downloadBtn.disabled = state;
    cancelBtn.disabled = !state;
    if (!state) {
        progressBar.style.width = '0%';
    }
}

// Clear error message
async function clearError() {
    errorElement.style.display = 'none';
    errorElement.textContent = '';
    lastError = null;
    statusElement.textContent = t('statusReady');
    await saveErrorState(null);
}

// Show error message
async function showError(message) {
    const translatedError = translateError(message);
    if (translatedError === null) {
        // Only warnings, no actual errors - don't show anything
        return;
    }

    errorElement.textContent = translatedError;
    errorElement.style.display = 'block';
    lastError = message;
    await saveErrorState(message);
}

// Handle clear button click
clearBtn.addEventListener('click', async () => {
    await clearError();
});

// Handle download button click
downloadBtn.addEventListener('click', async () => {
    try {
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        const currentUrl = tabs[0].url;

        updateUI(true);
        statusElement.textContent = t('startingDownload');
        await clearError(); // Clear any previous errors when starting new download

        browser.runtime.sendMessage({
            type: "download",
            url: currentUrl
        });
    } catch (error) {
        await showError(t('failedToGetUrl'));
    }
});

// Handle cancel button click
cancelBtn.addEventListener('click', () => {
    browser.runtime.sendMessage({ type: "cancel" });
    updateUI(false);
    statusElement.textContent = t('downloadCancelled');
});

// Handle shutdown button click
shutdownBtn.addEventListener('click', () => {
    if (confirm(t('shutdownConfirm'))) {
        browser.runtime.sendMessage({ type: 'shutdown-native-app' });
        statusElement.textContent = t('shutdownInitiated');
        window.close();
    }
});

// Handle options button click
optionsBtn.addEventListener('click', () => {
    browser.runtime.openOptionsPage();
});

// Translate common yt-dlp error messages
function translateError(errorMessage) {
    // Filter out warnings and only keep actual errors
    const lines = errorMessage.split('\n');
    const errorLines = lines.filter(line =>
        !line.startsWith('WARNING:') &&
        line.trim() !== '' &&
        !line.includes('Falling back on generic information extractor')
    );

    if (errorLines.length === 0) {
        return null; // No actual errors, just warnings
    }

    const cleanError = errorLines.join('\n');
    const errorTranslations = {
        "Unsupported URL": "unsupportedUrl",
        "Video unavailable": "videoUnavailable",
        "Private video": "privateVideo",
        "Sign in to confirm your age": "ageRestricted",
        "This video is not available": "unavailableInCountry",
        "Unable to download webpage": "webpageDownloadError",
        "No video formats found": "noVideoFormats",
        "Requested format not available": "formatNotAvailable",
        "Unable to extract video data": "videoDataExtractionError",
        "Video requires payment": "paidVideo",
        "Live stream": "liveStream",
        "This video is only available for registered users": "registeredUsersOnly",
        "settings": "Settings"
    };

    let translatedMessageKey = null;
    for (const [key, value] of Object.entries(errorTranslations)) {
        if (cleanError.includes(key)) {
            translatedMessageKey = value;
            break;
        }
    }

    if (translatedMessageKey) {
        return `${cleanError}\n\n${t('error')}: ${t(translatedMessageKey)}`;
    }

    return cleanError;
}

// Listen for messages from background script
browser.runtime.onMessage.addListener((message) => {
    switch (message.type) {
        case "progress":
            const progress = message.data;
            progressBar.style.width = `${progress}%`;
            statusElement.textContent = `${t('downloading')} ${progress}%`;
            break;
        case "error":
            showError(message.data);
            statusElement.textContent = t('downloadError');
            break;
        case "complete":
            updateUI(false);
            statusElement.textContent = t('downloadCompleted');
            break;
        case "status":
            statusElement.textContent = message.data;
            break;
    }
});

// Initialize UI
async function init() {
    await loadTranslations();
    updateUI(false);
    loadErrorState();
}

init();
