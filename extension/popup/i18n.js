let messages = {};

async function loadTranslations() {
    const lang = browser.i18n.getUILanguage().startsWith('pl') ? 'pl' : 'en';
    const localeUrl = browser.runtime.getURL(`popup/locales/${lang}.json`);
    const response = await fetch(localeUrl);
    messages = await response.json();
    applyTranslationsToDOM();
}

function applyTranslationsToDOM() {
    document.querySelectorAll('[data-i18n]').forEach(elem => {
        const key = elem.getAttribute('data-i18n');
        if (messages[key]) {
            elem.textContent = messages[key];
        }
    });
}

function t(key) {
    return messages[key] || `missing key: ${key}`;
}

export { loadTranslations, t };
