import { DEFAULT_PROMPTS, mergePrompts } from '../shared/defaults.js';
import { PROVIDERS, detectApiProvider, inferProviderFromModel, loadProviderKeys, maskApiKey, providerLabel, saveProviderKeys } from '../shared/apiKeys.js';
import { listOpenAIModels } from '../background/openai.js';

document.addEventListener('DOMContentLoaded', () => {
    const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
    // 1. Sürüm Entegrasyonu
    const manifest = chrome.runtime.getManifest();
    const versionEl = document.getElementById('app-version');
    if (versionEl) versionEl.textContent = manifest.version_name || `v${manifest.version}`;

    function safeHttpUrl(value) {
        try {
            const url = new URL(String(value || ''), location.href);
            return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
        } catch {
            return null;
        }
    }

    // === THEME & LOGO MANAGER ===
    const headerLogo = document.getElementById('header-logo');
    
    chrome.runtime.sendMessage({ action: "getThemeConfig" }, (theme) => {
        // [TÜRKÇE] Alanlar: 'aktifMi', 'logoUrl', 'logoIpucu'
        const safeLogoUrl = theme?.logoUrl ? safeHttpUrl(theme.logoUrl) : null;
        if (theme && theme.aktifMi && safeLogoUrl) {
            headerLogo.src = safeLogoUrl;
            if (theme.logoIpucu) {
                headerLogo.title = theme.logoIpucu; // Tooltip Eklendi
            }
        }
    });

    // === DEV MODE LOGIC ===
    let devMode = false;
    let logoClicks = 0;
    const devToast = document.getElementById('dev-toast');
    const devOptionsContainer = document.getElementById('developer-options-container');

    headerLogo.addEventListener('click', () => {
        logoClicks++;
        if (logoClicks === 5) {
            devMode = !devMode;
            chrome.storage.sync.set({ devMode });
            
            const msg = devMode ? "Geliştirici Seçenekleri Etkinleştirildi" : "Geliştirici Seçenekleri Kapatıldı";
            devToast.textContent = msg;
            devToast.classList.add('show');
            setTimeout(() => devToast.classList.remove('show'), 5000);
            
            toggleDevUI(devMode);
            logoClicks = 0;
            fetchAndPopulateModels(); // Refresh dropdowns to show/hide Dev Models
        }
    });

    function toggleDevUI(isDev) {
        if(devOptionsContainer) {
            devOptionsContainer.style.display = isDev ? 'block' : 'none';
        }
    }

    // === ANNOUNCEMENT SYSTEM (POPUP) ===
    const announcementBar = document.getElementById('announcement-bar');
    const annText = document.getElementById('ann-text');
    const annLink = document.getElementById('ann-link');
    const annClose = document.getElementById('ann-close');
    const annIcon = document.getElementById('ann-icon'); 
    
    chrome.runtime.sendMessage({ action: "getAnnouncement" }, (announcement) => {
        // [TÜRKÇE] Alanlar: 'aktifMi', 'metin', 'link', 'tip', 'id'
        if (announcement && announcement.aktifMi) {
            const dismissedId = localStorage.getItem('dismissedAnnouncementId');
            const currentAnnId = parseInt(announcement.id, 10); // ID Kontrolü
            
            // Eğer ID tanımlı değilse veya yeni bir ID ise göster
            if (isNaN(currentAnnId) || (!dismissedId || parseInt(dismissedId, 10) < currentAnnId)) {
                annText.textContent = announcement.metin;
                
                // Tip (info, warning, critical)
                const type = ['info', 'warning', 'critical'].includes(announcement.tip) ? announcement.tip : 'info';
                announcementBar.classList.add(`type-${type}`);
                
                const icons = {
                    'info': '📢',      
                    'warning': '⚠️',   
                    'critical': '🚨'   
                };
                annIcon.textContent = icons[type] || '📢';

                // Link
                const safeAnnouncementUrl = safeHttpUrl(announcement.link);
                if (safeAnnouncementUrl) {
                    annLink.href = safeAnnouncementUrl;
                    annLink.style.display = 'inline-block';
                } else {
                    annLink.removeAttribute('href');
                    annLink.style.display = 'none';
                }
                
                announcementBar.style.display = 'flex';
                
                // Kapatma butonu
                annClose.onclick = () => {
                    // ID varsa kaydet, yoksa oturumluk kapat
                    if (!isNaN(currentAnnId)) {
                        localStorage.setItem('dismissedAnnouncementId', currentAnnId);
                    }
                    announcementBar.style.display = 'none';
                };
            }
        }
    });

    // === FETCH USER STATS (Rank & Usage) ===
    const statusCard = document.getElementById('status-card');
    const rankLabel = document.getElementById('rank-label');
    const rankDisplay = document.getElementById('rank-display'); 
    const userIdDisplay = document.getElementById('user-id-display');
    const usageText = document.getElementById('usage-text');
    const usageProgress = document.getElementById('usage-progress');
    const blockedOverlay = document.getElementById('blocked-overlay');
    const blockedReason = document.getElementById('blocked-reason');

    const rankColors = {
        'DEVELOPER': 'var(--rank-dev)',
        'TESTER': 'var(--rank-tester)',     // YENİ
        'BANNED': 'var(--rank-banned)',     // YENİ
        'ADMIN': 'var(--rank-admin)',
        'SUPERVISOR': 'var(--rank-supervisor)',
        'SENIOR_MOD': 'var(--rank-senior)',
        'SUPER_MOD': 'var(--rank-super-mod)',
        'MODERATOR': 'var(--rank-mod)',
        'BLOCKED': 'var(--rank-blocked)',
        'DEFAULT': 'var(--text-sub)'
    };

    chrome.runtime.sendMessage({ action: "getUserStats" }, (response) => {
        if (!response || !response.userId) {
            rankLabel.textContent = "Technopat Sosyal'e Giriş Yapın";
            userIdDisplay.textContent = 'ID: ---';
            usageText.textContent = 'Veri Yok';
            
            statusCard.classList.add('login-required');
            usageProgress.style.width = '0%';
            
            statusCard.addEventListener('click', () => {
                chrome.tabs.create({ url: 'https://www.technopat.net/sosyal/' });
            });
            return;
        }

        statusCard.classList.remove('login-required');
        rankLabel.textContent = response.label;
        userIdDisplay.textContent = `ID: ${response.userId}`;

        const colorVar = rankColors[response.rank] || rankColors['DEFAULT'];
        rankDisplay.style.color = colorVar;
        usageProgress.style.backgroundColor = colorVar;

        if (response.limit === null || response.limit === Infinity) {
            usageText.textContent = `Kullanılan: ${response.usage} / Sınırsız`;
            usageProgress.style.width = '100%'; 
        } else {
            usageText.textContent = `Kullanılan: ${response.usage} / ${response.limit}`;
            
            let percent = response.limit > 0 ? (response.usage / response.limit) * 100 : 0;
            if (percent > 100) percent = 100;
            usageProgress.style.width = `${percent}%`;

            if (response.usage >= response.limit) {
                blockedOverlay.style.display = 'flex';
                blockedReason.textContent = 'Günlük limit doldu.';
                disableInputs();
                usageProgress.style.backgroundColor = 'var(--rank-blocked)'; 
            }
        }

        // BANNED veya BLOCKED durumu
        if (response.rank === 'BANNED' || response.rank === 'BLOCKED') {
             blockedOverlay.style.display = 'flex';
             blockedReason.textContent = response.rank === 'BANNED' ? 'Hesabınız Yasaklandı' : 'Yetkisiz Rütbe';
             disableInputs();
             rankDisplay.style.color = 'var(--rank-blocked)';
             usageProgress.style.backgroundColor = 'var(--rank-blocked)';
        }
    });

    function disableInputs() {
        document.querySelectorAll('button, input, select, textarea').forEach(el => {
            el.disabled = true;
        });
    }

    const tabs = document.querySelectorAll('.nav-segment');
    const pages = document.querySelectorAll('.page');

    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            tabs.forEach(t => t.classList.remove('active'));
            pages.forEach(p => p.classList.remove('active'));
            
            tab.classList.add('active');
            const targetId = tab.dataset.tab;
            document.getElementById(targetId).classList.add('active');
        });
    });

    const tasks = ['correctText', 'editTitle', 'generateTitles', 'correctCustomFields'];
    
    const ui = {
        apiInput: document.getElementById('api-key-input'),
        apiAddBtn: document.getElementById('add-key-button'),
        apiList: document.getElementById('api-key-list'),
        modelStatus: document.getElementById('model-status'),
        refreshBtn: document.getElementById('refresh-models-btn'),
        resetPromptsBtn: document.getElementById('reset-prompts-button'),
        
        settings: {
            enableTitleFeatures: document.getElementById('enable-title-features'),
            titleCount: document.getElementById('title-count'), 
            correctCustomFields: document.getElementById('correct-custom-fields'),
            enableTopicLimit: document.getElementById('enable-topic-limit'),
            enableVerboseLogging: document.getElementById('enable-verbose-logging'),
            buttonPosition: document.querySelectorAll('input[name="buttonPosition"]'),
            
            enableImageEditor: document.getElementById('enable-image-editor'), 
            enableImagePreview: document.getElementById('enable-image-preview'), 

            useBold: document.getElementById('use-bold'),
            useItalic: document.getElementById('use-italic'),
            useUnderline: document.getElementById('use-underline'),
            useCode: document.getElementById('use-code'),
            useSpoiler: document.getElementById('use-spoiler'),
            useLists: document.getElementById('use-lists'),
        },
        // Limit UI Elements
        limitUI: {
            exclusionsList: document.getElementById('exclusions-list'),
            exclusionInput: document.getElementById('exclusion-input'),
            addExclusionBtn: document.getElementById('add-exclusion-btn'),
            
            groupsContainer: document.getElementById('groups-list-container'),
            newGroupName: document.getElementById('new-group-name'),
            createGroupBtn: document.getElementById('create-group-btn'),
            resetLimitsBtn: document.getElementById('reset-limits-btn')
        },
        models: {},
        thinking: {},
        prompts: {
            correctText: document.getElementById('prompt-correct-text'),
            editTitle: document.getElementById('prompt-edit-title'),
            generateTitles: document.getElementById('prompt-generate-titles'),
            correctCustomFields: document.getElementById('prompt-correct-custom-fields'),
            fmtBold: document.getElementById('prompt-fmt-bold'),
            fmtItalic: document.getElementById('prompt-fmt-italic'),
            fmtUnderline: document.getElementById('prompt-fmt-underline'),
            fmtCode: document.getElementById('prompt-fmt-code'),
            fmtLists: document.getElementById('prompt-fmt-lists'),
            fmtSpoiler: document.getElementById('prompt-fmt-spoiler')
        }
    };

    tasks.forEach(task => {
        ui.models[task] = document.getElementById(`model-${task}`);
        ui.thinking[task] = document.getElementById(`thinking-${task}`);
        
        if(ui.models[task]) ui.models[task].addEventListener('change', saveSettings);
        if(ui.thinking[task]) ui.thinking[task].addEventListener('change', saveSettings);
    });

    Object.values(ui.settings).forEach(el => {
        if (el instanceof NodeList) {
            el.forEach(radio => radio.addEventListener('change', saveSettings));
        } else if (el) {
            // Textareas için input event, diğerleri için change
            if(el.tagName === 'TEXTAREA') {
                el.addEventListener('input', saveSettings);
            } else {
                el.addEventListener('change', saveSettings);
            }
        }
    });

    Object.values(ui.prompts).forEach(area => {
        if(area) area.addEventListener('input', savePrompts);
    });

    let apiKeys = [];
    let currentSettings = {};
    let modelFetchGeneration = 0;
    let promptSaveTimer = null;
    let lastRequestedSettingsJson = '';

    // [YENİ] Default Limit Configs (Updated)
    const DEFAULT_LIMIT_GROUPS = [
        {
            name: "Telefon Tavsiyeleri",
            categories: ["Telefon Tavsiyeleri", "Android", "Samsung", "Xiaomi", "Huawei", "Oppo", "Realme", "Diğer Markalar", "iPhone", "iPhone X", "iPhone 11", "iPhone 12", "iPhone 13", "iPhone 14", "iPhone 15", "iPhone 16", "Diğer iPhone Modelleri", "Diğer Cep Telefonları"]
        },
        {
            name: "Tabletler",
            categories: ["Tabletler", "iPad", "Galaxy Tab", "Matepad", "Lenovo Tab"]
        },
        {
            name: "Masaüstü Bilgisayar",
            categories: ["Masaüstü Bilgisayarlar", "Marka ve Hazır Bilgisayarlar", "Bilgisayar Toplama"]
        },
        {
            name: "Dizüstü Bilgisayarlar",
            categories: ["Dizüstü Bilgisayarlar", "Ultrabook", "Oyuncu Laptopu", "MacBook", "MacBook Air", "MacBook Pro"]
        },
        {
            name: "Kulaklıklar",
            categories: ["Kulaklıklar ve Mikrofonlar", "Oyuncu Kulaklığı"]
        }
    ];

    const DEFAULT_EXCLUSIONS = [
        "Technopat",
        "Moderatör Günlüğü",
        "Yönetim önerileri",
        "Yönetim hata bildirimleri",
        "Silinen konular",
        "Sosyal Hata Bildirimleri",
        "Çözülen hata bildirimleri",
        "Sosyal Önerileri",
        "Kapalı Öneriler",
        "İndirim Köşesi",
        "Oyun İndirimleri",
        "Sonlanan İndirim ve Kampanyalar",
        "Kullanıcı İncelemeleri",
        "Kullanıcı Haberleri",
        "Oyun Haberleri",
        "Oyun İncelemeleri",
        "İkinci El Alım Satım İlanları",
        "Hizmet İlanları",
        "Mizah ve Eğlence",
        "Konu Dışı",
        "Dünya ve Türkiye Gündemi",
        "Dilimin Ucunda"
    ];

    async function initializePopupState() {
        const result = await chrome.storage.sync.get(['settings', 'prompts', 'devMode']);
        const savedSettings = result.settings && typeof result.settings === 'object' ? result.settings : {};
        currentSettings = {
            enableTitleFeatures: true,
            titleCount: 4,
            correctCustomFields: true,
            enableTopicLimit: true,
            enableVerboseLogging: false,
            buttonPosition: 'title',
            enableImageEditor: true,
            enableImagePreview: true,
            limitGroups: JSON.parse(JSON.stringify(DEFAULT_LIMIT_GROUPS)),
            limitExclusions: [...DEFAULT_EXCLUSIONS],
            customGroups: '',
            excludedCategories: '',
            useBold: false,
            useItalic: false,
            useUnderline: false,
            useCode: false,
            useSpoiler: false,
            useLists: false,
            modelConfigs: {},
            ...savedSettings
        };
        lastRequestedSettingsJson = JSON.stringify(savedSettings);

        const normalizedGroups = Array.isArray(currentSettings.limitGroups)
            ? currentSettings.limitGroups
                .filter(group => group && typeof group === 'object')
                .map(group => ({
                    name: String(group.name || '').trim(),
                    categories: Array.isArray(group.categories)
                        ? group.categories.map(value => String(value || '').trim()).filter(Boolean)
                        : []
                }))
                .filter(group => group.name)
            : [];
        currentSettings.limitGroups = normalizedGroups.length > 0
            ? normalizedGroups
            : JSON.parse(JSON.stringify(DEFAULT_LIMIT_GROUPS));
        currentSettings.limitExclusions = Array.isArray(currentSettings.limitExclusions)
            ? currentSettings.limitExclusions.map(value => String(value || '').trim()).filter(Boolean)
            : [...DEFAULT_EXCLUSIONS];
        currentSettings.buttonPosition = ['title', 'panel'].includes(currentSettings.buttonPosition)
            ? currentSettings.buttonPosition
            : 'title';
        currentSettings.titleCount = Math.max(1, Math.min(5, Number.parseInt(currentSettings.titleCount, 10) || 4));
        currentSettings.modelConfigs = currentSettings.modelConfigs && typeof currentSettings.modelConfigs === 'object'
            ? currentSettings.modelConfigs
            : {};

        // Remove legacy non-OpenAI selections while preserving valid OpenAI/dev choices.
        const migratedModelConfigs = {};
        for (const task of tasks) {
            const config = currentSettings.modelConfigs[task];
            if (!config || typeof config !== 'object') continue;
            const provider = inferProviderFromModel(config.model);
            if (provider === PROVIDERS.OPENAI || provider === 'dev') {
                migratedModelConfigs[task] = { ...config, provider };
            }
        }
        currentSettings.modelConfigs = migratedModelConfigs;
        delete currentSettings.selectedModel;

        const normalizedSettingsJson = JSON.stringify(currentSettings);
        if (normalizedSettingsJson !== JSON.stringify(savedSettings)) {
            await chrome.storage.sync.set({ settings: currentSettings });
        }
        lastRequestedSettingsJson = normalizedSettingsJson;

        devMode = Boolean(result.devMode);
        toggleDevUI(devMode);

        apiKeys = await loadProviderKeys();
        const prompts = mergePrompts(result.prompts);

        // Keep shared prompt defaults present in storage so content scripts can use
        // formatting instructions even on a fresh installation.
        if (JSON.stringify(prompts) !== JSON.stringify(result.prompts || {})) {
            await chrome.storage.sync.set({ prompts });
        }

        fillUI(currentSettings, prompts);
        renderLimitManagementUI();
        renderApiKeys();
        await fetchAndPopulateModels();
        loadShortcuts();
    }

    initializePopupState().catch(error => {
        console.error('Popup başlatılamadı:', error);
        if (ui.modelStatus) ui.modelStatus.textContent = `Başlatma hatası: ${error.message}`;
    });

    function fillUI(settings, prompts) {
        ui.settings.enableTitleFeatures.checked = settings.enableTitleFeatures;
        ui.settings.titleCount.value = settings.titleCount || 4;
        ui.settings.correctCustomFields.checked = settings.correctCustomFields;
        ui.settings.enableTopicLimit.checked = settings.enableTopicLimit;
        ui.settings.enableVerboseLogging.checked = settings.enableVerboseLogging;

        const radio = document.querySelector(`input[name="buttonPosition"][value="${settings.buttonPosition}"]`);
        if(radio) radio.checked = true;

        if(ui.settings.enableImageEditor) ui.settings.enableImageEditor.checked = settings.enableImageEditor;
        if(ui.settings.enableImagePreview) ui.settings.enableImagePreview.checked = settings.enableImagePreview;

        ui.settings.useBold.checked = settings.useBold;
        ui.settings.useItalic.checked = settings.useItalic;
        ui.settings.useUnderline.checked = settings.useUnderline;
        ui.settings.useCode.checked = settings.useCode;
        ui.settings.useSpoiler.checked = settings.useSpoiler;
        ui.settings.useLists.checked = settings.useLists;

        tasks.forEach(task => {
            const config = settings.modelConfigs?.[task];
            if (config && config.useThinking !== undefined) {
                ui.thinking[task].checked = config.useThinking;
            }
        });

        for(const k in ui.prompts) {
            if(ui.prompts[k]) ui.prompts[k].value = prompts[k] || DEFAULT_PROMPTS[k];
        }
    }

    // --- [YENİ] Limit Management Logic ---

    function renderLimitManagementUI() {
        renderExclusions();
        renderGroups();
    }

    // 1. Exclusions Renderer
    function renderExclusions() {
        ui.limitUI.exclusionsList.innerHTML = '';
        currentSettings.limitExclusions.forEach((ex, index) => {
            const chip = document.createElement('div');
            chip.className = 'tag-chip';
            const text = document.createElement('span');
            text.textContent = ex;
            const remove = document.createElement('span');
            remove.className = 'remove-tag';
            remove.dataset.idx = String(index);
            remove.textContent = '×';
            chip.append(text, document.createTextNode(' '), remove);
            
            remove.addEventListener('click', () => {
                currentSettings.limitExclusions.splice(index, 1);
                saveSettings();
                renderExclusions();
            });
            
            ui.limitUI.exclusionsList.appendChild(chip);
        });
    }

    // 2. Add Exclusion Logic
    ui.limitUI.addExclusionBtn.addEventListener('click', () => {
        const val = ui.limitUI.exclusionInput.value.trim();
        if (val && !currentSettings.limitExclusions.includes(val)) {
            currentSettings.limitExclusions.push(val);
            ui.limitUI.exclusionInput.value = '';
            saveSettings();
            renderExclusions();
        }
    });
    
    ui.limitUI.exclusionInput.addEventListener('keydown', (e) => {
        if(e.key === 'Enter') ui.limitUI.addExclusionBtn.click();
    });

    // 3. Groups Renderer
    function renderGroups() {
        ui.limitUI.groupsContainer.innerHTML = '';
        
        currentSettings.limitGroups.forEach((group, gIndex) => {
            const block = document.createElement('div');
            block.className = 'group-block';
            
            // Header
            const header = document.createElement('div');
            header.className = 'group-header';
            const groupName = document.createElement('span');
            groupName.textContent = group.name;
            const deleteGroup = document.createElement('button');
            deleteGroup.className = 'icon-btn-small delete-group';
            deleteGroup.title = 'Grubu Sil';
            deleteGroup.textContent = '×';
            header.append(groupName, deleteGroup);
            deleteGroup.addEventListener('click', () => {
                if(confirm(`"${group.name}" grubunu silmek istediğine emin misin?`)) {
                    currentSettings.limitGroups.splice(gIndex, 1);
                    saveSettings();
                    renderGroups();
                }
            });
            block.appendChild(header);

            // Input Row
            const inputRow = document.createElement('div');
            inputRow.className = 'tag-input-row';
            inputRow.style.marginBottom = '6px';
            inputRow.innerHTML = `
                <input type="text" class="modern-input cat-input" placeholder="Kategori ekle...">
                <button class="m3-fab-micro add-cat-btn">+</button>
            `;
            
            const catInput = inputRow.querySelector('.cat-input');
            const addBtn = inputRow.querySelector('.add-cat-btn');
            
            const addCategory = () => {
                const val = catInput.value.trim();
                if (val && !group.categories.includes(val)) {
                    group.categories.push(val);
                    saveSettings();
                    renderGroups(); // Re-render to update chips
                }
            };
            
            addBtn.addEventListener('click', addCategory);
            catInput.addEventListener('keydown', (e) => {
                if(e.key === 'Enter') addCategory();
            });
            
            block.appendChild(inputRow);

            // Chips Container
            const chipsWrap = document.createElement('div');
            chipsWrap.className = 'tags-wrapper';
            
            group.categories.forEach((cat, cIndex) => {
                const chip = document.createElement('div');
                chip.className = 'tag-chip';
                const text = document.createElement('span');
                text.textContent = cat;
                const remove = document.createElement('span');
                remove.className = 'remove-tag';
                remove.textContent = '×';
                chip.append(text, document.createTextNode(' '), remove);
                remove.addEventListener('click', () => {
                    group.categories.splice(cIndex, 1);
                    saveSettings();
                    renderGroups();
                });
                chipsWrap.appendChild(chip);
            });
            
            block.appendChild(chipsWrap);
            ui.limitUI.groupsContainer.appendChild(block);
        });
    }

    // 4. Create Group Logic
    ui.limitUI.createGroupBtn.addEventListener('click', () => {
        const name = ui.limitUI.newGroupName.value.trim();
        if (name) {
            // Check duplicate names
            if (currentSettings.limitGroups.some(g => g.name.toLowerCase() === name.toLowerCase())) {
                alert("Bu isimde bir grup zaten var.");
                return;
            }
            
            currentSettings.limitGroups.push({ name: name, categories: [] });
            ui.limitUI.newGroupName.value = '';
            saveSettings();
            renderGroups();
        }
    });
    
    ui.limitUI.newGroupName.addEventListener('keydown', (e) => {
        if(e.key === 'Enter') ui.limitUI.createGroupBtn.click();
    });

    // 5. Reset Limits Logic
    ui.limitUI.resetLimitsBtn.addEventListener('click', () => {
        if(confirm("Varsayılan limit gruplarına ve muafiyetlere dönmek istediğine emin misin?")) {
            currentSettings.limitGroups = JSON.parse(JSON.stringify(DEFAULT_LIMIT_GROUPS));
            currentSettings.limitExclusions = [...DEFAULT_EXCLUSIONS];
            saveSettings();
            renderLimitManagementUI();
        }
    });


    async function getCachedProviderModels(provider, keyFingerprint) {
        try {
            const cacheKey = `modelListCache:${provider}`;
            const cached = await chrome.storage.session.get(cacheKey);
            const entry = cached[cacheKey];
            if (entry?.keyFingerprint === keyFingerprint &&
                Date.now() - Number(entry.fetchedAt || 0) < MODEL_CACHE_TTL_MS &&
                Array.isArray(entry.models)) {
                return entry.models;
            }
        } catch {
            // Cache is an optimization; a storage failure must not block model discovery.
        }
        return null;
    }

    async function cacheProviderModels(provider, keyFingerprint, models) {
        try {
            const cacheKey = `modelListCache:${provider}`;
            await chrome.storage.session.set({
                [cacheKey]: { keyFingerprint, fetchedAt: Date.now(), models }
            });
        } catch {
            // Cache is optional.
        }
    }

    async function fetchModelsForProvider(provider, options = {}) {
        const keys = apiKeys.filter(entry => entry.provider === provider);
        if (keys.length === 0) return { models: [], error: null };
        const keyFingerprint = keys.map(entry => entry.id).sort().join('|');
        if (options.forceRefresh !== true) {
            const cachedModels = await getCachedProviderModels(provider, keyFingerprint);
            if (cachedModels) return { models: cachedModels, error: null, cached: true };
        }

        let lastError = null;
        for (const entry of keys) {
            try {
                const models = (await listOpenAIModels(entry.key)).map(model => ({ ...model, provider }));
                if (models.length > 0) {
                    await cacheProviderModels(provider, keyFingerprint, models);
                    return { models, error: null };
                }
            } catch (error) {
                lastError = error;
                console.warn(`${providerLabel(provider)} model listesi ${maskApiKey(entry.key)} ile alınamadı:`, error.message);
            }
        }
        return { models: [], error: lastError };
    }

    function modelSort(a, b) {
        const priority = id => {
            const value = id.toLowerCase();
            if (value === 'gpt-5.6-luna') return 1000;
            if (value === 'gpt-5.6-terra') return 990;
            if (value === 'gpt-5.6' || value === 'gpt-5.6-sol') return 980;
            if (value.startsWith('gpt-5.6')) return 970;
            if (value.startsWith('gpt-5')) return 900;
            if (value.startsWith('gpt-4.1')) return 850;
            return 0;
        };
        return priority(b.id) - priority(a.id) || b.id.localeCompare(a.id);
    }

    function appendProviderGroup(select, label, models, provider) {
        if (models.length === 0) return;
        const group = document.createElement('optgroup');
        group.label = label;
        models.sort(modelSort).forEach(model => {
            const option = document.createElement('option');
            option.value = model.id;
            option.dataset.provider = provider;
            option.textContent = model.displayName || model.id;
            group.appendChild(option);
        });
        select.appendChild(group);
    }

    function pickDefaultOption(select, task) {
        const options = Array.from(select.options).filter(option => !option.disabled);
        const find = predicate => options.find(predicate);
        const openai = value => find(option => option.dataset.provider === PROVIDERS.OPENAI && option.value === value);

        if (task === 'generateTitles') {
            return openai('gpt-5.6-terra') || openai('gpt-5.6-luna') || openai('gpt-5.6') || options[0];
        }
        if (task === 'editTitle') {
            return openai('gpt-5.6-luna') || openai('gpt-5.6-terra') || openai('gpt-5.6') || options[0];
        }
        return openai('gpt-5.6-luna') || openai('gpt-5.6-terra') || openai('gpt-5.6') || options[0];
    }

    async function fetchAndPopulateModels(options = {}) {
        const fetchGeneration = ++modelFetchGeneration;
        tasks.forEach(task => { if (ui.models[task]) ui.models[task].disabled = true; });
        ui.modelStatus.textContent = '';

        if (apiKeys.length === 0) {
            setAllModelsMessage('API anahtarı ekleyin');
            return;
        }

        setAllModelsMessage('Yükleniyor...');
        const openAIResult = await fetchModelsForProvider(PROVIDERS.OPENAI, options);
        if (fetchGeneration !== modelFetchGeneration) return;

        const openAIModels = openAIResult.models;
        const hasModels = openAIModels.length > 0;

        if (!hasModels && !devMode) {
            setAllModelsMessage('Model alınamadı');
            ui.modelStatus.textContent = openAIResult.error?.message || 'OpenAI API anahtarınızı ve faturalandırmayı kontrol edin.';
            return;
        }

        tasks.forEach(task => {
            const select = ui.models[task];
            select.replaceChildren();

            if (devMode) {
                const devGroup = document.createElement('optgroup');
                devGroup.label = 'Geliştirici';
                for (const [value, label] of [
                    ['console-log', '🛠 Konsol Log (Sadece Log)'],
                    ['manual-input', '🛠 Manuel Giriş (Mock API)']
                ]) {
                    const option = document.createElement('option');
                    option.value = value;
                    option.dataset.provider = 'dev';
                    option.textContent = label;
                    devGroup.appendChild(option);
                }
                select.appendChild(devGroup);
            }

            appendProviderGroup(select, 'OpenAI', openAIModels, PROVIDERS.OPENAI);

            const savedConfig = currentSettings.modelConfigs?.[task] || {};
            const savedProvider = savedConfig.provider || inferProviderFromModel(savedConfig.model);
            let savedOption = Array.from(select.options).find(option =>
                option.value === savedConfig.model && (savedProvider === 'unknown' || !savedProvider || option.dataset.provider === savedProvider)
            );

            // Geçici bir model-listesi/API hatası, kullanıcının kayıtlı seçimini sessizce
            // başka sağlayıcıyla değiştirmesin. Seçimi görünür bir placeholder olarak koru.
            const canPreserveUnavailable = savedProvider === PROVIDERS.OPENAI || (savedProvider === 'dev' && devMode);
            if (!savedOption && savedConfig.model && canPreserveUnavailable) {
                const savedGroup = document.createElement('optgroup');
                savedGroup.label = 'Kayıtlı seçim';
                savedOption = document.createElement('option');
                savedOption.value = savedConfig.model;
                savedOption.dataset.provider = savedProvider;
                savedOption.textContent = `${savedConfig.model} (şu an listede yok)`;
                savedGroup.appendChild(savedOption);
                select.appendChild(savedGroup);
            }

            const selected = savedOption || pickDefaultOption(select, task);
            if (selected) select.value = selected.value;
            select.disabled = select.options.length === 0;
        });

        ui.modelStatus.textContent = openAIModels.length > 0
            ? `${openAIModels.length} OpenAI modeli bulundu.`
            : 'OpenAI model listesi alınamadı.';

        saveSettings();
    }

    function setAllModelsMessage(message) {
        tasks.forEach(task => {
            const select = ui.models[task];
            select.replaceChildren();
            const option = document.createElement('option');
            option.value = '';
            option.textContent = message;
            select.appendChild(option);
            select.disabled = true;
        });
    }

    function saveSettings() {
        const newSettings = {
            ...currentSettings,
            enableTitleFeatures: ui.settings.enableTitleFeatures.checked,
            titleCount: Math.max(1, Math.min(5, parseInt(ui.settings.titleCount.value, 10) || 4)),
            correctCustomFields: ui.settings.correctCustomFields.checked,
            enableTopicLimit: ui.settings.enableTopicLimit.checked,
            enableVerboseLogging: ui.settings.enableVerboseLogging.checked, 
            buttonPosition: document.querySelector('input[name="buttonPosition"]:checked').value,
            
            enableImageEditor: ui.settings.enableImageEditor ? ui.settings.enableImageEditor.checked : true,
            enableImagePreview: ui.settings.enableImagePreview ? ui.settings.enableImagePreview.checked : true,

            // New Settings (Directly from memory as they are updated by UI functions)
            limitGroups: currentSettings.limitGroups,
            limitExclusions: currentSettings.limitExclusions,

            useBold: ui.settings.useBold.checked,
            useItalic: ui.settings.useItalic.checked,
            useUnderline: ui.settings.useUnderline.checked,
            useCode: ui.settings.useCode.checked,
            useSpoiler: ui.settings.useSpoiler.checked,
            useLists: ui.settings.useLists.checked,
            
            modelConfigs: { ...(currentSettings.modelConfigs || {}) }
        };

        tasks.forEach(task => {
            const selectedOption = ui.models[task].selectedOptions?.[0];
            const model = ui.models[task].value;
            newSettings.modelConfigs[task] = {
                model,
                provider: selectedOption?.dataset?.provider || inferProviderFromModel(model),
                useThinking: ui.thinking[task].checked
            };
        });

        const serializedSettings = JSON.stringify(newSettings);
        currentSettings = newSettings;
        if (serializedSettings === lastRequestedSettingsJson) return;
        lastRequestedSettingsJson = serializedSettings;
        chrome.storage.sync.set({ settings: newSettings }).catch(error => {
            lastRequestedSettingsJson = '';
            ui.modelStatus.textContent = `Ayarlar kaydedilemedi: ${error.message}`;
        });
    }

    function collectPrompts() {
        const p = {};
        for(const k in ui.prompts) p[k] = ui.prompts[k].value;
        return p;
    }

    function persistPrompts() {
        promptSaveTimer = null;
        chrome.storage.sync.set({ prompts: collectPrompts() }).catch(error => {
            ui.modelStatus.textContent = `Komutlar kaydedilemedi: ${error.message}`;
        });
    }

    function savePrompts(options = {}) {
        if (promptSaveTimer) clearTimeout(promptSaveTimer);
        if (options?.immediate === true) persistPrompts();
        else promptSaveTimer = setTimeout(persistPrompts, 800);
    }

    window.addEventListener('pagehide', () => {
        if (promptSaveTimer) {
            clearTimeout(promptSaveTimer);
            persistPrompts();
        }
    });

    function renderApiKeys() {
        ui.apiList.replaceChildren();
        if (apiKeys.length === 0) {
            const empty = document.createElement('li');
            empty.className = 'api-empty-state';
            empty.textContent = 'Henüz anahtar eklenmemiş.';
            ui.apiList.appendChild(empty);
            return;
        }

        apiKeys.forEach((entry, idx) => {
            const li = document.createElement('li');

            const info = document.createElement('div');
            info.className = 'api-key-info';
            const badge = document.createElement('span');
            badge.className = `provider-badge provider-${entry.provider}`;
            badge.textContent = providerLabel(entry.provider);
            const code = document.createElement('span');
            code.className = 'key-code';
            code.textContent = maskApiKey(entry.key);
            info.append(badge, code);

            const deleteButton = document.createElement('button');
            deleteButton.className = 'delete-icon-btn';
            deleteButton.dataset.idx = String(idx);
            deleteButton.title = 'Sil';
            deleteButton.setAttribute('aria-label', 'API anahtarını sil');
            deleteButton.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
            deleteButton.addEventListener('click', async () => {
                try {
                    const nextKeys = apiKeys.filter((_, keyIndex) => keyIndex !== idx);
                    apiKeys = await saveProviderKeys(nextKeys);
                    renderApiKeys();
                    await fetchAndPopulateModels();
                } catch (error) {
                    ui.modelStatus.textContent = `API anahtarı silinemedi: ${error.message}`;
                }
            });

            li.append(info, deleteButton);
            ui.apiList.appendChild(li);
        });
    }

    ui.apiAddBtn.addEventListener('click', async () => {
        const value = ui.apiInput.value.trim();
        if (!value) return;

        const provider = detectApiProvider(value);
        if (provider === PROVIDERS.UNKNOWN) {
            ui.modelStatus.textContent = 'Geçerli bir OpenAI API anahtarı girin (sk- ile başlamalıdır).';
            return;
        }
        if (apiKeys.some(entry => entry.key === value)) {
            ui.modelStatus.textContent = 'Bu API anahtarı zaten kayıtlı.';
            return;
        }

        try {
            apiKeys = await saveProviderKeys([...apiKeys, { provider, key: value }]);
            ui.apiInput.value = '';
            renderApiKeys();
            await fetchAndPopulateModels();
        } catch (error) {
            ui.modelStatus.textContent = `API anahtarı kaydedilemedi: ${error.message}`;
        }
    });

    ui.apiInput.addEventListener('keydown', event => {
        if (event.key === 'Enter') ui.apiAddBtn.click();
    });

    if (ui.refreshBtn) ui.refreshBtn.addEventListener('click', () => {
        ui.modelStatus.textContent = 'Yenileniyor...';
        fetchAndPopulateModels({ forceRefresh: true });
    });
    
    if (ui.resetPromptsBtn) {
        ui.resetPromptsBtn.addEventListener('click', () => {
            if(confirm("Varsayılan ayarlara dönmek istiyor musunuz?")) {
                for(const k in ui.prompts) ui.prompts[k].value = DEFAULT_PROMPTS[k];
                savePrompts({ immediate: true });
            }
        });
    }

    async function loadShortcuts() {
        const kbd = document.getElementById('shortcut-correct-all');
        try {
            const cmds = await chrome.commands.getAll();
            const cmd = cmds.find(c => c.name === 'correct-all');
            if (cmd && kbd) kbd.textContent = cmd.shortcut || 'Yok';
        } catch {
            if (kbd) kbd.textContent = 'Alınamadı';
        }

        document.querySelector('.edit-link')?.addEventListener('click', (e) => {
            e.preventDefault();
            chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
        });
    }
});
