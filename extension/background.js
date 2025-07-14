let port = null;

// Connect to native application
function connectNativeApp() {
    port = browser.runtime.connectNative("ytdlp_connector");

    port.onMessage.addListener((response) => {
        browser.runtime.sendMessage(response);
    });

    port.onDisconnect.addListener(() => {
        port = null;
    });
}

function sendMessageToNative(message) {
    if (!port) {
        connectNativeApp();
    }
    port.postMessage(message);
}

// Handle messages from popup
browser.runtime.onMessage.addListener(async (message, sender, sendResponse) => {
    if (message.type === "download") {
        const settings = await browser.storage.local.get(['ytdlpPath', 'ytdlpArgs']);
        sendMessageToNative({
            type: "download",
            url: message.url,
            ytdlpPath: settings.ytdlpPath,
            ytdlpArgs: settings.ytdlpArgs
        });
    } else if (message.type === "cancel" || message.type === "shutdown-native-app") {
        sendMessageToNative(message);
    }
});
