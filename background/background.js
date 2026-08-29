import { generateOpenAI } from './openai.js';
import { mergePrompts, SYSTEM_GUARD_INSTRUCTION, TEXT_QUALITY_GUARD, TITLE_EDIT_GUARD, TITLE_GENERATION_GUARD } from '../shared/defaults.js';
import { PROVIDERS, inferProviderFromModel, loadProviderKeys, maskApiKey } from '../shared/apiKeys.js';
import { Firestore } from './firestore.js';
import { buildMoneyIntegrityInstruction, validateTitleMoneyIntegrity } from '../shared/titleIntegrity.js';
import firebaseConfig from './firebaseConfig.js';

// --- Initialize Firestore ---
const db = new Firestore(firebaseConfig);

// --- State Management ---
// Servis Worker ömrü kısıtlıdır. Kritik session verilerini bellek (currentSessionState)
// ve chrome.storage.session (RAM persistence) üzerinde tutacağız.
// Kalıcı olması gereken (limit cache vb.) verileri ise chrome.storage.local kullanacağız.

let currentSessionState = {
    userId: null,
    userRank: null,
    rankLabel: null,
    rankCheckedAt: 0,
    cachedLimits: null,
    cachedLimitsAt: 0,
    cachedRoles: null,
    cachedRolesAt: 0,
    failedKeys: new Set(),
    usageCache: { 
        count: null,
        limit: null,
        date: null,
        fetchedAt: 0
    }
};

let usageQueue = Promise.resolve(); // Only serialize short usage-accounting sections; AI calls stay parallel.
const pendingUsageByIdentity = new Map();
let sessionIdentityVersion = 0;
const FULL_ACCESS_OVERRIDE = false; // Public-safe default: keep rank/limit checks enabled
const FULL_ACCESS_LIMIT = 999999;
const REMOTE_CONFIG_CACHE_TTL = 5 * 60 * 1000;
const RANK_CACHE_TTL = 10 * 60 * 1000;

// API keys and persistent authorization state never need to be readable from a content
// script. Restrict local storage to extension pages/service workers (Chrome 102+).
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(error => {
    console.warn('Yerel depolama erişimi kısıtlanamadı:', error);
});

async function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timeoutId);
    }
}

function withUsageLock(task) {
    const run = usageQueue.then(task, task);
    usageQueue = run.catch(() => {});
    return run;
}

/**
 * State'i storage'dan geri yükler (Service Worker uyandıysa)
 */
async function hydrateState() {
    try {
        // Önce Session Storage (Hızlı, geçici)
        // Eğer session storage desteklenmiyorsa (eski chrome) local fallback yapılabilir ama MV3'te var.
        const sessionData = await chrome.storage.session.get(['sessionState']);
        
        if (sessionData.sessionState) {
            const loaded = sessionData.sessionState;
            currentSessionState.userId = loaded.userId;
            currentSessionState.userRank = loaded.userRank;
            currentSessionState.rankLabel = loaded.rankLabel;
            currentSessionState.rankCheckedAt = Number(loaded.rankCheckedAt) || 0;
            if (loaded.failedKeys && Array.isArray(loaded.failedKeys)) {
                currentSessionState.failedKeys = new Set(loaded.failedKeys);
            }
        }

        // Sonra Local Storage (Kalıcı Cache verileri)
        const localData = await chrome.storage.local.get(['persistentState']);
        if (localData.persistentState) {
            const loaded = localData.persistentState;
            currentSessionState.cachedLimits = loaded.cachedLimits;
            currentSessionState.cachedLimitsAt = Number(loaded.cachedLimitsAt) || 0;
            if (loaded.cachedRoles && typeof loaded.cachedRoles === 'object') {
                const normalizeIds = value => Array.isArray(value) ? value.map(id => String(id)) : [];
                currentSessionState.cachedRoles = {
                    gelistiriciler: normalizeIds(loaded.cachedRoles.gelistiriciler),
                    testerlar: normalizeIds(loaded.cachedRoles.testerlar),
                    karaliste: normalizeIds(loaded.cachedRoles.karaliste)
                };
            }
            currentSessionState.cachedRolesAt = Number(loaded.cachedRolesAt) || 0;
            currentSessionState.usageCache = loaded.usageCache || { count: null, limit: null, date: null, fetchedAt: 0 };
            
        }
    } catch (e) {
        console.error("State Hydration Failed:", e);
    }
}

/**
 * State'i storage'a kaydeder.
 */
async function persistState() {
    // 1. Session Data (Sadece oturum süresince)
    const sessionToSave = {
        userId: currentSessionState.userId,
        userRank: currentSessionState.userRank,
        rankLabel: currentSessionState.rankLabel,
        rankCheckedAt: currentSessionState.rankCheckedAt,
        failedKeys: Array.from(currentSessionState.failedKeys)
    };
    await chrome.storage.session.set({ sessionState: sessionToSave });

    // 2. Persistent Data (Diske)
    const persistentToSave = {
        cachedLimits: currentSessionState.cachedLimits,
        cachedLimitsAt: currentSessionState.cachedLimitsAt,
        cachedRoles: currentSessionState.cachedRoles,
        cachedRolesAt: currentSessionState.cachedRolesAt,
        usageCache: currentSessionState.usageCache
    };
    await chrome.storage.local.set({ persistentState: persistentToSave });
}

// --- Prompt defaults are shared with the popup (../shared/defaults.js) ---

/**
 * Retrieves the current prompts from storage, falling back to defaults.
 * @returns {Promise<object>} A promise that resolves to the prompts object.
 */
async function getPrompts() {
    const { prompts } = await chrome.storage.sync.get('prompts');
    return mergePrompts(prompts);
}

/**
 * Gets the model configuration for a specific task.
 */
async function getModelConfigForTask(taskType) {
    const { settings } = await chrome.storage.sync.get('settings');
    const modelConfigs = settings?.modelConfigs || {};
    const taskConfig = modelConfigs[taskType] || {};
    const defaultModel = 'gpt-5.6-luna';
    const requestedModel = taskConfig.model || settings?.selectedModel || defaultModel;
    const inferredProvider = inferProviderFromModel(requestedModel);
    const modelIsSupported = inferredProvider === PROVIDERS.OPENAI || inferredProvider === 'dev';
    const model = modelIsSupported ? requestedModel : defaultModel;
    return {
        model,
        provider: modelIsSupported ? inferredProvider : PROVIDERS.OPENAI,
        useThinking: modelIsSupported && Boolean(taskConfig.useThinking),
        verboseLogging: Boolean(settings?.enableVerboseLogging)
    };
}

/**
 * [TÜRKÇE] Özel rolleri (Geliştirici, Tester, Karaliste) 'ayar/roller' belgesinden çeker.
 */
async function getSpecialRoles() {
    if (currentSessionState.cachedRoles && Date.now() - currentSessionState.cachedRolesAt < REMOTE_CONFIG_CACHE_TTL) {
        return currentSessionState.cachedRoles;
    }
    try {
        const doc = await db.getDoc('ayar', 'roller');
        if (doc) {
            const normalizeIds = value => Array.isArray(value) ? value.map(id => String(id)) : [];
            const roles = {
                gelistiriciler: normalizeIds(doc.gelistiriciler),
                testerlar: normalizeIds(doc.testerlar),
                karaliste: normalizeIds(doc.karaliste)
            };
            currentSessionState.cachedRoles = roles;
            currentSessionState.cachedRolesAt = Date.now();
            await persistState(); // Cache güncellendi, kaydet
            return roles;
        }
    } catch (e) {
        console.warn("Could not fetch roles.", e);
    }
    if (currentSessionState.cachedRoles) return currentSessionState.cachedRoles;
    return { gelistiriciler: [], testerlar: [], karaliste: [] };
}

