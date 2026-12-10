if (typeof globalThis.browser === 'undefined') {
    globalThis.browser = globalThis.chrome;
}

let messages = {};

function detectLanguage() {
    const uiLang = (
        (typeof browser !== 'undefined' && browser.i18n?.getUILanguage?.()) ||
        navigator.language ||
        'en'
    ).toLowerCase();
    return uiLang.startsWith('pl') ? 'pl' : 'en';
}

async function loadTranslations() {
    const lang = detectLanguage();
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
