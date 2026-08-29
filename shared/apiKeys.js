export const PROVIDERS = Object.freeze({
    OPENAI: 'openai',
    UNKNOWN: 'unknown'
});

export function detectApiProvider(key) {
    const value = String(key || '').trim();
    if (/^sk-[A-Za-z0-9_-]+$/.test(value)) return PROVIDERS.OPENAI;
    return PROVIDERS.UNKNOWN;
}

export function inferProviderFromModel(model) {
    const id = String(model || '').trim().toLowerCase();
    if (!id) return PROVIDERS.UNKNOWN;
    if (id === 'console-log' || id === 'manual-input') return 'dev';
    if (/^(gpt-|o\d+(?:-|$))/.test(id)) return PROVIDERS.OPENAI;
    return PROVIDERS.UNKNOWN;
}

export function providerLabel(provider) {
    if (provider === PROVIDERS.OPENAI) return 'OpenAI';
    if (provider === 'dev') return 'Geliştirici';
    return 'Bilinmiyor';
}

export function maskApiKey(key) {
    const value = String(key || '');
    if (value.length <= 12) return `${value.slice(0, 4)}…`;
    return `${value.slice(0, 7)}…${value.slice(-4)}`;
}

function createId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `key-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function normalizeApiKeyEntry(entry) {
    if (typeof entry === 'string') {
        const key = entry.trim();
        if (!key) return null;
        if (detectApiProvider(key) !== PROVIDERS.OPENAI) return null;
        return { id: createId(), provider: PROVIDERS.OPENAI, key };
    }

    if (!entry || typeof entry !== 'object') return null;
    const key = String(entry.key || entry.value || '').trim();
    if (!key) return null;
    const detected = detectApiProvider(key);
    // OpenAI-only migration: silently discard legacy non-OpenAI or malformed keys.
    if (detected !== PROVIDERS.OPENAI) return null;
    return {
        id: String(entry.id || createId()),
        provider: PROVIDERS.OPENAI,
        key
    };
}

export async function loadProviderKeys() {
    const local = await chrome.storage.local.get(['providerKeys']);
    if (Array.isArray(local.providerKeys)) {
        const normalized = local.providerKeys.map(normalizeApiKeyEntry).filter(Boolean);
        if (JSON.stringify(normalized) !== JSON.stringify(local.providerKeys)) {
            await chrome.storage.local.set({ providerKeys: normalized });
        }
        return normalized;
    }

    // v1.1.x migration: keys used to live in chrome.storage.sync as raw strings.
    const legacy = await chrome.storage.sync.get(['apiKeys']);
    const migrated = Array.isArray(legacy.apiKeys)
        ? legacy.apiKeys.map(normalizeApiKeyEntry).filter(Boolean)
        : [];

    await chrome.storage.local.set({ providerKeys: migrated });
    if (Array.isArray(legacy.apiKeys)) {
        await chrome.storage.sync.remove(['apiKeys']);
    }
    return migrated;
}

export async function saveProviderKeys(entries) {
    const normalized = (entries || []).map(normalizeApiKeyEntry).filter(Boolean);
    await chrome.storage.local.set({ providerKeys: normalized });
    return normalized;
}