/**
 * Fetches user rank from Technopat profile HTML.
 */
async function determineUserRank(userId) {
    if (!userId) return { rank: 'BLOCKED', label: 'Bilinmiyor' };

    const userIdStr = String(userId);
    const roles = await getSpecialRoles();

    // 1. ÖNCE KARALİSTE KONTROLÜ (BAN SİSTEMİ)
    if (roles.karaliste.includes(userIdStr)) {
        return { rank: 'BANNED', label: 'Yasaklı' };
    }

    // 2. GELİŞTİRİCİ KONTROLÜ
    if (roles.gelistiriciler.includes(userIdStr)) {
        return { rank: 'DEVELOPER', label: 'Geliştirici' };
    }

    // 3. TESTER KONTROLÜ
    if (roles.testerlar.includes(userIdStr)) {
        return { rank: 'TESTER', label: 'Tester' };
    }

    try {
        const response = await fetchWithTimeout(`https://www.technopat.net/sosyal/uye/${userId}/`);
        if (!response.ok) return { rank: 'BLOCKED', label: 'Hata' };
        
        const html = await response.text();
        
        if (html.includes('userBanner--orange') && html.includes('>Yönetici<')) return { rank: 'ADMIN', label: 'Yönetici' };
        if (html.includes('supervizor') && html.includes('>Süpervizör<')) return { rank: 'SUPERVISOR', label: 'Süpervizör' };
        if (html.includes('seniorModerator') && html.includes('>Kıdemli Moderatör<')) return { rank: 'SENIOR_MOD', label: 'Kıdemli Moderatör' };
        if (html.includes('userBanner--royalBlue') && html.includes('>Süper Moderatör<')) return { rank: 'SUPER_MOD', label: 'Süper Moderatör' };
        if (html.includes('>Moderatör<')) return { rank: 'MODERATOR', label: 'Moderatör' };

        return { rank: 'BLOCKED', label: 'Yetkisiz' };
        
    } catch (e) {
        console.error("Rank fetch error:", e);
        return { rank: 'BLOCKED', label: 'Hata' };
    }
}

/**
 * Helper to get today's date in local time format (YYYY-MM-DD).
 * Manually formatting ensures consistency across all browser locales.
 */
function getLocalTodayDate() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * [TÜRKÇE] Dinamik limitleri 'ayar/limitler' belgesinden çeker.
 */
async function getLimits() {
    if (currentSessionState.cachedLimits && Date.now() - currentSessionState.cachedLimitsAt < REMOTE_CONFIG_CACHE_TTL) {
        return currentSessionState.cachedLimits;
    }

    try {
        const doc = await db.getDoc('ayar', 'limitler');
        if (doc) {
            currentSessionState.cachedLimits = doc;
            currentSessionState.cachedLimitsAt = Date.now();
            await persistState(); // Kaydet
            return doc;
        }
    } catch (e) {
        console.warn("Could not fetch limits from DB.", e);
    }
    if (currentSessionState.cachedLimits) return currentSessionState.cachedLimits;
    // İlk okumada veritabanına ulaşılamıyorsa boş obje dön; güvenli biçimde erişimi engeller.
    return {};
}

/**
 * Checks usage limit via Firestore.
 */
async function checkUsageAndAuthorize() {
    // Service Worker uyanmışsa veriyi geri yükle
    if (!currentSessionState.userId) {
        await hydrateState();
    }

    // 2. Validate Session
    if (!currentSessionState.userId) {
         throw new Error("Kullanıcı kimliği doğrulanamadı. Lütfen Technopat Sosyal sayfasını yenileyin.");
    }

    // Local full-access override for admin/testing sessions.
    if (FULL_ACCESS_OVERRIDE) {
        const today = getLocalTodayDate();
        let stateChanged = false;

        if (currentSessionState.userRank !== 'DEVELOPER' || currentSessionState.rankLabel !== 'Tam Yetki') {
            currentSessionState.userRank = 'DEVELOPER';
            currentSessionState.rankLabel = 'Tam Yetki';
            currentSessionState.rankCheckedAt = Date.now();
            stateChanged = true;
        }
        if (currentSessionState.usageCache.date !== today) {
            currentSessionState.usageCache.count = 0;
            currentSessionState.usageCache.date = today;
            stateChanged = true;
        }
        if (currentSessionState.usageCache.limit !== FULL_ACCESS_LIMIT) {
            currentSessionState.usageCache.limit = FULL_ACCESS_LIMIT;
            stateChanged = true;
        }

        // fetchedAt is useful in-memory, but there is no reason to rewrite storage on every AI click.
        currentSessionState.usageCache.fetchedAt = Date.now();
        if (stateChanged) await persistState();
        return true;
    }
    
    // Refresh rank if needed
    if (!currentSessionState.userRank || Date.now() - currentSessionState.rankCheckedAt >= RANK_CACHE_TTL) {
        const { rank, label } = await determineUserRank(currentSessionState.userId);
        currentSessionState.userRank = rank;
        currentSessionState.rankLabel = label;
        currentSessionState.rankCheckedAt = Date.now();
        await persistState();
    }

    // 2.1 Check Banned Status Immediately
    if (currentSessionState.userRank === 'BANNED') {
        throw new Error("Erişiminiz sistem yöneticisi tarafından engellenmiştir (Kara Liste).");
    }

    const today = getLocalTodayDate();

    // 3. [OPTIMIZATION] Check Memory Cache First
    // Eğer önbellek 5 dakikadan yeniyse ve bugün içinse, DB'ye gitme.
    const CACHE_TTL = 5 * 60 * 1000; // 5 dakika
    const isCacheValid = currentSessionState.usageCache.fetchedAt > 0 && 
                         (Date.now() - currentSessionState.usageCache.fetchedAt < CACHE_TTL) &&
                         currentSessionState.usageCache.date === today;

    let limit = 0;
    let currentUsage = 0;

    // Mutex Lock for writing simulation
    // Sadece okurken kilit koymuyoruz ama cache güncellemesi kritik.
    
    if (isCacheValid && currentSessionState.usageCache.limit !== null) {
        limit = currentSessionState.usageCache.limit;
        currentUsage = Number(currentSessionState.usageCache.count) || 0;
    } else {
        // --- FETCH FROM FIRESTORE ---
        // Önbellek yoksa veya eskiyse DB'den oku.
        const previousUsageCache = { ...currentSessionState.usageCache };

        // Önce genel rütbe limitlerini veritabanından çek (zaten cached)
        const globalLimits = await getLimits();
        limit = globalLimits[currentSessionState.userRank] !== undefined ? globalLimits[currentSessionState.userRank] : 0;

        const userDoc = await db.getDoc('users', currentSessionState.userId);
        
        if (userDoc) {
            // Özel limit varsa ez
            if (userDoc.customLimit !== undefined && userDoc.customLimit !== null) {
                limit = Number(userDoc.customLimit);
            }

            if (userDoc.lastActiveDate === today) {
                currentUsage = Number(userDoc.usageCount) || 0;
            }
        } else if (previousUsageCache.date === today && previousUsageCache.limit !== null) {
            // Geçici Firestore kesintisinde aynı kullanıcının bilinen sayacını sıfırlama.
            currentUsage = Number(previousUsageCache.count) || 0;
            limit = previousUsageCache.limit;
        }

        // Cache'i güncelle
        currentSessionState.usageCache = {
            count: currentUsage,
            limit: limit,
            date: today,
            fetchedAt: Date.now()
        };
        await persistState(); // Cache güncellendi, kaydet
    }

    limit = Number(limit);
    if (!Number.isFinite(limit) || limit < 0) limit = 0;

    if (limit === 0) {
        throw new Error(`Erişim Engellendi: Rütbeniz (${currentSessionState.rankLabel}) bu eklentiyi kullanmaya yetkili değil veya veritabanı limitlerine ulaşılamadı.`);
    }

    const pendingUsage = pendingUsageByIdentity.get(sessionIdentityVersion) || 0;
    const reservedUsage = currentUsage + pendingUsage;
    if (reservedUsage >= limit) {
        throw new Error(`Günlük kullanım limitine ulaştınız (${reservedUsage}/${limit}).`);
    }

    return true;
}

