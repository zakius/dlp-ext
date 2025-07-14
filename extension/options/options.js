const ytdlpPathInput = document.getElementById('ytdlp-path');
const ytdlpArgsInput = document.getElementById('ytdlp-args');
const statusElement = document.getElementById('status');
const form = document.getElementById('options-form');
const resetBtn = document.getElementById('reset-btn');

const DEFAULT_ARGS = '--newline --progress -o "%(title)s.%(ext)s"';

// Load settings from storage
async function loadOptions() {
    try {
        const result = await browser.storage.local.get({
            ytdlpPath: 'yt-dlp',
            ytdlpArgs: DEFAULT_ARGS
        });
        ytdlpPathInput.value = result.ytdlpPath;
        ytdlpArgsInput.value = result.ytdlpArgs;
    } catch (error) {
        console.error("Error loading options:", error);
    }
}

// Save settings to storage
async function saveOptions(e) {
    e.preventDefault();
    try {
        await browser.storage.local.set({
            ytdlpPath: ytdlpPathInput.value.trim() || 'yt-dlp',
            ytdlpArgs: ytdlpArgsInput.value.trim() || DEFAULT_ARGS
        });
        statusElement.textContent = 'Options saved!';
        statusElement.style.display = 'block';
        setTimeout(() => {
            statusElement.style.display = 'none';
            statusElement.textContent = '';
        }, 2000);
    } catch (error) {
        console.error("Error saving options:", error);
        statusElement.textContent = 'Error saving options.';
        statusElement.style.display = 'block';
    }
}

// Reset settings to default
async function resetOptions() {
    if (confirm('Are you sure you want to reset all settings to their defaults?')) {
        try {
            ytdlpPathInput.value = 'yt-dlp';
            ytdlpArgsInput.value = DEFAULT_ARGS;
            await browser.storage.local.set({
                ytdlpPath: 'yt-dlp',
                ytdlpArgs: DEFAULT_ARGS
            });
            statusElement.textContent = 'Options reset to defaults.';
            statusElement.style.display = 'block';
            setTimeout(() => {
                statusElement.style.display = 'none';
                statusElement.textContent = '';
            }, 2000);
        } catch (error) {
            console.error("Error resetting options:", error);
        }
    }
}

document.addEventListener('DOMContentLoaded', loadOptions);
form.addEventListener('submit', saveOptions);
resetBtn.addEventListener('click', resetOptions);
