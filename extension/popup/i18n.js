if (typeof globalThis.browser === 'undefined') {
    globalThis.browser = globalThis.chrome;
}

let messages = {};

async function detectLanguage() {
    try {
        const stored = await browser.storage.local.get({ uiLanguage: 'auto' });
        if (stored.uiLanguage === 'pl' || stored.uiLanguage === 'en') {
            return stored.uiLanguage;
        }
    } catch {
        // ignore
    }

    const candidates = [
        typeof browser !== 'undefined' ? browser.i18n?.getUILanguage?.() : '',
        navigator.language,
        ...(Array.isArray(navigator.languages) ? navigator.languages : []),
    ].filter(Boolean);

    for (const c of candidates) {
        const lower = String(c).toLowerCase();
        if (lower.startsWith('pl')) return 'pl';
        if (lower.startsWith('en')) return 'en';
    }
    return 'en';
}

async function loadTranslations() {
    const lang = await detectLanguage();
    const localeUrl = browser.runtime.getURL(`popup/locales/${lang}.json`);
    const response = await fetch(localeUrl);
    messages = await response.json();
    applyTranslationsToDOM();
}

function applyTranslationsToDOM() {
    document.querySelectorAll('[data-i18n]').forEach((elem) => {
        const key = elem.getAttribute('data-i18n');
        if (messages[key]) {
            elem.textContent = messages[key];
        }
    });
}

function t(key, vars = null) {
    let text = messages[key] || key;
    if (vars) {
        for (const [k, v] of Object.entries(vars)) {
            text = text.replaceAll(`{${k}}`, String(v));
        }
    }
    return text;
}

export { loadTranslations, t, detectLanguage };