/**
 * Increments the local usage counter and, outside personal full-access mode, mirrors it
 * to Firestore using a blind write.
 */
async function incrementUsageCounter() {
    try {
        if (!currentSessionState.userId) await hydrateState();
        if (!currentSessionState.userId) return;

        const userId = currentSessionState.userId;
        const today = getLocalTodayDate();

        // This function is called through withUsageLock(), so concurrent AI requests cannot
        // drop or overwrite one another's local usage increments.
        if (currentSessionState.usageCache.date === today) {
            currentSessionState.usageCache.count = (currentSessionState.usageCache.count || 0) + 1;
        } else {
            currentSessionState.usageCache.count = 1;
            currentSessionState.usageCache.date = today;
        }
        await persistState();

        // Personal full-access mode already keeps an accurate local counter for the popup.
        // A remote PATCH on every AI action would only add latency and unnecessary traffic.
        if (FULL_ACCESS_OVERRIDE) return;

        await db.setDoc('users', userId, {
            usageCount: currentSessionState.usageCache.count,
            lastActiveDate: today,
            lastActive: new Date().toISOString(),
            rank: currentSessionState.userRank,
            rankLabel: currentSessionState.rankLabel
        });

    } catch (e) {
        console.error("Failed to increment usage in DB", e);
    }
}

async function reserveUsageSlot() {
    return withUsageLock(async () => {
        await checkUsageAndAuthorize();
        const identityVersion = sessionIdentityVersion;
        pendingUsageByIdentity.set(identityVersion, (pendingUsageByIdentity.get(identityVersion) || 0) + 1);
        return { identityVersion };
    });
}

function decrementPendingUsage(reservation) {
    const identityVersion = reservation?.identityVersion;
    if (identityVersion === undefined) return;
    const nextCount = Math.max(0, (pendingUsageByIdentity.get(identityVersion) || 0) - 1);
    if (nextCount === 0) pendingUsageByIdentity.delete(identityVersion);
    else pendingUsageByIdentity.set(identityVersion, nextCount);
}

async function releaseUsageSlot(reservation) {
    await withUsageLock(() => {
        decrementPendingUsage(reservation);
    });
}

async function commitUsageSlot(reservation) {
    await withUsageLock(async () => {
        decrementPendingUsage(reservation);
        if (reservation?.identityVersion === sessionIdentityVersion) {
            await incrementUsageCounter();
        }
    });
}


/**
 * OpenAI call with per-key failover.
 */
async function callAIWithFailover(prompt, taskType = 'correctText', originalRequestText = null) {
    const requestStartedAt = performance.now();
    const usageReservation = await reserveUsageSlot();
    let reservationActive = true;

    try {

    const estimatedInputLen = (originalRequestText || '').length;
    const openAIOutputTokensByTask = {
        correctText: Math.max(2048, Math.min(16384, Math.ceil(estimatedInputLen * 0.6) + 1024)),
        generateTitles: 2048,
        editTitle: 1024,
        correctCustomFields: Math.max(1024, Math.min(4096, Math.ceil(estimatedInputLen * 0.6) + 512))
    };

    const taskModelConfig = await getModelConfigForTask(taskType);
    const modelToUse = taskModelConfig.model;
    const provider = taskModelConfig.provider || inferProviderFromModel(modelToUse);
    let openAIOutputTokenLimit = openAIOutputTokensByTask[taskType] || 2048;
    if (taskModelConfig.useThinking && /^gpt-5\.6(?:-|$)/i.test(modelToUse)) {
        const reasoningMinimums = {
            correctText: 16384,
            generateTitles: 8192,
            editTitle: 4096,
            correctCustomFields: 8192
        };
        openAIOutputTokenLimit = Math.max(openAIOutputTokenLimit, reasoningMinimums[taskType] || 8192);
    }

    const debugInfo = {
        task: taskType,
        provider,
        model: modelToUse,
        config: { maxOutputTokens: openAIOutputTokenLimit, reasoning: taskModelConfig.useThinking ? 'low' : 'none' },
        prompt,
        originalText: originalRequestText,
        timestamp: new Date().toISOString()
    };

    if (modelToUse === 'console-log') {
        await releaseUsageSlot(usageReservation);
        reservationActive = false;
        return { isDevMode: true, logData: debugInfo, debugInfo };
    }
    if (modelToUse === 'manual-input') {
        await releaseUsageSlot(usageReservation);
        reservationActive = false;
        return { isManualMode: true, requestData: debugInfo, debugInfo };
    }

    if (provider !== PROVIDERS.OPENAI) {
        throw new Error(`Seçili modelin sağlayıcısı tanınamadı: ${modelToUse}`);
    }

    const apiKeys = await loadProviderKeys();
    const providerKeys = apiKeys.filter(entry => entry.provider === provider);
    if (providerKeys.length === 0) {
        throw new Error('OpenAI API anahtarı bulunamadı. Eklenti ayarlarından bir OpenAI anahtarı ekleyin.');
    }

    const availableKeys = providerKeys.filter(entry => !currentSessionState.failedKeys.has(`${provider}:${entry.id}`));
    if (availableKeys.length === 0) {
        throw new Error('Kayıtlı tüm OpenAI anahtarları bu oturumda kalıcı hata verdi.');
    }

    let lastError = null;
    let resultText = '';
    const apiStartedAt = performance.now();

    for (const entry of availableKeys) {
        try {
            const response = await generateOpenAI({
                apiKey: entry.key,
                model: modelToUse,
                prompt,
                instructions: SYSTEM_GUARD_INSTRUCTION,
                useReasoning: taskModelConfig.useThinking,
                maxOutputTokens: openAIOutputTokenLimit
            });
            resultText = response.text;

            if (!resultText.trim()) throw new Error('Model boş yanıt döndürdü.');
            break;
        } catch (error) {
            lastError = error;
            const status = Number(error?.status || 0);
            const code = String(error?.code || '').toLowerCase();
            const errMsg = String(error?.message || '').toLowerCase();
            console.warn(`${provider} isteği ${maskApiKey(entry.key)} anahtarıyla başarısız oldu (${modelToUse}):`, error?.message || error);

            // Only clearly invalid credentials are blacklisted for the browser session.
            // 403s, rate limits and quota errors can be model/project/time-window specific, so
            // permanently sidelining the whole key would make provider failover brittle.
            const invalidCredential = status === 401 ||
                code.includes('invalid_api_key') ||
                errMsg.includes('api key not valid') ||
                errMsg.includes('incorrect api key') ||
                errMsg.includes('invalid api key');

            if (invalidCredential) {
                currentSessionState.failedKeys.add(`${provider}:${entry.id}`);
                await persistState();
            }

            // A truncated response is caused by request/output settings, not the credential.
            // Retrying the same request on every saved key only burns quota.
            const contentFailure = code.startsWith('content_') || code === 'empty_response';
            if (code === 'incomplete_response' || contentFailure) throw error;
        }
    }

    const apiFinishedAt = performance.now();

    if (!resultText) {
        if (lastError) throw new Error(lastError.message || `${provider} API hatası.`);
        throw new Error('Kullanılabilir API anahtarı yok.');
    }

    // Usage accounting is serialized separately from the AI request itself. This keeps
    // simultaneous title/text actions parallel instead of making one wait for the other.
    const usageStartedAt = performance.now();
    await commitUsageSlot(usageReservation);
    reservationActive = false;
    const requestFinishedAt = performance.now();
    debugInfo.rawResponse = resultText;
    debugInfo.timings = {
        preApiMs: Math.round(apiStartedAt - requestStartedAt),
        apiMs: Math.round(apiFinishedAt - apiStartedAt),
        usageAccountingMs: Math.round(requestFinishedAt - usageStartedAt),
        totalMs: Math.round(requestFinishedAt - requestStartedAt)
    };
    return { resultText, debugInfo: taskModelConfig.verboseLogging ? debugInfo : undefined };
    } catch (error) {
        if (reservationActive) await releaseUsageSlot(usageReservation);
        throw error;
    }
}

function isLikelyTextLoss(originalText, correctedText) {
    const original = (originalText || "").trim();
    const corrected = (correctedText || "").trim();
    if (!original || !corrected) return false;

    const originalComparable = original.replace(/\s+/gu, ' ');
    const correctedComparable = corrected.replace(/\s+/gu, ' ');
    const absoluteDrop = originalComparable.length - correctedComparable.length;
    if (originalComparable.length >= 80 && absoluteDrop >= 60 && correctedComparable.length / originalComparable.length < 0.45) return true;
    if (originalComparable.length >= 250 && absoluteDrop >= 120 && correctedComparable.length / originalComparable.length < 0.68) return true;
    if (originalComparable.length < 700 || absoluteDrop < 300) return false;

    const lenRatio = correctedComparable.length / originalComparable.length;
    if (lenRatio < 0.75) return true;

    const originalLines = original.split(/\r?\n/).filter(Boolean).length;
    const correctedLines = corrected.split(/\r?\n/).filter(Boolean).length;
    if (originalLines >= 10 && correctedLines / originalLines < 0.45) return true;

    return false;
}

function hasMissingProtectedArtifacts(originalText, correctedText) {
    const collect = (text) => {
        const input = String(text || '');
        const artifacts = [];
        for (const match of input.matchAll(/(?:blob:https?:\/\/|https?:\/\/|www\.)[^\s\[\]<>]+/gi)) {
            const cleaned = match[0].replace(/[.,!?;:)'”’]+$/u, '');
            if (cleaned) artifacts.push(cleaned);
        }
        for (const match of input.matchAll(/\[(IMG|ATTACH|CODE|ICODE|MEDIA)\b[^\]]*\][\s\S]*?\[\/\1\]/gi)) {
            artifacts.push(match[0]);
        }
        for (const match of input.matchAll(/\[(?:\/)?(?:URL|IMG|CODE|ICODE|QUOTE|MEDIA|ATTACH|SPOILER)\b[^\]]*\]/gi)) {
            artifacts.push(match[0].toLocaleLowerCase('tr-TR'));
        }
        return artifacts;
    };

    const expected = collect(originalText);
    if (expected.length === 0) return false;
    const actualCounts = new Map();
    for (const artifact of collect(correctedText)) {
        actualCounts.set(artifact, (actualCounts.get(artifact) || 0) + 1);
    }
    for (const artifact of expected) {
        const count = actualCounts.get(artifact) || 0;
        if (count === 0) return true;
        actualCounts.set(artifact, count - 1);
    }
    return false;
}

function capitalizeInitialPlainText(text) {
    let out = String(text || '');
    if (!out) return out;

    // Find the first editable prose token rather than blindly uppercasing the first byte.
    // This matters when a post starts with [URL]/[QUOTE]/[CODE] or a raw URL and the real
    // message begins afterwards. Protected content is skipped and never modified.
    const protectedTags = new Set(['URL', 'IMG', 'CODE', 'ICODE', 'QUOTE', 'MEDIA', 'ATTACH', 'SPOILER']);
    let index = 0;

    const skipWhitespace = () => {
        const match = out.slice(index).match(/^[\s\u200B-\u200D\uFEFF]+/u);
        if (match) index += match[0].length;
    };

    while (index < out.length) {
        skipWhitespace();
        if (index >= out.length) return out;

        const rest = out.slice(index);

        // Do not turn https:// into Https://. If a raw URL is the first item, skip it and
        // continue looking for the first actual prose after it.
        const rawUrl = rest.match(/^(?:https?:\/\/|www\.)\S+/i);
        if (rawUrl) {
            index += rawUrl[0].length;
            continue;
        }

        const tag = rest.match(/^\[(\/)?([A-Z*]+)[^\]]*\]/i);
        if (tag) {
            const isClosing = Boolean(tag[1]);
            const tagName = String(tag[2] || '').toUpperCase();

            if (!isClosing && protectedTags.has(tagName)) {
                const closeRe = new RegExp(`\\[\\/${tagName}\\]`, 'i');
                const afterOpen = rest.slice(tag[0].length);
                const close = afterOpen.match(closeRe);
                if (close && close.index !== undefined) {
                    index += tag[0].length + close.index + close[0].length;
                    continue;
                }
                // An unclosed protected block is safer left untouched.
                return out;
            }

            // Formatting/list tags are safe to step through; their textual content remains
            // eligible for first-letter normalization.
            index += tag[0].length;
            continue;
        }

        break;
    }

    const initial = out.slice(index).match(/^([\s"'“”‘’(\-–—]*)([a-zçğıöşü][\p{L}\p{N}-]*)/u);
    if (!initial) return out;

    const word = initial[2];
    const knownLowercaseBrands = new Map([
        ['iphone', 'iPhone'], ['ipad', 'iPad'], ['ios', 'iOS'], ['imac', 'iMac'],
        ['icloud', 'iCloud'], ['edevlet', 'e-Devlet'], ['e-devlet', 'e-Devlet']
    ]);
    const normalizedKey = word.toLocaleLowerCase('tr-TR').replace(/[^a-z0-9çğıöşü-]/giu, '');
    const brand = knownLowercaseBrands.get(normalizedKey);
    const letterIndex = index + initial[1].length;

    if (brand) {
        return out.slice(0, letterIndex) + brand + out.slice(letterIndex + word.length);
    }

    const upper = word[0].toLocaleUpperCase('tr-TR');
    return out.slice(0, letterIndex) + upper + out.slice(letterIndex + word[0].length);
}

function transformOutsideProtectedBbcode(text, transform) {
    const input = String(text || '');
    const protectedBlockRe = /\[(URL|IMG|CODE|ICODE|QUOTE|MEDIA|ATTACH|SPOILER)\b[^\]]*\][\s\S]*?\[\/\1\]|https?:\/\/\S+|www\.\S+/gi;
    let out = '';
    let lastIndex = 0;

    for (const match of input.matchAll(protectedBlockRe)) {
        const matchIndex = match.index ?? 0;
        out += transform(input.slice(lastIndex, matchIndex));
        out += match[0];
        lastIndex = matchIndex + match[0].length;
    }
    out += transform(input.slice(lastIndex));
    return out;
}

function applyTextPostRules(text) {
    let out = (text || "");
    if (!out) return out;

    // Common high-confidence Turkish spelling fixes that models occasionally miss.
    const replacements = [
        { re: /(?<![\p{L}\p{N}_])yurtdışı(?![\p{L}\p{N}_])/giu, to: 'yurt dışı' },
        { re: /(?<![\p{L}\p{N}_])yurtiçi(?![\p{L}\p{N}_])/giu, to: 'yurt içi' }
    ];

    out = transformOutsideProtectedBbcode(out, (segment) => {
        let transformed = segment;
        for (const { re, to } of replacements) {
            transformed = transformed.replace(re, (match) => {
                if (match === match.toUpperCase()) return to.toUpperCase('tr-TR');
                if (match[0] === match[0].toUpperCase()) return to.charAt(0).toUpperCase() + to.slice(1);
                return to;
            });
        }
        return transformed;
    });

    return capitalizeInitialPlainText(out);
}

function normalizeTechnicalTermsInTitle(title) {
    const terms = ['BIOS', 'UEFI', 'CPU', 'GPU', 'RAM', 'SSD', 'HDD', 'FPS', 'TPM', 'USB', 'HDMI', 'DP', 'NVMe', 'SATA'];
    let out = title;
    for (const term of terms) {
        const re = new RegExp(`\\b${term}\\b`, 'gi');
        out = out.replace(re, term);
    }
    return out;
}

function applySmartTitleAbbreviations(title) {
    let out = (title || "").trim();
    if (!out) return out;

    // Conservative whitelist: shorten only common, unambiguous hardware phrases.
    const replacements = [
        { re: /\bRyzen\s+([3579])\s*([0-9]{4,5}[A-Za-z0-9-]*)\b/gi, to: 'R$1 $2' },
        { re: /\bAMD\s+Ryzen\s+([3579])\s*([0-9]{4,5}[A-Za-z0-9-]*)\b/gi, to: 'R$1 $2' },
        { re: /\bAMD\s+Radeon\s+RX\s*([0-9]{4,5}(?:\s?(?:XT|XTX))?)\b/gi, to: 'RX $1' },
        { re: /\bAMD\s+RX\s*([0-9]{4,5}(?:\s?(?:XT|XTX))?)\b/gi, to: 'RX $1' },
        { re: /\bNVIDIA\s+GeForce\s+RTX\s*([0-9]{4})\b/gi, to: 'RTX $1' },
        { re: /\bGeForce\s+RTX\s*([0-9]{4})\b/gi, to: 'RTX $1' },
        { re: /\bIntel\s+Core\s+i([3579])[-\s]?([0-9]{4,5}[A-Za-z0-9-]*)\b/gi, to: 'i$1-$2' }
    ];

    for (const { re, to } of replacements) {
        out = out.replace(re, to);
    }

    return out.replace(/\s{2,}/g, ' ').trim();
}

function normalizeContextForTitle(text) {
    return (text || '')
        .replace(/\[QUOTE[\s\S]*?\[\/QUOTE\]/gi, ' ')
        .replace(/\[CODE[\s\S]*?\[\/CODE\]/gi, ' ')
        .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractTitleSignals(text, maxChars = 900) {
    const raw = normalizeContextForTitle(text);
    if (!raw) return '';

    const signalPatterns = [
        /\b(?:RTX|GTX|RX|Ryzen|Intel|Core|i[3579]-?\d{4,5}[A-Za-z0-9-]*|R[3579]\s*\d{4,5}|AMD|NVIDIA|GeForce|Radeon)\b[^.!?\n]{0,80}/gi,
        /(?<![\d.,])(?:\d{1,3}(?:\.\d{3})+|\d+)(?:[.,]\d+)?(?:\s*[-–—]\s*(?:\d{1,3}(?:\.\d{3})+|\d+)(?:[.,]\d+)?)?\s*(?:bin\s+)?(?:GB|TB|MB|Hz|MHz|GHz|W|TL|₺|lira|FPS|ms|inch|inç)(?=\s|$|[.,;:!?])[^.!?\n\d]{0,60}/gi,
        /\b(?:BIOS|UEFI|CPU|GPU|RAM|SSD|HDD|NVMe|SATA|USB|HDMI|DP|Windows|Linux|Valorant|CS2|LoL|Steam)\b[^.!?\n]{0,80}/gi,
        /(?<![\p{L}\p{N}_])(?:hata|sorun|mavi ekran|crash|çök|don|kasma|ısın|almaya değer|öneri|tavsiye)(?![\p{L}\p{N}_])[^.!?\n]{0,90}/giu
    ];

    const parts = [];
    for (const re of signalPatterns) {
        for (const match of raw.matchAll(re)) {
            const value = (match[0] || '').trim();
            if (value && !parts.includes(value)) parts.push(value);
            if (parts.join(' | ').length >= maxChars) break;
        }
        if (parts.join(' | ').length >= maxChars) break;
    }
    return parts.join(' | ').slice(0, maxChars).trim();
}

function buildCompactTitleContext(text, maxChars = 3200) {
    const raw = normalizeContextForTitle(text);
    if (!raw) return '';
    if (raw.length <= maxChars) return raw;

    const signals = extractTitleSignals(raw, 900);
    const remaining = Math.max(1200, maxChars - signals.length - 40);
    const headLen = Math.floor(remaining * 0.72);
    const tailLen = remaining - headLen;
    const head = raw.slice(0, headLen);
    const tail = raw.slice(raw.length - tailLen);
    return `${signals ? `Öne çıkan detaylar: ${signals}\n` : ''}${head}\n...[KISALTILMIS BAGLAM]...\n${tail}`;
}
function removeNonNumericTitleCommas(title) {
    return String(title || '').replace(/,/g, (comma, offset, fullText) => {
        const prev = fullText[offset - 1] || '';
        const next = fullText[offset + 1] || '';
        // Preserve decimal commas such as 1,5 GHz; remove punctuation commas from titles.
        return /\d/.test(prev) && /\d/.test(next) ? comma : ' ';
    }).replace(/\s{2,}/g, ' ').trim();
}

function preferCompactBudgetWording(title) {
    return String(title || '').replace(
        /(\b(?:\d{1,3}(?:\.\d{3})+|\d+)(?:\s*[-–—]\s*(?:\d{1,3}(?:\.\d{3})+|\d+))?\s*(?:bin\s+)?TL)\s+(?:bütçeyle|bütçe\s+ile)\b/giu,
        (_, amount) => `${amount}'ye`
    );
}

function applyTitlePostRules(title) {
    let out = (title || "").replace(/\s+/g, ' ').trim();
    if (!out) return out;

    // Technopat title style does not use punctuation commas. Preserve only numeric
    // decimal commas (e.g. 1,5 GHz) so values can never turn into 15 GHz.
    out = removeNonNumericTitleCommas(out);
    out = preferCompactBudgetWording(out);

    // Keep title clean: remove trailing punctuation except potential question mark handling below.
    out = out.replace(/[.!,:;]+$/g, '').trim();
    out = normalizeTechnicalTermsInTitle(out);

    const lower = out.toLocaleLowerCase('tr-TR');
    const folded = lower
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/ı/g, 'i')
        .replace(/ç/g, 'c')
        .replace(/ğ/g, 'g')
        .replace(/ö/g, 'o')
        .replace(/ş/g, 's')
        .replace(/ü/g, 'u');
    const hasQuestionSignal = /\b(mi|mu|nasil|neden|niye|ne|ne zaman|hangi|kac|kim|nerede|nereye|nereden|olur mu|alinir mi|nedir|midir|mudur|hangisi|deger mi|yapilabilir)\b/.test(folded);
    const looksLikeQuestionEnding = /\b(mi|mu|midir|mudur|nedir|yapilabilir)\s*$/.test(folded);
    const startsWithQuestionWord = /^(hangi|kac|neden|niye|nasil|nerede|nereye|nereden|ne|ne zaman|kim|nedir)\b/.test(folded);
    const looksLikeQuestion = hasQuestionSignal || looksLikeQuestionEnding || startsWithQuestionWord;

    // Never delete a question mark the model/source already supplied. The previous
    // heuristic removed valid marks from titles such as "... ne yapılabilir?".
    if (looksLikeQuestion && !out.endsWith('?')) {
        out = `${out}?`;
    }

    return out;
}


function sanitizeGeneratedTitleLine(line) {
    const value = String(line || '').trim();
    if (/^```(?:[\w-]+)?\s*$/u.test(value)) return '';
    return value
        .replace(/^```/u, '')
        .replace(/\s*```$/u, '')
        .replace(/^#{1,6}\s*/u, '')
        .replace(/^[-•]+\s*/, '')
        .replace(/^\d+[.)-]\s*/, '')
        .replace(/[*`]/g, '')
        .replace(/^["“”'‘’]+|["“”'‘’]+$/g, '')
        .trim();
}

function preserveSourceQuestionMark(title, sourceTitle) {
    const output = String(title || '').trim();
    if (!output || !String(sourceTitle || '').trim().endsWith('?') || output.endsWith('?')) return output;
    return `${output.replace(/[.!,:;]+$/u, '').trim()}?`;
}

function preservesSourceVsStyle(title, sourceTitle) {
    const source = String(sourceTitle || '');
    const output = String(title || '');
    const hasSourceVs = /(?:^|\s)vs\.?(?=\s|$)/iu.test(source);
    if (!hasSourceVs) return true;

    const hasOutputVs = /(?:^|\s)vs\.?(?=\s|$)/iu.test(output);
    if (!hasOutputVs) return false;

    // Do not expand a concise "X vs Y" construction into the redundant
    // "X vs Y karşılaştırması" unless that wording already existed in the source.
    const comparisonWord = /karşılaştır(?:ma|ması|masıdır|ması mı|ması mıdır)?/iu;
    return comparisonWord.test(source) || !comparisonWord.test(output);
}

function parseGeneratedTitles(resultText, count) {
    return [...new Set(
        String(resultText || '')
            .split('\n')
            .map(t => sanitizeGeneratedTitleLine(t))
            .map(t => t.replace(/^(?:Ana\s+Öneri|Başlık)\s*:\s*/iu, '').trim())
            .map(t => applyTitlePostRules(applySmartTitleAbbreviations(t)))
            .map(t => t.trim())
            .filter(Boolean)
    )].slice(0, count);
}

function parseEditedTitle(resultText, fallback = '') {
    const firstLine = String(resultText || '')
        .split(/\r?\n/u)
        .map(line => sanitizeGeneratedTitleLine(line))
        .find(Boolean) || String(fallback || '');
    const withoutLabel = firstLine.replace(/^(?:Düzeltilmiş\s+Başlık|Başlık)\s*:\s*/iu, '').trim();
    return applyTitlePostRules(withoutLabel);
}

function validateGeneratedTitleSet(titles, sourceFacts, expectedCount) {
    const invalid = [];
    for (const title of titles) {
        const validation = validateTitleMoneyIntegrity(title, sourceFacts);
        if (!validation.valid) invalid.push({ title, issues: validation.issues });
    }
    const countValid = titles.length === expectedCount;
    const numericValid = invalid.length === 0;
    return { valid: countValid && numericValid, countValid, numericValid, invalid };
}

function buildTitleIntegrityRetryPrompt(basePrompt, previousOutput, invalidEntries, moneyInstruction) {
    const issues = invalidEntries
        .flatMap(entry => entry.issues.map(issue => `- ${issue}`))
        .join('\n');
    return `${basePrompt}

ÖNCEKİ YANIT SAYISAL DOĞRULAMADAN GEÇMEDİ. Aynı hatayı tekrarlama.
${moneyInstruction}
${issues || '- Kaynaktaki para/bütçe değeri bozuldu.'}
Önceki hatalı çıktı:
---
${previousOutput}
---
Başlıkta bütçe/fiyat kullanmak zorunda değilsin. Bir tutar kullanacaksan yalnızca doğrulanan kaynak değerini kullan; emin değilsen para tutarını tamamen çıkararak başlığı yeniden üret.`;
}

function buildTitleCountRetryPrompt(basePrompt, previousOutput, expectedCount) {
    return `${basePrompt}

ÖNCEKİ YANITTA SAYISAL HATA YOKTU; ancak istenen ${expectedCount} adet benzersiz başlık tam olarak döndürülmedi.
Para/bütçe bilgisini başlığa eklemek zorunda değilsin. Yalnızca ${expectedCount} başlığı, her satırda bir tane olacak şekilde ver.
Önceki eksik veya biçimsiz çıktı:
---
${previousOutput}
---`;
}

// --- Action Handlers ---

function fillPromptTemplate(template, values = {}) {
    let output = String(template || '');
    for (const [key, value] of Object.entries(values)) {
        output = output.split(`{${key}}`).join(String(value ?? ''));
    }
    return output;
}

function ensurePromptGuard(prompt, guard, marker) {
    const value = String(prompt || '');
    return value.includes(marker) ? value : `${value}\n\n${guard}`;
}

async function handleCorrectText(request) {
    if (typeof request.text !== 'string' || !request.text.trim()) throw new Error('Düzeltilecek metin boş.');
    const prompts = await getPrompts();
    let basePrompt = ensurePromptGuard(prompts.correctText, TEXT_QUALITY_GUARD, 'ZORUNLU SON KONTROL v2:');

    if (request.formattingInstructions && request.formattingInstructions.length > 0) {
        basePrompt += `\n\nEk olarak: ${request.formattingInstructions.join(', ')}.`;
    }
    if (request.extraInstructions) {
        basePrompt += `\n\nEk talimat: "${request.extraInstructions}"`;
    }
    basePrompt += `\n\nÖNCELİKLİ DENETİM: "de/da" bağlacı ayrı, "-de/-da" eki bitişik yazılır. "ki" ve soru eki "mi/mı/mu/mü" yazımını TDK'ya göre düzelt. Metnin ve her normal cümlenin ilk harfini ayrıca kontrol et.`;
    const prompt = `${basePrompt}\n\nDüzenlenecek Metin:\n---\n${request.text}\n---`;
    
    let response = await callAIWithFailover(prompt, 'correctText', request.text);
    
    if (response.isDevMode) return { devMode: true, logData: response.logData };
    if (response.isManualMode) return { isManualMode: true, requestData: response.requestData };

    // If the model dropped major chunks or protected URLs/BBCode, retry once with a
    // stricter no-deletion instruction before returning anything to the editor.
    if (isLikelyTextLoss(request.text, response.resultText) || hasMissingProtectedArtifacts(request.text, response.resultText)) {
        const retryPrompt = `${basePrompt}

KRİTİK KURAL: Girilen metindeki hiçbir cümleyi, satırı veya paragrafı SİLME.
Metindeki tüm URL'leri ve BBCode etiketlerini karakter karakter koru.
Metindeki tüm satırlar korunacak; sadece yazım ve noktalama düzeltilecek.
Yanıt yalnızca düzeltilmiş tam metin olacak.

Düzeltilecek Metin:
---
${request.text}
---`;

        const retryResponse = await callAIWithFailover(retryPrompt, 'correctText', request.text);
        if (retryResponse.isDevMode) return { devMode: true, logData: retryResponse.logData };
        if (retryResponse.isManualMode) return { isManualMode: true, requestData: retryResponse.requestData };

        if (isLikelyTextLoss(request.text, retryResponse.resultText) || hasMissingProtectedArtifacts(request.text, retryResponse.resultText)) {
            throw new Error("Model, metnin bir kısmını veya korunan bir öğeyi atlıyor. Lütfen tekrar deneyin ya da metni parçalara bölerek düzeltin.");
        }
        response = retryResponse;
    }

    return { correctedText: applyTextPostRules(response.resultText), debugInfo: response.debugInfo };
}

async function handleEditTitle(request) {
    if (typeof request.title !== 'string' || !request.title.trim()) throw new Error('Düzeltilecek başlık boş.');
    const prompts = await getPrompts();
    const { facts: moneyFacts, instruction: moneyInstruction } = buildMoneyIntegrityInstruction(request.title);
    const basePrompt = ensurePromptGuard(
        fillPromptTemplate(prompts.editTitle, { title: request.title }),
        TITLE_EDIT_GUARD,
        'TECHNOPAT BAŞLIK SON KURALLARI v2:'
    );
    const prompt = `${basePrompt}\n\n${moneyInstruction}`;

    let response = await callAIWithFailover(prompt, 'editTitle', request.title);

    if (response.isDevMode) return { devMode: true, logData: response.logData };
    if (response.isManualMode) return { isManualMode: true, requestData: response.requestData };

    let finalTitle = preserveSourceQuestionMark(parseEditedTitle(response.resultText, request.title), request.title);
    let integrityFallback = false;
    let integrityRetryUsed = false;
    let validation = validateTitleMoneyIntegrity(finalTitle, moneyFacts, { requireAllSourceFacts: true });

    // "vs" is an intentional, concise comparison form in Technopat titles. Treat replacing
    // it with "ve/veya ... karşılaştırması" as meaning/style drift, retry once, then preserve
    // the source rather than silently rewriting the user's chosen construction.
    if (!preservesSourceVsStyle(finalTitle, request.title)) {
        const styleRetryPrompt = `${prompt}

ÖNCEKİ YANIT KAYNAKTAKİ "vs" KARŞILAŞTIRMA KALIBINI DEĞİŞTİRDİ.
"vs" ifadesini aynı konum ve anlamda koru. "ve", "veya" ya da "karşılaştırması" biçimine dönüştürme.
Önceki hatalı çıktı:
---
${response.resultText}
---
Yalnızca düzeltilmiş başlığı ver.`;
        const retryResponse = await callAIWithFailover(styleRetryPrompt, 'editTitle', request.title);
        if (retryResponse.isDevMode) return { devMode: true, logData: retryResponse.logData };
        if (retryResponse.isManualMode) return { isManualMode: true, requestData: retryResponse.requestData };

        const retryTitle = preserveSourceQuestionMark(parseEditedTitle(retryResponse.resultText), request.title);
        const retryMoneyValidation = validateTitleMoneyIntegrity(retryTitle, moneyFacts, { requireAllSourceFacts: true });
        if (retryTitle && preservesSourceVsStyle(retryTitle, request.title) && retryMoneyValidation.valid) {
            response = retryResponse;
            finalTitle = retryTitle;
            validation = retryMoneyValidation;
        } else {
            return {
                editedTitle: applyTitlePostRules(request.title),
                styleFallback: 'vs',
                debugInfo: retryResponse.debugInfo || response.debugInfo
            };
        }
    }

    // Numeric corruption is rare but unacceptable. Retry only on detected corruption so the
    // common fast path stays one request. If the retry still fails, preserve the source title
    // instead of ever inserting a fabricated/cut monetary value into the editor.
    if (!validation.valid) {
        integrityRetryUsed = true;
        const retryPrompt = buildTitleIntegrityRetryPrompt(
            prompt,
            response.resultText,
            [{ title: finalTitle, issues: validation.issues }],
            moneyInstruction
        );
        const retryResponse = await callAIWithFailover(retryPrompt, 'editTitle', request.title);
        if (retryResponse.isDevMode) return { devMode: true, logData: retryResponse.logData };
        if (retryResponse.isManualMode) return { isManualMode: true, requestData: retryResponse.requestData };

        const retryTitle = preserveSourceQuestionMark(parseEditedTitle(retryResponse.resultText), request.title);
        validation = validateTitleMoneyIntegrity(retryTitle, moneyFacts, { requireAllSourceFacts: true });
        if (validation.valid && retryTitle) {
            response = retryResponse;
            finalTitle = retryTitle;
        } else {
            finalTitle = applyTitlePostRules(request.title);
            integrityFallback = true;
        }
    }

    if (response.debugInfo && integrityRetryUsed) response.debugInfo.titleIntegrityRetry = true;
    return { editedTitle: finalTitle, integrityFallback, debugInfo: response.debugInfo };
}

async function handleGenerateTitles(request) {
    if (typeof request.text !== 'string' || !request.text.trim()) throw new Error('Başlık üretmek için ana metin gerekli.');
    const prompts = await getPrompts();
    const count = Math.max(1, Math.min(5, Number.parseInt(request.count, 10) || 4));

    const compactText = buildCompactTitleContext(request.text, 3200);
    const compactCustomFields = buildCompactTitleContext(request.customFieldsText || 'Yok', 700);
    const numericSource = [request.title, request.customFieldsText, request.text].filter(Boolean).join('\n');
    const { facts: moneyFacts, instruction: moneyInstruction } = buildMoneyIntegrityInstruction(numericSource);

    const basePrompt = ensurePromptGuard(
        fillPromptTemplate(prompts.generateTitles, {
            title: request.title,
            customFieldsText: compactCustomFields,
            text: compactText,
            count
        }),
        TITLE_GENERATION_GUARD,
        'TECHNOPAT BAŞLIK SON KURALLARI v2:'
    );
    const prompt = `${basePrompt}\n\n${moneyInstruction}`;

    let response = await callAIWithFailover(prompt, 'generateTitles', compactText);

    if (response.isDevMode) return { devMode: true, logData: response.logData };
    if (response.isManualMode) return { isManualMode: true, requestData: response.requestData };

    let generatedTitles = parseGeneratedTitles(response.resultText, count);
    let validation = validateGeneratedTitleSet(generatedTitles, moneyFacts, count);
    const initiallySafeTitles = generatedTitles.filter(title => validateTitleMoneyIntegrity(title, moneyFacts).valid);

    // Only anomalous outputs pay the cost of a second model call. This turns recurring
    // "40 bin -> 000 TL" failures into a self-healing retry while keeping normal latency intact.
    if (!validation.valid) {
        const retryPrompt = validation.numericValid
            ? buildTitleCountRetryPrompt(prompt, response.resultText, count)
            : buildTitleIntegrityRetryPrompt(prompt, response.resultText, validation.invalid, moneyInstruction);
        let retryResponse;
        try {
            retryResponse = await callAIWithFailover(retryPrompt, 'generateTitles', compactText);
        } catch (error) {
            // A retry is best-effort when the first response already contains at least one
            // numerically safe suggestion. Do not turn a transient/empty retry into a total
            // failure or discard the usable first result.
            if (initiallySafeTitles.length > 0) {
                return { generatedTitles: initiallySafeTitles.slice(0, count), debugInfo: response.debugInfo };
            }
            throw error;
        }
        if (retryResponse.isDevMode) return { devMode: true, logData: retryResponse.logData };
        if (retryResponse.isManualMode) return { isManualMode: true, requestData: retryResponse.requestData };

        const retryTitles = parseGeneratedTitles(retryResponse.resultText, count);
        const retryValidation = validateGeneratedTitleSet(retryTitles, moneyFacts, count);
        if (retryValidation.valid) {
            response = retryResponse;
            if (response.debugInfo) response.debugInfo.titleIntegrityRetry = true;
            generatedTitles = retryTitles;
        } else {
            // A short/poorly formatted response is not a numeric-integrity failure. Keep every
            // valid suggestion from both attempts, including titles that legitimately omit a
            // budget mentioned only in the body. This also prevents a worse retry from hiding
            // a usable title returned by the first request.
            const safeTitles = [...new Set([
                ...initiallySafeTitles,
                ...retryTitles.filter(title => validateTitleMoneyIntegrity(title, moneyFacts).valid)
            ])];
            if (safeTitles.length > 0) {
                response = retryResponse;
                if (response.debugInfo) response.debugInfo.titleIntegrityRetry = true;
                generatedTitles = safeTitles.slice(0, count);
            } else {
                const hasNumericMismatch = validation.invalid.length > 0 || retryValidation.invalid.length > 0;
                const sourceTitle = applyTitlePostRules(request.title);
                if (sourceTitle && validateTitleMoneyIntegrity(sourceTitle, moneyFacts).valid) {
                    return {
                        generatedTitles: [sourceTitle],
                        integrityFallback: true,
                        fallbackReason: hasNumericMismatch ? 'numeric' : 'format',
                        debugInfo: response.debugInfo
                    };
                }
                throw new Error(hasNumericMismatch
                    ? 'Başlıkta sayısal tutarsızlık tespit edildi. Hatalı fiyat/bütçe bilgisi gösterilmedi; lütfen tekrar deneyin.'
                    : 'Model geçerli bir başlık döndürmedi; lütfen tekrar deneyin.');
            }
        }
    }

    return { generatedTitles, debugInfo: response.debugInfo };
}

function parseCorrectedFields(resultText, fields) {
    const allowedIds = new Set(fields.map(field => String(field.id)));
    const parsed = new Map();
    for (const line of String(resultText || '').split(/\r?\n/u)) {
        const separatorIndex = line.indexOf('::');
        if (separatorIndex < 0) continue;
        const id = line.slice(0, separatorIndex).trim();
        const value = line.slice(separatorIndex + 2).trim();
        if (allowedIds.has(id) && value && !parsed.has(id)) parsed.set(id, value);
    }
    return fields
        .map(field => ({ id: String(field.id), value: parsed.get(String(field.id)) }))
        .filter(field => field.value !== undefined);
}

async function handleCorrectCustomFields(request) {
    if (!Array.isArray(request.fields) || request.fields.length === 0) throw new Error('Düzeltilecek bilgi kutusu bulunamadı.');
    const prompts = await getPrompts();
    const fieldsString = request.fields.map(f => `${f.id}::${f.value}`).join('\n');
    const prompt = fillPromptTemplate(prompts.correctCustomFields, { fieldsString });
    
    let response = await callAIWithFailover(prompt, 'correctCustomFields', fieldsString);

    if (response.isDevMode) return { devMode: true, logData: response.logData };
    if (response.isManualMode) return { isManualMode: true, requestData: response.requestData };

    let correctedFields = parseCorrectedFields(response.resultText, request.fields);
    if (correctedFields.length !== request.fields.length) {
        const retryPrompt = `${prompt}

ÖNCEKİ YANIT EKSİK VEYA HATALI BİÇİMLENDİRİLDİ.
Tam olarak ${request.fields.length} satır döndür. Her kimliği aynen koru; hiçbir değeri boş bırakma.
Önceki yanıt:
---
${response.resultText}
---`;
        const retryResponse = await callAIWithFailover(retryPrompt, 'correctCustomFields', fieldsString);
        if (retryResponse.isDevMode) return { devMode: true, logData: retryResponse.logData };
        if (retryResponse.isManualMode) return { isManualMode: true, requestData: retryResponse.requestData };
        const retryFields = parseCorrectedFields(retryResponse.resultText, request.fields);
        if (retryFields.length >= correctedFields.length) {
            response = retryResponse;
            correctedFields = retryFields;
        }
    }

    const returnedIds = new Set(correctedFields.map(field => field.id));
    const incompleteFields = request.fields
        .map(field => String(field.id))
        .filter(id => !returnedIds.has(id));
    return { correctedFields, incompleteFields, debugInfo: response.debugInfo };
}

// --- Main Event Listener ---

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    // 1. Update User ID
    if (request.action === "updateUserId") {
        (async () => {
            try {
                // Veriyi güncellemeden önce hydrate et
                if (!currentSessionState.userId) await hydrateState();

                const rawUserId = String(request.userId || '').trim();
                const nextUserId = /^\d+$/u.test(rawUserId) ? rawUserId : null;
                const identityChanged = currentSessionState.userId !== nextUserId;
                let stateChanged = identityChanged;
                if (identityChanged) {
                    sessionIdentityVersion += 1;
                    currentSessionState.userId = nextUserId;
                    currentSessionState.userRank = null;
                    currentSessionState.rankLabel = null;
                    currentSessionState.rankCheckedAt = 0;
                    currentSessionState.usageCache = { count: null, limit: null, date: null, fetchedAt: 0 };
                }

                if (nextUserId && (identityChanged || !currentSessionState.userRank)) {
                    const { rank, label } = FULL_ACCESS_OVERRIDE
                        ? { rank: 'DEVELOPER', label: 'Tam Yetki' }
                        : await determineUserRank(nextUserId);
                    currentSessionState.userRank = rank;
                    currentSessionState.rankLabel = label;
                    currentSessionState.rankCheckedAt = Date.now();
                    stateChanged = true;
                }

                if (stateChanged) await persistState();
                sendResponse({ success: true });
            } catch (error) {
                sendResponse({ success: false, error: error?.message || 'Kullanıcı bilgisi güncellenemedi.' });
            }
        })();
        return true;
    }
    
    // 2. [TÜRKÇE] POPUP DUYURU ('ayar/duyuru_popup')
    if (request.action === "getAnnouncement") {
        (async () => {
             const doc = await db.getDoc('ayar', 'duyuru_popup');
             sendResponse(doc || null);
        })();
        return true;
    }

    // 3. [TÜRKÇE] TEMA AYARLARI ('ayar/tema')
    if (request.action === "getThemeConfig") {
        (async () => {
             const doc = await db.getDoc('ayar', 'tema');
             sendResponse(doc || null);
        })();
        return true;
    }

    // 4. [YENİ] SITE İÇİ DUYURU ('ayar/duyuru_sosyal')
    // Bu, popup açılmadan Technopat sayfasında çıkan bildirimdir.
    if (request.action === "getInPageAnnouncement") {
        (async () => {
             const doc = await db.getDoc('ayar', 'duyuru_sosyal');
             sendResponse(doc || null);
        })();
        return true;
    }
    
    // 5. Get Stats for Popup (From Firestore)
    if (request.action === "getUserStats") {
        (async () => {
             await hydrateState();

             if (!currentSessionState.userId) {
                 sendResponse({ userId: null });
                 return;
             }
             
             try {
                 await checkUsageAndAuthorize();
             } catch (e) { }
             
             sendResponse({
                 userId: currentSessionState.userId,
                 rank: currentSessionState.userRank,
                 label: currentSessionState.rankLabel,
                 usage: currentSessionState.usageCache.count || 0,
                 limit: currentSessionState.usageCache.limit || 0
             });
        })();
        return true;
    }

    let promise;
    switch (request.action) {
        case "correctText": promise = handleCorrectText(request); break;
        case "editTitle": promise = handleEditTitle(request); break;
        case "generateTitles": promise = handleGenerateTitles(request); break;
        case "correctCustomFields": promise = handleCorrectCustomFields(request); break;
        default: return false; 
    }

    promise
        .then(response => sendResponse(response))
        .catch(error => sendResponse({ error: error.message }));

    return true; 
});

chrome.commands.onCommand.addListener(async (command, commandTab) => {
    if (command !== "correct-all") return;
    try {
        const tab = commandTab?.id
            ? commandTab
            : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
        if (tab?.id && (!tab.url || tab.url.startsWith('https://www.technopat.net/sosyal/'))) {
            await chrome.tabs.sendMessage(tab.id, { action: "trigger-correct-all" });
        }
    } catch {
        // Kısayol desteklenmeyen bir sekmede kullanıldıysa sessizce yok say.
    }
});
