

// --- Global State & Configuration ---
let settings = {};
let prompts = {};
let initialSettingsLoaded = false;
const attachmentEnhancementControllers = new WeakMap();
let pageInitializationTimer = null;
let attachmentEnhancementTimer = null;
let topicCheckTimer = null;
let inPageAnnouncementChecked = false;
let lastReportedUserId;
let activeImageLoadController = null;
const DEFAULT_FORMATTING_PROMPTS = {
    fmtBold: "Metindeki marka/model isimlerini, hata kodlarını ve kritik teknik terimleri [B]...[/B] BBCode etiketleriyle kalın yap.",
    fmtItalic: "Vurgulanması gereken yan ifadeleri veya alıntıları [I]...[/I] BBCode etiketleriyle italik yap.",
    fmtUnderline: "Özellikle dikkat çekilmesi gereken uyarıları [U]...[/U] BBCode etiketleriyle altı çizili yap.",
    fmtCode: "Log kayıtlarını, hata çıktılarını ve kod parçalarını [CODE]...[/CODE] BBCode bloğu içine al.",
    fmtLists: "Sıralı adımları veya maddeleri [LIST]...[/LIST] BBCode etiketleriyle listele.",
    fmtSpoiler: "Sürprizbozan (spoiler) içeren kısımları [SPOILER]...[/SPOILER] BBCode etiketleriyle gizle."
};

function safeHttpUrl(value) {
    try {
        const url = new URL(String(value || ''), location.href);
        return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
    } catch {
        return null;
    }
}

function sanitizeServerTemplateHtml(html) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(String(html || ''), 'text/html');

    // Keep XenForo's data-* markup intact, but remove executable/embed surfaces.
    doc.querySelectorAll('script, iframe, object, embed, meta, base').forEach(el => el.remove());

    for (const el of doc.body.querySelectorAll('*')) {
        for (const attr of [...el.attributes]) {
            const name = attr.name.toLowerCase();
            if (name.startsWith('on')) {
                el.removeAttribute(attr.name);
                continue;
            }

            if (['href', 'src', 'action', 'formaction', 'xlink:href'].includes(name)) {
                const raw = attr.value.trim();
                if (raw.startsWith('#')) continue;
                const safe = safeHttpUrl(raw);
                if (safe) el.setAttribute(attr.name, safe);
                else el.removeAttribute(attr.name);
            }
        }
    }

    return doc.body.innerHTML;
}

function downloadBlob(blob, filename) {
    if (!(blob instanceof Blob)) return;
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename || 'download';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

function buildEditedPngName(filename, prefix = true) {
    const cleanName = String(filename || 'gorsel').trim().replace(/[\\/:*?"<>|]+/g, '_');
    const baseName = cleanName.replace(/\.[^.]+$/u, '') || 'gorsel';
    return `${prefix ? 'edited_' : ''}${baseName}.png`;
}

function closeEditorOverlay(overlay) {
    if (!overlay) return;
    if (typeof overlay.__tpCleanup === 'function') {
        overlay.__tpCleanup();
    } else {
        overlay.remove();
    }
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
}

function reportButtonOperation(button, success) {
    button?.dispatchEvent(new CustomEvent('tp-ai-operation-complete', {
        detail: { success: Boolean(success) }
    }));
}

// --- History Management (Multi-Editor Isolation) ---
// Her formun kendi geçmiş yığını vardır.
// WeakMap kullanıyoruz; form DOM'dan kalkınca history referansı otomatik temizlenir.
// WeakMap<FormElement, { stack: [], pointer: -1 }>
const editorHistoryMap = new WeakMap();

function getHistory(form) {
    if (!editorHistoryMap.has(form)) {
        editorHistoryMap.set(form, { stack: [], pointer: -1 });
    }
    return editorHistoryMap.get(form);
}

function pushToHistory(form, text, wasRich) {
    const hist = getHistory(form);
    
    // Eğer pointer ortadaysa, ileri kısmını sil (yeni dallanma)
    if (hist.pointer < hist.stack.length - 1) {
        hist.stack = hist.stack.slice(0, hist.pointer + 1);
    }
    
    // Son state ile aynıysa ekleme (gereksiz yığın)
    if (hist.stack.length > 0 && hist.stack[hist.pointer].text === text) {
        return;
    }

    hist.stack.push({ text, wasRich });
    hist.pointer++;
    
    // Limit history size
    if (hist.stack.length > 20) {
        hist.stack.shift();
        hist.pointer--;
    }
    
    updateUndoButtonVisibility(form);
}

function updateUndoButtonVisibility(form) {
    const container = form.querySelector('.tp-ai-corrector-container');
    if (!container) return;
    
    const undoBtn = container.querySelector('.tp-ai-action-button.undo');
    const diffBtn = container.querySelector('.tp-ai-action-button.diff');
    const hist = getHistory(form);

    // Undo için en az bir önceki state olmalı (pointer > 0)
    if (undoBtn) undoBtn.style.display = hist.pointer > 0 ? 'flex' : 'none';
    
    // Diff için de en az bir önceki state ile kıyaslama yapılabilmeli.
    // Yani pointer 0 (orijinal hal) ise diff butonu gizlenmeli.
    if (diffBtn) diffBtn.style.display = hist.pointer > 0 ? 'flex' : 'none';
}

const LIMIT_RULES = { LIMIT_DEFAULT: 4, DAYS_LOOKBACK: 30 };

function logDebug(message, ...args) {
    if (settings && settings.enableVerboseLogging) {
        console.log(`%c[TechnopatAI Debug]`, 'color: #90C46A; font-weight: bold;', message, ...args);
    }
}

// [YENİ] Detaylı Loglama (Table Format)
function logDetailedDebug(debugInfo) {
    if (!settings.enableVerboseLogging || !debugInfo) return;
    
    console.group(`%c[Technopat AI] Detailed Request: ${debugInfo.task}`, 'color: #90C46A; font-weight: bold;');
    
    console.log("%cTask & Config:", "color: #74c0fc; font-weight:bold");
    console.table({
        Task: debugInfo.task,
        Model: debugInfo.model,
        Timestamp: debugInfo.timestamp
    });
    
    console.log("%cPrompt:", "color: #e599f7; font-weight:bold");
    console.log(debugInfo.prompt);
    
    console.log("%cOriginal Text:", "color: #ffc9c9; font-weight:bold");
    console.log(debugInfo.originalText);
    
    if (debugInfo.rawResponse) {
        console.log("%cAI Response:", "color: #69db7c; font-weight:bold");
        console.log(debugInfo.rawResponse);
    }
    
    console.groupEnd();
}

// Load settings
(async function loadInitialSettings() {
    // [GÜNCELLENDİ] Kullanıcı Talebi Doğrultusunda Yeni Varsayılanlar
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

    const defaultSettings = {
        enableTitleFeatures: true, titleCount: 4, correctCustomFields: true, enableTopicLimit: true, enableVerboseLogging: false, buttonPosition: 'title',
        enableImageEditor: true, enableImagePreview: true,
        preferredDiffView: 'classic', diffRenderType: 'code',
        limitGroups: DEFAULT_LIMIT_GROUPS, limitExclusions: DEFAULT_EXCLUSIONS,
        useBold: false, useItalic: false, useUnderline: false, useCode: false, useSpoiler: false, useLists: false 
    };
    try {
        const data = await chrome.storage.sync.get(['settings', 'prompts']);
        settings = { ...defaultSettings, ...data.settings };
        prompts = data.prompts || {};

        if (!Array.isArray(settings.limitGroups)) settings.limitGroups = DEFAULT_LIMIT_GROUPS;
        if (!Array.isArray(settings.limitExclusions)) settings.limitExclusions = DEFAULT_EXCLUSIONS;
        logDebug("Ayarlar Yüklendi", settings);
    } catch (error) {
        settings = { ...defaultSettings };
        prompts = {};
        console.error('Technopat AI ayarları yüklenemedi; varsayılanlar kullanılıyor:', error);
    }
    initialSettingsLoaded = true;
    reinitializeUI();
})();

chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync') return;
    if (changes.settings) {
        settings = { ...settings, ...(changes.settings.newValue || {}) };
        if (!Array.isArray(settings.limitGroups)) settings.limitGroups = [];
        if (!Array.isArray(settings.limitExclusions)) settings.limitExclusions = [];
        logDebug("Ayarlar Değişti", settings);
        reinitializeUI();
    }
    if (changes.prompts) prompts = { ...prompts, ...changes.prompts.newValue };
});

function resetAttachmentEnhancements() {
    document.querySelectorAll('.js-attachmentFile.tp-enhanced').forEach(item => {
        attachmentEnhancementControllers.get(item)?.abort();
        attachmentEnhancementControllers.delete(item);
        item.classList.remove('tp-enhanced', 'tp-vertical-buttons');
        item.querySelectorAll('.tp-img-edit-btn').forEach(button => button.remove());
    });
    const tooltip = document.querySelector('.tp-img-preview-tooltip');
    if (tooltip) {
        tooltip.style.display = 'none';
        const image = tooltip.querySelector('img');
        if (image) image.removeAttribute('src');
    }
}

function reinitializeUI() {
    document.querySelectorAll('.tp-ai-corrector-section, .tp-ai-title-buttons, .tp-ai-options-panel').forEach(el => el.remove());
    resetAttachmentEnhancements();
    initializeOnPage();
    document.querySelectorAll('.block-row.js-inlineModContainer').forEach(row => {
        delete row.dataset.tpProcessed;
        row.classList.remove('tp-limit-violation-row', 'tp-limit-history-row', 'tp-duplicate-row');
        row.style.removeProperty('border-left');
        row.querySelectorAll('.tp-limit-warning-badge, .tp-duplicate-warning-badge').forEach(b => b.remove());
    });
    if (settings.enableTopicLimit) checkLimitsAndDuplicates();
}

// --- Bridge Communication ---
function injectBridgeScript() {
    if (document.getElementById('tp-ai-inject')) return;
    const script = document.createElement('script');
    script.id = 'tp-ai-inject';
    script.src = chrome.runtime.getURL('content/inject.js');
    script.onload = function() { this.remove(); };
    (document.head || document.documentElement).appendChild(script);
}

function requestPageScript(action, payload = {}) {
    return new Promise((resolve) => {
        const reqId = globalThis.crypto?.randomUUID
            ? globalThis.crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        let settled = false;
        let timeoutId = null;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            window.removeEventListener('message', handler);
            if (timeoutId) clearTimeout(timeoutId);
            resolve(value);
        };
        const handler = (event) => {
            if (event.source !== window || event.origin !== location.origin) return;
            if (event.data?.source === 'TP_AI_PAGE_SCRIPT' && event.data.reqId === reqId) {
                finish(event.data);
            }
        };
        window.addEventListener('message', handler);
        timeoutId = setTimeout(() => finish({ error: 'TIMEOUT_BRIDGE' }), 6000);
        window.postMessage({ source: 'TP_AI_CONTENT_SCRIPT', action, reqId, ...payload }, location.origin);
    });
}

// --- UI Creation ---
function createAiSectionElement(form) {
    const dl = document.createElement('dl');
    dl.className = 'formRow formRow--fullWidth formRow--noLabel tp-ai-corrector-section';
    const dd = document.createElement('dd');
    dd.innerHTML = `<h4 class="block-textHeader">AI Asistan</h4>`;
    const container = document.createElement('div');
    container.className = 'tp-ai-corrector-container';

    const pipelineButton = document.createElement('button');
    pipelineButton.type = 'button';
    pipelineButton.className = 'button button--icon tp-ai-pipeline-button';
    pipelineButton.innerHTML = `<i class="fa fa-bolt" aria-hidden="true"></i><span class="button-text">Akıllı Düzelt</span>`;
    pipelineButton.title = "Başlık, metin ve kutucukları sırayla düzeltir";
    pipelineButton.addEventListener('click', () => runCorrectionPipeline(form, pipelineButton));
    container.appendChild(pipelineButton);

    const aiButton = document.createElement('button');
    aiButton.type = 'button';
    aiButton.className = 'button button--icon tp-ai-correct-button';
    aiButton.innerHTML = `<i class="fa fa-magic" aria-hidden="true"></i><span class="button-text">AI ile Metni Düzelt</span>`;
    aiButton.addEventListener('click', handleCorrectText);
    container.appendChild(aiButton);

    const undoButton = document.createElement('button');
    undoButton.type = 'button';
    undoButton.className = 'tp-ai-action-button undo';
    undoButton.innerHTML = `<i class="fa fa-undo" aria-hidden="true"></i> Geri Al`;
    undoButton.title = "Son düzeltmeyi geri al (Ctrl+Z)";
    undoButton.style.display = 'none';
    undoButton.addEventListener('click', handleUndo);
    container.appendChild(undoButton);

    const diffButton = document.createElement('button');
    diffButton.type = 'button';
    diffButton.className = 'tp-ai-action-button diff';
    diffButton.innerHTML = `<i class="fa fa-exchange" aria-hidden="true"></i> Farklar`;
    diffButton.title = "Yapılan değişiklikleri göster";
    diffButton.style.display = 'none';
    diffButton.addEventListener('click', handleDiffView);
    container.appendChild(diffButton);

    const optionsButton = document.createElement('button');
    optionsButton.type = 'button';
    optionsButton.className = 'button button--icon tp-ai-options-button';
    optionsButton.innerHTML = `<i class="fa fa-ellipsis-v" aria-hidden="true"></i>`;
    optionsButton.addEventListener('click', (e) => toggleOptionsPanel(e, form));
    container.appendChild(optionsButton);
    
    if (settings.correctCustomFields) {
        const customFieldsButton = document.createElement('button');
        customFieldsButton.type = 'button';
        customFieldsButton.className = 'button button--icon tp-ai-custom-fields-button';
        customFieldsButton.innerHTML = `<i class="fa fa-list-alt" aria-hidden="true"></i><span class="button-text">Kutucukları Düzelt</span>`;
        customFieldsButton.addEventListener('click', handleCorrectCustomFieldsClick);
        container.appendChild(customFieldsButton);
    }

    if (settings.enableTitleFeatures && settings.buttonPosition === 'panel') {
        const [editButton, generateButton] = createTitleButtons();
        container.appendChild(editButton);
        container.appendChild(generateButton);
    }
    
    dd.appendChild(container);
    dl.appendChild(document.createElement('dt'));
    dl.appendChild(dd);
    return dl;
}

function createTitleButtons() {
    const editButton = document.createElement('button');
    editButton.type = 'button';
    editButton.className = 'tp-ai-title-button tp-ai-edit-title-button';
    editButton.title = 'Başlığı Düzelt';
    editButton.innerHTML = '<i class="fa fa-pencil" aria-hidden="true"></i>';
    if (settings.buttonPosition === 'panel') editButton.innerHTML += ' <span class="button-text-panel">Başlığı Düzelt</span>';
    editButton.addEventListener('click', handleEditTitle);
    
    const generateButton = document.createElement('button');
    generateButton.type = 'button';
    generateButton.className = 'tp-ai-title-button tp-ai-generate-title-button';
    generateButton.title = 'Başlık Oluştur';
    generateButton.innerHTML = '<i class="fa fa-lightbulb-o" aria-hidden="true"></i>';
    if (settings.buttonPosition === 'panel') generateButton.innerHTML += ' <span class="button-text-panel">Başlık Oluştur</span>';
    generateButton.addEventListener('click', handleGenerateTitles);

    return [editButton, generateButton];
}

function addTitleButtonsToTitle(titleInput) {
    if (titleInput.parentElement.querySelector('.tp-ai-title-buttons') || !settings.enableTitleFeatures || settings.buttonPosition !== 'title') return;
    const buttonGroup = document.createElement('div');
    buttonGroup.className = 'tp-ai-title-buttons';
    const [editButton, generateButton] = createTitleButtons();
    buttonGroup.appendChild(editButton);
    buttonGroup.appendChild(generateButton);
    titleInput.parentElement.style.position = 'relative'; 
    titleInput.parentElement.appendChild(buttonGroup);
}

function handleDevModeLog(data) {
    console.group(`%c[Technopat AI] Dev Mode: ${data.task}`, 'color: #fab005; font-weight: bold;');
    console.log(data);
    console.groupEnd();
    showToast('🛠 Geliştirici Modu: Loglar F12 konsoluna yazıldı.', 'info');
}

/**
 * Finds the correct textarea ID associated with a form.
 * Ensures the textarea has an ID for the bridge to find.
 */
function findTextareaId(form) {
    if (!form) return null;

    // XenForo'da textarea adları/formları değişebiliyor; bu yüzden daha esnek tespit.
    const textareas = Array.from(form.querySelectorAll('textarea'));
    let target =
        textareas.find(el => el.classList.contains('js-editor') && el.name === 'message') ||
        textareas.find(el => el.name === 'message') ||
        textareas.find(el => el.classList.contains('js-editor')) ||
        textareas.find(el => (el.name || '').toLowerCase().includes('message')) ||
        textareas.find(el => (el.id || '').toLowerCase().includes('message'));

    // Bazı sayfalarda textarea formun dışında render edilebiliyor; tekil editor fallback'i.
    if (!target) {
        const globalEditors = Array.from(document.querySelectorAll('textarea.js-editor, textarea[name="message"], textarea[name*="message"]'));
        if (globalEditors.length === 1) target = globalEditors[0];
    }

    if (target) {
        if (!target.id) {
            target.id = 'tp-editor-' + Math.random().toString(36).substr(2, 9);
        }
        return target.id;
    }
    return null;
}

// --- Event Handlers (Text Correction) ---

async function handleCorrectText(event) {
    const button = event.currentTarget;
    const form = button.closest('form');
    if (!form) {
        reportButtonOperation(button, false);
        return;
    }
    let operationSuccess = false;
    
    const editorId = findTextareaId(form);
    if (!editorId) {
        console.warn("Editor ID bulunamadı, textarea fallback kullanılacak.");
    }

    logDebug(`Düzeltme İşlemi Başlatıldı. ID: ${editorId}`);
    setButtonLoading(button, true, 'Düzeltiliyor...');

    try {
        let originalText = "";
        let wasRich = false;
        if (editorId) {
            // Step 1: Get data from specific editor via bridge
            const bridgeResponse = await requestPageScript('GET_BBCODE', { editorId });
            if (bridgeResponse.error) {
                const ta = document.getElementById(editorId);
                if (ta && ta.value) {
                    originalText = ta.value;
                    wasRich = false;
                    console.warn("Bridge Hatası (Recovered):", bridgeResponse.error);
                } else {
                    throw new Error("Editör verisi alınamadı. Sayfayı yenileyip tekrar deneyin.");
                }
            } else {
                originalText = bridgeResponse.bbcode;
                wasRich = bridgeResponse.wasRich;
            }
        } else {
            // Fallback path: read plain textarea directly
            const fallbackTa = form.querySelector('textarea[name="message"], textarea.js-editor, textarea');
            if (!fallbackTa) throw new Error("Metin alanı bulunamadı.");
            originalText = fallbackTa.value || "";
            wasRich = false;
        }

        if (!originalText || !originalText.trim()) {
            showToast("Lütfen önce bir metin girin.", 'info');
            setButtonLoading(button, false); 
            return;
        }

        // Step 2: Push to History
        // Push initial state only if history is empty
        const hist = getHistory(form);
        if (hist.stack.length === 0) {
            pushToHistory(form, originalText, wasRich);
        } else if (hist.stack[hist.pointer].text !== originalText) {
            // User made manual changes, save as checkpoint before AI
            pushToHistory(form, originalText, wasRich);
        }

        // Step 3: Call AI
        const optionsPanel = form.querySelector('.tp-ai-options-panel');
        let formattingInstructions = optionsPanel ? getFormattingInstructionsFromPanel(optionsPanel) : getFormattingInstructionsFromSettings(settings);
        let extraInstructions = optionsPanel ? optionsPanel.querySelector('.tp-ai-extra-instructions')?.value || '' : '';

        const aiResponse = await sendMessageToBackground({
            action: "correctText",
            text: originalText,
            formattingInstructions,
            extraInstructions,
        });
        
        // [YENİ] DETAYLI LOGLAMA
        if (aiResponse.debugInfo) {
            logDetailedDebug(aiResponse.debugInfo);
        }

        // Step 4: Handle Response
        if (aiResponse.error) {
            showToast(`Hata: ${aiResponse.error}`, 'error');
        } else if (aiResponse.devMode) {
            handleDevModeLog(aiResponse.logData);
            showToast('⚠️ Geliştirici Modu aktif! Metin güncellenmedi.', 'warning');
        } else if (aiResponse.isManualMode) {
            // [YENİ] MANUEL MOD
            showManualInputModal(aiResponse.requestData, async (manualText) => {
                await applyCorrectionToEditor(form, editorId, manualText, wasRich);
            });
        } else if (aiResponse.correctedText || aiResponse.correctedText === '') {
            operationSuccess = await applyCorrectionToEditor(form, editorId, aiResponse.correctedText.trim(), wasRich);
        } else { 
            showToast("AI bir öneri sunamadı.", 'info'); 
        }

    } catch (e) {
        showToast(e.message || "Beklenmedik bir hata oluştu.", 'error');
        console.error(e);
    } finally {
        setButtonLoading(button, false, `<i class="fa fa-magic" aria-hidden="true"></i><span class="button-text">AI ile Metni Düzelt</span>`);
        reportButtonOperation(button, operationSuccess);
    }
}

async function applyCorrectionToEditor(form, editorId, text, wasRich) {
    if (!editorId) {
        const fallbackTa = form.querySelector('textarea[name="message"], textarea.js-editor, textarea');
        if (!fallbackTa) {
            showToast('Metin alanı bulunamadı.', 'error');
            return false;
        }
        fallbackTa.value = text;
        fallbackTa.dispatchEvent(new Event('input', { bubbles: true }));
        fallbackTa.dispatchEvent(new Event('change', { bubbles: true }));
        pushToHistory(form, text, wasRich);
        showToast('Metin başarıyla düzeltildi!', 'success');
        return true;
    }

    const writeResponse = await requestPageScript('SET_BBCODE', {
        editorId: editorId,
        text: text
    });

    if (writeResponse.success) {
        pushToHistory(form, text, wasRich); // Save new state
        showToast('Metin başarıyla düzeltildi!', 'success');
        return true;
    } else {
        showToast(`Metin yazılırken hata oluştu${writeResponse.error ? `: ${writeResponse.error}` : '.'}`, 'error');
        return false;
    }
}

// [YENİ] Manual Input Modal
function showManualInputModal(requestData, onConfirm) {
    document.querySelector('.tp-ai-modal-overlay')?.remove();
    const overlay = document.createElement('div');
    overlay.className = 'tp-ai-modal-overlay';
    const modal = document.createElement('div');
    modal.className = 'tp-ai-modal-content manual-input-modal';
    
    const header = document.createElement('div'); header.className = 'tp-ai-modal-header';
    header.innerHTML = `<h3>Manuel Test Yanıtı</h3><button class="tp-ai-modal-close-icon">&times;</button>`;
    header.querySelector('.tp-ai-modal-close-icon').onclick = () => overlay.remove();
    modal.appendChild(header);

    const body = document.createElement('div'); body.className = 'tp-ai-modal-body';
    body.style.padding = '20px';
    
    const info = document.createElement('div');
    info.className = 'tp-ai-modal-info-box';
    const modeLabel = document.createElement('strong');
    modeLabel.textContent = 'Mod:';
    info.append(modeLabel, document.createTextNode(` ${requestData.task || ''} | `));
    const modelLabel = document.createElement('strong');
    modelLabel.textContent = 'Model:';
    info.append(modelLabel, document.createTextNode(' manual-input (Mock)'));
    body.appendChild(info);

    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Gönderilen İstek Detayları (Prompt)';
    const promptPre = document.createElement('pre');
    promptPre.style.whiteSpace = 'pre-wrap';
    promptPre.style.fontSize = '11px';
    promptPre.style.marginTop = '8px';
    promptPre.textContent = requestData.prompt || '';
    details.append(summary, promptPre);
    body.appendChild(details);

    const label = document.createElement('label');
    label.textContent = "AI Yanıtını Simüle Et:";
    label.style.display = "block"; label.style.marginTop = "15px"; label.style.fontWeight = "bold";
    body.appendChild(label);

    const textarea = document.createElement('textarea');
    textarea.className = 'tp-ai-extra-instructions'; // Reusing style
    textarea.style.height = '200px';
    // Default value as original text to make editing easier
    textarea.value = requestData.originalText || ""; 
    body.appendChild(textarea);

    modal.appendChild(body);

    const footer = document.createElement('div'); footer.className = 'tp-ai-modal-footer';
    const cancelBtn = document.createElement('button'); cancelBtn.className = 'modal-btn secondary';
    cancelBtn.textContent = 'İptal'; cancelBtn.onclick = () => overlay.remove();
    
    const confirmBtn = document.createElement('button'); confirmBtn.className = 'modal-btn primary';
    confirmBtn.textContent = 'Uygula (Write Back)';
    confirmBtn.onclick = () => {
        onConfirm(textarea.value);
        overlay.remove();
    };

    footer.appendChild(cancelBtn); footer.appendChild(confirmBtn);
    modal.appendChild(footer);
    
    overlay.appendChild(modal); document.body.appendChild(overlay);
}

async function handleUndo(event) {
    const button = event.currentTarget;
    const form = button.closest('form');
    if (!form) return;
    
    const hist = getHistory(form);
    if (hist.pointer <= 0) return;
    const editorId = findTextareaId(form);

    // UI Feedback
    button.classList.add('loading');
    button.innerHTML = '<i class="fa fa-spinner fa-spin"></i>';

    try {
        hist.pointer--;
        const prevState = hist.stack[hist.pointer];
        
        // Restore rich removed, we rely on current editor mode
        let res;
        if (editorId) {
            res = await requestPageScript('SET_BBCODE', {
                editorId,
                text: prevState.text
            });
        } else {
            const fallbackTa = form.querySelector('textarea[name="message"], textarea.js-editor, textarea');
            if (!fallbackTa) throw new Error('TEXTAREA_NOT_FOUND');
            fallbackTa.value = prevState.text;
            fallbackTa.dispatchEvent(new Event('input', { bubbles: true }));
            fallbackTa.dispatchEvent(new Event('change', { bubbles: true }));
            res = { success: true };
        }
        
        if(res.success) {
            showToast('Geri alındı.', 'info');
            updateUndoButtonVisibility(form);
        } else {
            throw new Error("Bridge fail");
        }
    } catch (e) {
        hist.pointer++; // Revert pointer if failed
        showToast("Geri alma başarısız.", "error");
    } finally {
        button.classList.remove('loading');
        button.innerHTML = `<i class="fa fa-undo" aria-hidden="true"></i> Geri Al`;
    }
}

function handleDiffView(event) {
    const button = event.currentTarget;
    const form = button.closest('form');
    if (!form) return;
    
    const hist = getHistory(form);
    
    if (hist.pointer < 1) { 
        showToast('Karşılaştırılacak veri yok (Başlangıçtasınız).', 'info'); 
        return; 
    }
    
    // Compare Current State (Updated) vs Previous State (Original/Old)
    const oldText = hist.stack[hist.pointer - 1].text;
    const newText = hist.stack[hist.pointer].text;
    
    showDiffModal(oldText, newText);
}

// --- Professional Diff Viewer ---

function showDiffModal(oldText, newText) {
    document.querySelector('.tp-ai-modal-overlay')?.remove();
    
    const overlay = document.createElement('div');
    overlay.className = 'tp-ai-modal-overlay';
    
    const modal = document.createElement('div');
    modal.className = 'tp-ai-modal-content';
    modal.style.maxWidth = '900px';

    const header = document.createElement('div');
    header.className = 'tp-ai-modal-header';
    header.innerHTML = `
        <div class="diff-header-controls">
            <h3>Değişiklikler</h3>
            <div class="diff-mode-toggle">
                <div class="diff-mode-option active" data-mode="rich">Zengin Metin</div>
                <div class="diff-mode-option" data-mode="raw">BBCode</div>
            </div>
        </div>
        <button class="tp-ai-modal-close-icon">&times;</button>
    `;
    
    header.querySelector('.tp-ai-modal-close-icon').onclick = () => overlay.remove();
    modal.appendChild(header);

    const body = document.createElement('div');
    body.className = 'tp-ai-modal-body';
    
    const diffContainer = document.createElement('div');
    diffContainer.className = 'tp-ai-diff-view';
    
    body.appendChild(diffContainer);
    modal.appendChild(body);

    const footer = document.createElement('div');
    footer.className = 'tp-ai-modal-footer';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'modal-btn secondary';
    closeBtn.textContent = 'Kapat';
    closeBtn.onclick = () => overlay.remove();
    footer.appendChild(closeBtn);
    modal.appendChild(footer);

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    // -- Logic --
    const options = header.querySelectorAll('.diff-mode-option');
    let currentMode = 'rich';

    function render() {
        diffContainer.innerHTML = generateDiffHtml(oldText, newText, currentMode);
        diffContainer.className = `tp-ai-diff-view ${currentMode === 'raw' ? 'raw-mode' : 'rich-mode'}`;
    }

    options.forEach(opt => {
        opt.onclick = () => {
            options.forEach(o => o.classList.remove('active'));
            opt.classList.add('active');
            currentMode = opt.dataset.mode;
            render();
        };
    });

    // Initial render
    render();
}

/**
 * Advanced Word-Based Diff Algorithm with "Modification" Detection
 * Detecting: Delete -> Insert sequence as a "Modification"
 */
function generateDiffHtml(text1, text2, mode) {
    if (!text1) text1 = "";
    if (!text2) text2 = "";

    // 1. Tokenize (Split by words, tags, punctuation)
    // Captures tags [B], words, punctuation, spaces
    const splitRegex = /((?:\[\/?[a-zA-Z0-9=]+\])|(?:[^\S\r\n]+)|(?:[.,!?;:()[\]{}"]+)|(?:[^\[\]\s.,!?;:(){}"\r\n]+))/g; 
    
    const words1 = text1.split(splitRegex).filter(w => w);
    const words2 = text2.split(splitRegex).filter(w => w);

    let html = "";
    let i = 0;
    let j = 0;

    // Helpers for safe innerHTML rendering. Attribute values need quote escaping too.
    const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const escAttr = (t) => esc(t).replace(/"/g, "&quot;").replace(/'/g, "&#39;");

    while (i < words1.length || j < words2.length) {
        // Equal
        if (i < words1.length && j < words2.length && words1[i] === words2[j]) {
            html += esc(words1[i]);
            i++;
            j++;
        } else {
            // Difference found. Look ahead to see if it's a Modification, Insertion, or Deletion.
            let nextMatchI = -1;
            let nextMatchJ = -1;
            
            // Lookahead limit (optimization)
            const lookahead = 20; 

            // Find first synchronization point
            searchLoop:
            for (let offsetI = 0; offsetI < lookahead; offsetI++) {
                 if (i + offsetI >= words1.length) break;
                 for (let offsetJ = 0; offsetJ < lookahead; offsetJ++) {
                     if (j + offsetJ >= words2.length) break;
                     if (words1[i + offsetI] === words2[j + offsetJ]) {
                         nextMatchI = i + offsetI;
                         nextMatchJ = j + offsetJ;
                         break searchLoop;
                     }
                 }
            }

            // If sync point found
            if (nextMatchI !== -1) {
                const deletedPart = words1.slice(i, nextMatchI).join('');
                const addedPart = words2.slice(j, nextMatchJ).join('');
                
                // Heuristic: If both parts exist, it's a Modification (Blue)
                // If only deleted part exists, it's Delete (Red)
                // If only added part exists, it's Insert (Green)
                
                if (deletedPart && addedPart) {
                    // MODIFICATION (BLUE)
                    html += `<span class="diff-mod" data-original="${escAttr(deletedPart)}">${esc(addedPart)}</span>`;
                } else if (deletedPart) {
                    // DELETE (RED)
                    html += `<span class="diff-rem">${esc(deletedPart)}</span>`;
                } else if (addedPart) {
                    // INSERT (GREEN)
                    html += `<span class="diff-add">${esc(addedPart)}</span>`;
                }

                i = nextMatchI;
                j = nextMatchJ;
            } else {
                // No sync point in range, dump remaining
                if (i < words1.length) {
                    html += `<span class="diff-rem">${esc(words1[i])}</span>`;
                    i++;
                }
                if (j < words2.length) {
                    html += `<span class="diff-add">${esc(words2[j])}</span>`;
                    j++;
                }
            }
        }
    }
    
    html = html.replace(/\n/g, '<br>');

    // If Rich Mode, try to parse visual tags back to HTML
    if (mode === 'rich') {
        html = applyRichFormatting(html);
    }

    return html;
}

/**
 * Converts specific BBCode tags to HTML *inside* the Diff HTML.
 * Careful not to break the <span class="diff-..."> wrappers.
 */
function applyRichFormatting(html) {
    // Basic replacements for visualization
    let res = html;
    
    // Bold
    res = res.replace(/\[B\]/gi, '<b>').replace(/\[\/B\]/gi, '</b>');
    // Italic
    res = res.replace(/\[I\]/gi, '<i>').replace(/\[\/I\]/gi, '</i>');
    // Underline
    res = res.replace(/\[U\]/gi, '<u>').replace(/\[\/U\]/gi, '</u>');
    // Strike
    res = res.replace(/\[S\]/gi, '<s>').replace(/\[\/S\]/gi, '</s>');
    
    // List
    res = res.replace(/\[LIST\]/gi, '<ul>').replace(/\[\/LIST\]/gi, '</ul>');
    res = res.replace(/\[LIST=1\]/gi, '<ol>').replace(/\[\/LIST\]/gi, '</ol>');
    res = res.replace(/\[\*\]/gi, '<li>'); 
    
    // --- QUOTE START ---
    // Quote with attributes: [QUOTE="Atakan K, post: 123..."]
    res = res.replace(/\[QUOTE=["']?([^"']*)["']?\]/gi, (match, info) => {
        const username = info.split(',')[0].trim();
        return `<div style="margin: 8px 0; border: 1px solid rgba(255,255,255,0.1); border-left: 3px solid #64b5f6; border-radius: 4px; background: #202023; overflow: hidden;"><div style="background: #27272a; padding: 6px 10px; font-size: 12px; font-weight: 700; color: #e4e4e7; border-bottom: 1px solid rgba(255,255,255,0.05);">${username}:</div><div style="padding: 8px 10px; color: #d4d4d8; font-size: 13px;">`;
    });

    // Simple Quote: [QUOTE]
    res = res.replace(/\[QUOTE\]/gi, `<div style="margin: 8px 0; border: 1px solid rgba(255,255,255,0.1); border-left: 3px solid #64b5f6; border-radius: 4px; background: #202023; overflow: hidden;"><div style="padding: 8px 10px; color: #d4d4d8; font-size: 13px;">`);

    // Close Quote
    res = res.replace(/\[\/QUOTE\]/gi, '</div></div>');
    // --- QUOTE END ---
    
    // Code (Simplified visual)
    res = res.replace(/\[CODE.*?\]/gi, '<pre style="background:#222; padding:5px; border-radius:4px;">');
    res = res.replace(/\[\/CODE\]/gi, '</pre>');
    
    // Inline Code
    res = res.replace(/\[ICODE\]/gi, '<code style="background:#333; padding:2px 4px;">').replace(/\[\/ICODE\]/gi, '</code>');

    return res;
}


// --- Other Handlers (Fields, Titles) ---

async function handleCorrectCustomFieldsClick(event) {
    const button = event.currentTarget;
    const form = button.closest('form');
    if (!form) {
        reportButtonOperation(button, false);
        return;
    }
    let operationSuccess = false;
    setButtonLoading(button, true, 'Düzeltiliyor...');

    try {
        const fieldInputs = form.querySelectorAll('dl.formRow--customField input[type="text"], dl.formRow--customField input[type="url"]');
        const fieldsToSend = [];
        fieldInputs.forEach((input, index) => {
            if (input.value.trim() !== "") {
                const id = input.id || `tp-ai-field-${index}`;
                input.id = id;
                fieldsToSend.push({ id, value: input.value });
            }
        });

        if (fieldsToSend.length === 0) {
            showToast('Düzeltilecek kutu yok.', 'info');
            return;
        }

        const response = await sendMessageToBackground({ action: "correctCustomFields", fields: fieldsToSend });
        if (response.debugInfo) logDetailedDebug(response.debugInfo);

        if (response.error) {
            showToast(`Hata: ${response.error}`, 'error');
        } else if (response.devMode) {
            handleDevModeLog(response.logData);
        } else if (response.isManualMode) {
            showManualInputModal(response.requestData, (manualText) => {
                const allowedIds = new Set(fieldsToSend.map(field => field.id));
                const correctedFields = manualText.split(/\r?\n/u).map(line => {
                    const separatorIndex = line.indexOf('::');
                    if (separatorIndex < 0) return null;
                    const id = line.slice(0, separatorIndex).trim();
                    const value = line.slice(separatorIndex + 2).trim();
                    return allowedIds.has(id) && value ? { id, value } : null;
                }).filter(Boolean);

                correctedFields.forEach(field => {
                    const inputElement = document.getElementById(field.id);
                    if (inputElement) inputElement.value = field.value;
                });
                showToast('Bilgi kutuları manuel olarak düzeltildi.', 'success');
            });
        } else if (Array.isArray(response.correctedFields)) {
            let appliedCount = 0;
            response.correctedFields.forEach(field => {
                const inputElement = document.getElementById(field.id);
                if (inputElement) {
                    inputElement.value = field.value;
                    inputElement.dispatchEvent(new Event('input', { bubbles: true }));
                    inputElement.dispatchEvent(new Event('change', { bubbles: true }));
                    appliedCount++;
                }
            });
            const incompleteCount = Array.isArray(response.incompleteFields) ? response.incompleteFields.length : 0;
            operationSuccess = appliedCount === fieldsToSend.length && incompleteCount === 0;
            if (operationSuccess) showToast('Bilgi kutuları düzeltildi.', 'success');
            else showToast(`Bilgi kutularının ${appliedCount}/${fieldsToSend.length} kadarı güvenle düzeltildi; eksik olanlar korunuyor.`, 'warning');
        }
    } catch (error) {
        showToast(error?.message || 'Bilgi kutuları düzeltilirken hata oluştu.', 'error');
    } finally {
        setButtonLoading(button, false, `<i class="fa fa-list-alt" aria-hidden="true"></i><span class="button-text">Kutucukları Düzelt</span>`);
        reportButtonOperation(button, operationSuccess);
    }
}

async function handleEditTitle(event) {
    const button = event.currentTarget;
    const form = button.closest('form');
    const titleInput = form?.querySelector('input[name="title"]');
    if (!titleInput || !titleInput.value.trim()) {
        reportButtonOperation(button, false);
        return;
    }

    let operationSuccess = false;
    setButtonLoading(button, true);
    try {
        const response = await sendMessageToBackground({ action: "editTitle", title: titleInput.value });
        if (response.debugInfo) logDetailedDebug(response.debugInfo);

        if (response.devMode) {
            handleDevModeLog(response.logData);
        } else if (response.isManualMode) {
            showManualInputModal(response.requestData, (manualText) => {
                titleInput.value = manualText;
                titleInput.dispatchEvent(new Event('input', { bubbles: true }));
                titleInput.dispatchEvent(new Event('change', { bubbles: true }));
                showToast('Başlık manuel olarak düzeltildi.', 'success');
            });
        } else if (response.editedTitle) {
            titleInput.value = response.editedTitle;
            titleInput.dispatchEvent(new Event('input', { bubbles: true }));
            titleInput.dispatchEvent(new Event('change', { bubbles: true }));
            operationSuccess = !response.integrityFallback && !response.styleFallback;
            if (response.styleFallback === 'vs') showToast('"vs" karşılaştırma biçimi korunamadığı için orijinal başlık korundu.', 'warning', 3400);
            else if (response.integrityFallback) showToast('Sayısal tutarsızlık tespit edildi; güvenlik için orijinal başlık korundu.', 'warning', 3200);
            else showToast('Başlık düzeltildi.', 'success');
        } else if (response.error) {
            showToast(`Hata: ${response.error}`, 'error');
        } else {
            showToast('Başlık düzeltilemedi.', 'warning');
        }
    } catch (error) {
        showToast(error?.message || 'Başlık düzeltilirken hata oluştu.', 'error');
    } finally {
        setButtonLoading(button, false);
        reportButtonOperation(button, operationSuccess);
    }
}

async function handleGenerateTitles(event) {
    const button = event.currentTarget;
    const form = button.closest('form');
    const titleInput = form?.querySelector('input[name="title"]');
    const editorId = findTextareaId(form);

    if (!form || !titleInput) {
        showToast("Başlık alanı bulunamadı.", 'error');
        reportButtonOperation(button, false);
        return;
    }

    let operationSuccess = false;
    setButtonLoading(button, true);
    try {
        let contentText = "";
        if (editorId) {
            const bridgeRes = await requestPageScript('GET_PLAIN_TEXT', { editorId });
            contentText = (!bridgeRes.error && bridgeRes.content) ? bridgeRes.content : "";
        } else {
            const fallbackTa = form.querySelector('textarea[name="message"], textarea.js-editor, textarea');
            contentText = fallbackTa?.value || "";
        }

        if (!contentText || !contentText.trim()) {
            showToast("İçerik gerekli.", 'info');
            return;
        }

        const customFieldRows = form.querySelectorAll('dl.formRow--customField');
        let customFieldsText = "";
        customFieldRows.forEach(row => {
            const labelEl = row.querySelector('dt label');
            const inputEl = row.querySelector('dd input[type="text"], dd input[type="url"]');
            if (labelEl && inputEl && inputEl.value.trim()) customFieldsText += `${labelEl.innerText}: ${inputEl.value}\n`;
        });

        const response = await sendMessageToBackground({
            action: "generateTitles",
            title: titleInput.value,
            text: contentText,
            customFieldsText: customFieldsText.trim(),
            count: settings.titleCount || 4
        });

        if (response.debugInfo) logDetailedDebug(response.debugInfo);

        if (response.devMode) handleDevModeLog(response.logData);
        else if (response.isManualMode) {
            showManualInputModal(response.requestData, (manualText) => {
                const generatedTitles = manualText.split('\n').filter(t => t.trim() !== '');
                showTitleSuggestions(generatedTitles, titleInput);
            });
        }
        else if (response.generatedTitles?.length > 0) {
            showTitleSuggestions(response.generatedTitles, titleInput);
            if (response.integrityFallback) {
                showToast('Model güvenli bir yeni başlık üretemedi; mevcut başlık seçenek olarak korundu.', 'warning', 3600);
            }
            operationSuccess = true;
        }
        else if (response.error) showToast(`Hata: ${response.error}`, 'error');
        else showToast('Öneri oluşturulamadı.', 'info');
    } catch (e) {
        showToast(e?.message || "Başlık oluşturulurken hata oluştu.", 'error');
        console.error(e);
    } finally {
        setButtonLoading(button, false);
        reportButtonOperation(button, operationSuccess);
    }
}

// --- Topic Limit Logic ---
function normalizeCategoryName(value) {
    return String(value || '').trim().toLocaleLowerCase('tr-TR');
}

function getCategoryBucket(categoryName) {
    if (!settings.limitGroups || settings.limitGroups.length === 0) return categoryName;
    const normalizedCategory = normalizeCategoryName(categoryName);
    for (const group of settings.limitGroups) {
        if (group.categories && Array.isArray(group.categories)) {
            if (group.categories.some(category => {
                const normalizedCandidate = normalizeCategoryName(category);
                return normalizedCandidate && normalizedCategory.includes(normalizedCandidate);
            })) return group.name;
        }
    }
    return categoryName;
}

function isCategoryExcluded(categoryName) {
    if (!settings.limitExclusions || !Array.isArray(settings.limitExclusions)) return false;
    const normalizedCategory = normalizeCategoryName(categoryName);
    return settings.limitExclusions.some(exclusion => {
        const normalizedCandidate = normalizeCategoryName(exclusion);
        return normalizedCandidate && normalizedCategory.includes(normalizedCandidate);
    });
}

function calculateSimilarity(str1, str2) {
    if (!str1 || !str2) return 0;
    const tokenize = value => new Set(String(value)
        .toLocaleLowerCase('tr-TR')
        .normalize('NFKC')
        .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
        .split(/\s+/u)
        .filter(word => word.length > 2));
    const set1 = tokenize(str1);
    const set2 = tokenize(str2);
    if (set1.size === 0 || set2.size === 0) return 0;
    const intersection = new Set([...set1].filter(x => set2.has(x)));
    const union = new Set([...set1, ...set2]);
    return intersection.size / union.size;
}

function checkLimitsAndDuplicates() {
    if (!settings.enableTopicLimit) return;
    const rows = document.querySelectorAll('.block-row.js-inlineModContainer');
    const rowData = [];
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - LIMIT_RULES.DAYS_LOOKBACK);

    // Ajax ile sonradan gelen satırları daha önce işlenenlerle de karşılaştırabilmek için
    // görünür listeyi birlikte ve temiz bir durumdan değerlendiriyoruz.
    rows.forEach(row => {
        row.classList.remove('tp-limit-violation-row', 'tp-limit-history-row', 'tp-duplicate-row');
        row.style.removeProperty('border-left');
        row.querySelectorAll('.tp-limit-warning-badge, .tp-duplicate-warning-badge').forEach(badge => badge.remove());
    });

    rows.forEach((row, index) => {
        const contentRow = row.querySelector('.contentRow');
        if (!contentRow || contentRow.classList.contains('is-deleted')) { row.dataset.tpProcessed = "true"; return; }

        let author = "Unknown";
        if (row.hasAttribute('data-author')) author = row.getAttribute('data-author');
        else { const authorEl = contentRow.querySelector('.username'); if (authorEl) author = authorEl.textContent.trim(); }
        if (!author || author === 'Unknown') author = `__unknown_row_${index}`;

        let date = new Date(0);
        const timeEl = contentRow.querySelector('time.u-dt');
        if (timeEl && timeEl.hasAttribute('data-time')) date = new Date(parseInt(timeEl.getAttribute('data-time'), 10) * 1000);
        
        if (date < cutoffDate) { row.dataset.tpProcessed = "true"; return; }

        const categoryLink = Array.from(contentRow.querySelectorAll('.contentRow-minor a')).find(a => a.href.includes('/sosyal/bolum/'));
        const categoryName = categoryLink ? categoryLink.textContent.trim() : "";
        if (isCategoryExcluded(categoryName)) { row.dataset.tpProcessed = "true"; return; }

        const titleEl = contentRow.querySelector('.contentRow-title a');
        const title = titleEl ? titleEl.textContent.trim() : "";
        const snippetEl = contentRow.querySelector('.contentRow-snippet');
        const snippet = snippetEl ? snippetEl.textContent.trim() : "";
        const bucketKey = categoryName ? getCategoryBucket(categoryName) : `__unknown_category_${index}`;
        rowData.push({ row, contentRow, author, date, bucketKey, title, snippet });
    });

    if (rowData.length === 0) return; 
    logDebug(`Limit Kontrolü: ${rowData.length} yeni satır analiz ediliyor.`);

    const postsByAuthor = new Map();
    rowData.forEach(item => {
        if (!postsByAuthor.has(item.author)) postsByAuthor.set(item.author, []);
        postsByAuthor.get(item.author).push(item);
    });

    for (const userPosts of postsByAuthor.values()) {
        userPosts.sort((a, b) => a.date - b.date);
        const bucketGroups = new Map();

        userPosts.forEach((post, index) => {
            if (!post.row.classList.contains('tp-duplicate-row')) {
                for (let i = 0; i < index; i++) {
                    const prevPost = userPosts[i];
                    if (Math.abs(post.title.length - prevPost.title.length) > 20) continue;
                    const titleSim = calculateSimilarity(post.title, prevPost.title);
                    let snippetSim = 0;
                    if (titleSim < 0.8) snippetSim = calculateSimilarity(post.snippet, prevPost.snippet);
                    if (titleSim > 0.7 || snippetSim > 0.7) { 
                        post.row.classList.add('tp-duplicate-row');
                        prevPost.row.classList.add('tp-duplicate-row');
                        if (!post.row.querySelector('.tp-duplicate-warning-badge')) {
                            const badge = document.createElement('span');
                            badge.className = 'tp-duplicate-warning-badge';
                            badge.innerText = `ÇİFTE KONU ŞÜPHESİ (%${Math.round(Math.max(titleSim, snippetSim) * 100)})`;
                            post.contentRow.querySelector('.contentRow-title')?.appendChild(badge);
                        }
                        break; 
                    }
                }
            }
            if (!bucketGroups.has(post.bucketKey)) bucketGroups.set(post.bucketKey, []);
            bucketGroups.get(post.bucketKey).push(post);
        });

        for (const posts of bucketGroups.values()) {
            if (posts.length > LIMIT_RULES.LIMIT_DEFAULT) {
                posts.forEach((post, i) => {
                    if (i + 1 > LIMIT_RULES.LIMIT_DEFAULT) {
                        post.row.classList.add('tp-limit-violation-row');
                        if (!post.row.querySelector('.tp-limit-warning-badge')) {
                            const badge = document.createElement('span');
                            badge.className = 'tp-limit-warning-badge';
                            badge.innerText = `LİMİT AŞIM ŞÜPHESİ (${i + 1}/${LIMIT_RULES.LIMIT_DEFAULT})`;
                            post.contentRow.querySelector('.contentRow-title')?.appendChild(badge);
                        }
                    } else { post.row.classList.add('tp-limit-history-row'); }
                });
            }
        }
    }
    rowData.forEach(item => { item.row.dataset.tpProcessed = "true"; });
}

// --- UI Helpers ---
function showToast(message, type = 'info', duration = 4000) {
    let toast = document.querySelector('.tp-ai-toast');
    if (!toast) { toast = document.createElement('div'); toast.className = 'tp-ai-toast'; document.body.appendChild(toast); }
    if (toast.__tpHideTimer) clearTimeout(toast.__tpHideTimer);
    toast.textContent = message; toast.className = `tp-ai-toast show ${type}`;
    toast.__tpHideTimer = setTimeout(() => {
        toast.classList.remove('show');
        toast.__tpHideTimer = null;
    }, duration);
}

function toggleOptionsPanel(event, form) {
    let panel = form.querySelector('.tp-ai-options-panel');
    if (panel) { panel.remove(); } 
    else {
        panel = createOptionsPanel();
        const aiSection = form.querySelector('.tp-ai-corrector-section');
        aiSection.parentNode.insertBefore(panel, aiSection.nextSibling);
    }
}

function createOptionsPanel() {
    const panel = document.createElement('div');
    panel.className = 'tp-ai-options-panel';
    panel.innerHTML = `
        <div><div class="tp-ai-panel-header">ANLIK BİÇİMLENDİRME</div><div class="tp-ai-chip-grid">
            ${createOptionChip('bold', 'Kalın', settings.useBold)}
            ${createOptionChip('italic', 'İtalik', settings.useItalic)}
            ${createOptionChip('underline', 'Altı Çizili', settings.useUnderline)}
            ${createOptionChip('code', 'Kod', settings.useCode)}
            ${createOptionChip('lists', 'Liste', settings.useLists)}
            ${createOptionChip('spoiler', 'Spoiler', settings.useSpoiler)}
        </div></div>
        <div><div class="tp-ai-panel-header">EK TALİMATLAR</div>
        <textarea class="tp-ai-extra-instructions" placeholder="Örn: 'Metni daha samimi bir dille yeniden yaz.'"></textarea></div>`;
    return panel;
}

function createOptionChip(id, label, isChecked) {
    return `<label class="tp-ai-option-chip"><input type="checkbox" data-format="${id}" ${isChecked ? 'checked' : ''}><span>${label}</span></label>`;
}

const PROMPT_KEY_MAP = { 'bold': 'fmtBold', 'italic': 'fmtItalic', 'underline': 'fmtUnderline', 'code': 'fmtCode', 'lists': 'fmtLists', 'spoiler': 'fmtSpoiler' };

function getFormattingInstructionsFromPanel(panel) {
    const instructions = [];
    panel.querySelectorAll('input[type="checkbox"][data-format]').forEach(cb => {
        const promptKey = PROMPT_KEY_MAP[cb.dataset.format];
        const instruction = prompts[promptKey] || DEFAULT_FORMATTING_PROMPTS[promptKey];
        if (cb.checked && instruction) instructions.push(instruction);
    });
    return instructions;
}

function getFormattingInstructionsFromSettings(currentSettings) {
    const instructions = [];
    if (currentSettings.useBold) instructions.push(prompts.fmtBold || DEFAULT_FORMATTING_PROMPTS.fmtBold);
    if (currentSettings.useItalic) instructions.push(prompts.fmtItalic || DEFAULT_FORMATTING_PROMPTS.fmtItalic);
    if (currentSettings.useUnderline) instructions.push(prompts.fmtUnderline || DEFAULT_FORMATTING_PROMPTS.fmtUnderline);
    if (currentSettings.useCode) instructions.push(prompts.fmtCode || DEFAULT_FORMATTING_PROMPTS.fmtCode);
    if (currentSettings.useLists) instructions.push(prompts.fmtLists || DEFAULT_FORMATTING_PROMPTS.fmtLists);
    if (currentSettings.useSpoiler) instructions.push(prompts.fmtSpoiler || DEFAULT_FORMATTING_PROMPTS.fmtSpoiler);
    return instructions;
}

function setButtonLoading(button, isLoading, loadingText = null) {
    button.disabled = isLoading;
    if (isLoading) {
        button.classList.add('loading');
        if (loadingText) {
            if (!button.dataset.originalContent) button.dataset.originalContent = button.innerHTML;
            button.innerHTML = `<span class="loader"></span><span class="button-text">${loadingText}</span>`;
        }
    } else {
        button.classList.remove('loading');
        if (loadingText) button.innerHTML = loadingText;
        else button.innerHTML = button.dataset.originalContent || button.innerHTML;
    }
}

function showTitleSuggestions(titles, targetInput) {
    document.querySelector('.tp-ai-modal-overlay')?.remove();
    const overlay = document.createElement('div');
    overlay.className = 'tp-ai-modal-overlay';
    overlay.onclick = (e) => e.target === overlay && overlay.remove();
    const modal = document.createElement('div'); modal.className = 'tp-ai-modal-content';
    
    const header = document.createElement('div'); header.className = 'tp-ai-modal-header';
    header.innerHTML = `<h3>Başlık Önerileri</h3><button class="tp-ai-modal-close-icon">&times;</button>`;
    header.querySelector('.tp-ai-modal-close-icon').onclick = () => overlay.remove();
    modal.appendChild(header);

    const body = document.createElement('div'); body.className = 'tp-ai-modal-body';
    const list = document.createElement('ul'); list.className = 'tp-ai-modal-list';
    titles.forEach((title, index) => {
        const li = document.createElement('li');
        if (index === 0) {
            const label = document.createElement('strong');
            label.textContent = 'Ana Öneri:';
            li.append(label, document.createTextNode(` ${title}`));
        } else {
            li.textContent = title;
        }
        li.onclick = () => {
            targetInput.value = title;
            targetInput.dispatchEvent(new Event('input', { bubbles: true }));
            targetInput.dispatchEvent(new Event('change', { bubbles: true }));
            overlay.remove();
        };
        list.appendChild(li);
    });
    body.appendChild(list); modal.appendChild(body);

    const footer = document.createElement('div'); footer.className = 'tp-ai-modal-footer';
    const closeBtn = document.createElement('button'); closeBtn.className = 'modal-btn secondary';
    closeBtn.textContent = 'İptal'; closeBtn.onclick = () => overlay.remove();
    footer.appendChild(closeBtn); modal.appendChild(footer);
    overlay.appendChild(modal); document.body.appendChild(overlay);
}

function sendMessageToBackground(message) {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage(message, (response) => {
            if (chrome.runtime.lastError) {
                console.error("Mesaj hatası:", chrome.runtime.lastError.message);
                resolve({ error: "Eklenti arka planıyla iletişim kurulamadı." });
            } else if (response === undefined) {
                resolve({ error: "Eklenti arka planı boş yanıt döndürdü." });
            } else { resolve(response); }
        });
    });
}

// --- Main Init ---
function initializeOnPage() {
    if (!initialSettingsLoaded) return;
    logDebug("Sayfa Başlatılıyor");
    injectBridgeScript();
    extractUserId();
    checkInPageAnnouncement().catch(error => console.warn('Sayfa içi duyuru alınamadı:', error));
    if (settings.enableImageEditor || settings.enableImagePreview) enhanceAttachments();

    const forms = document.querySelectorAll('form.block, form[action*="reply"], .quickReply-form');
    forms.forEach(form => {
        if (form.querySelector('.tp-ai-corrector-section') || !form.querySelector('.fr-box')) return;
        let anchorElement = null;
        const headers = form.querySelectorAll('h4.block-textHeader');
        headers.forEach(header => { if (header.textContent.trim() === 'Yazım denetimi') anchorElement = header.closest('dl.formRow'); });
        if (!anchorElement) anchorElement = form.querySelector('.formSubmitRow, .js-attachmentUploads');
        
        if (anchorElement) {
            const aiSection = createAiSectionElement(form);
            anchorElement.parentNode.insertBefore(aiSection, anchorElement.nextSibling);
            // Ensure Undo visibility is correct on load
            updateUndoButtonVisibility(form);
        }
        const titleInput = form.querySelector('input[name="title"]');
        if(titleInput) addTitleButtonsToTitle(titleInput);
    });
}

async function checkInPageAnnouncement() {
    if (inPageAnnouncementChecked) return;
    inPageAnnouncementChecked = true;
    const response = await sendMessageToBackground({ action: "getInPageAnnouncement" });
    if (response?.error) {
        inPageAnnouncementChecked = false;
        return;
    }
    if (response && response.aktifMi && response.metin) {
        const dismissedId = localStorage.getItem('dismissedSocialAnnId');
        const currentAnnId = parseInt(response.id, 10);
        if (!isNaN(currentAnnId) && dismissedId && parseInt(dismissedId, 10) >= currentAnnId) return; 
        if (document.querySelector('.tp-ai-social-announcement')) return;

        const banner = document.createElement('div');
        banner.className = 'tp-ai-social-announcement';
        if (response.arkaPlanRengi && CSS.supports('color', String(response.arkaPlanRengi))) {
            banner.style.backgroundColor = String(response.arkaPlanRengi);
        }

        const safeImageUrl = safeHttpUrl(response.resim);
        if (safeImageUrl) {
            const image = document.createElement('img');
            image.src = safeImageUrl;
            image.className = 'tp-ai-ann-img';
            image.alt = '';
            banner.appendChild(image);
        } else {
            const icon = document.createElement('span');
            icon.className = 'tp-ai-ann-icon';
            icon.textContent = '📢';
            banner.appendChild(icon);
        }

        const text = document.createElement('div');
        text.className = 'tp-ai-ann-text';
        text.textContent = response.metin;
        banner.appendChild(text);

        const close = document.createElement('button');
        close.className = 'tp-ai-ann-close';
        close.type = 'button';
        close.textContent = '×';
        banner.appendChild(close);
        
        const container = document.querySelector('.p-body-content');
        if (container) container.insertBefore(banner, container.firstChild);
        close.addEventListener('click', () => {
            if (!isNaN(currentAnnId)) localStorage.setItem('dismissedSocialAnnId', currentAnnId);
            banner.remove();
        });
    }
}

function extractUserId() {
    try {
        const avatarEl = document.querySelector('.p-navgroup-link--user .avatar');
        const userId = avatarEl?.dataset?.userId || null;
        if (userId === lastReportedUserId) return;
        lastReportedUserId = userId;
        chrome.runtime.sendMessage({ action: "updateUserId", userId }, () => {
            if (chrome.runtime.lastError) lastReportedUserId = undefined;
        });
    } catch (e) { console.warn('User ID extract fail', e); }
}

function schedulePageInitialization(delay = 100) {
    if (pageInitializationTimer) clearTimeout(pageInitializationTimer);
    pageInitializationTimer = setTimeout(() => {
        pageInitializationTimer = null;
        initializeOnPage();
    }, delay);
}

function scheduleAttachmentEnhancement(delay = 200) {
    if (attachmentEnhancementTimer) clearTimeout(attachmentEnhancementTimer);
    attachmentEnhancementTimer = setTimeout(() => {
        attachmentEnhancementTimer = null;
        enhanceAttachments();
    }, delay);
}

function scheduleTopicCheck(delay = 500) {
    if (topicCheckTimer) clearTimeout(topicCheckTimer);
    topicCheckTimer = setTimeout(() => {
        topicCheckTimer = null;
        if (settings.enableTopicLimit) checkLimitsAndDuplicates();
    }, delay);
}

const observer = new MutationObserver((mutationsList) => {
    let shouldCheckLimits = false;
    for (const mutation of mutationsList) {
        if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
             const hasForm = Array.from(mutation.addedNodes).some(node => node.nodeType === 1 && (node.matches('form.block, form[action*="reply"]') || node.querySelector('form.block, form[action*="reply"]')));
             if (hasForm) schedulePageInitialization();
             
             const hasAttachments = Array.from(mutation.addedNodes).some(node => node.nodeType === 1 && (node.matches('.js-attachmentFile') || node.querySelector('.js-attachmentFile')));
             if (hasAttachments) scheduleAttachmentEnhancement();

             const hasListItems = Array.from(mutation.addedNodes).some(node => node.nodeType === 1 && (node.matches('.block-row') || node.querySelector('.block-row')));
             if (hasListItems) shouldCheckLimits = true;

             const moveSelect = document.querySelector('select[name="node_id"].js-nodeList');
             if (moveSelect && !moveSelect.dataset.modernized) enhanceForumSelect(moveSelect);
        }
    }
    if (shouldCheckLimits && settings.enableTopicLimit) scheduleTopicCheck();
});
observer.observe(document.body, { childList: true, subtree: true });
scheduleTopicCheck(1000);

function enhanceForumSelect(originalSelect) {
    if (originalSelect.dataset.modernized) return;
    originalSelect.dataset.modernized = "true";
    originalSelect.style.display = 'none'; 
    const wrapper = document.createElement('div'); wrapper.className = 'tp-modern-select';
    const input = document.createElement('input'); input.type = 'text'; input.className = 'tp-select-trigger'; input.placeholder = 'Kategori Ara...';
    const selectedOption = originalSelect.querySelector('option:checked');
    if (selectedOption) input.value = selectedOption.textContent.trim().replace(/^[\s\xA0]+/, ''); 
    const list = document.createElement('div'); list.className = 'tp-select-dropdown';
    const optionsData = [];
    originalSelect.querySelectorAll('option').forEach(opt => {
        const rawText = opt.textContent; let depth = 0; let cleanText = rawText;
        const match = rawText.match(/^(\u00a0|\s)+/);
        if (match) { depth = Math.floor(match[0].length / 2); cleanText = rawText.replace(/^[\u00a0\s]+/, ''); }
        optionsData.push({ value: opt.value, text: cleanText, depth: depth, disabled: opt.disabled });
    });

    const renderOptions = (filterText = '') => {
        list.innerHTML = '';
        const filterLower = filterText.toLowerCase();
        let hasResults = false;
        optionsData.forEach(opt => {
            if (opt.text.toLowerCase().includes(filterLower)) {
                hasResults = true;
                const div = document.createElement('div');
                div.className = `tp-select-option tp-option-level-${Math.min(opt.depth, 3)}`;
                div.textContent = opt.text;
                if (opt.disabled) div.classList.add('disabled');
                else {
                    div.onclick = () => {
                        input.value = opt.text; originalSelect.value = opt.value;
                        originalSelect.dispatchEvent(new Event('change', { bubbles: true })); list.classList.remove('active');
                    };
                }
                list.appendChild(div);
            }
        });
        if (!hasResults) { const noRes = document.createElement('div'); noRes.className = 'tp-select-option disabled'; noRes.style.textAlign = 'center'; noRes.textContent = 'Sonuç bulunamadı'; list.appendChild(noRes); }
    };

    input.addEventListener('focus', () => { renderOptions(); list.classList.add('active'); input.select(); });
    input.addEventListener('input', (e) => { renderOptions(e.target.value); list.classList.add('active'); });
    document.addEventListener('click', (e) => {
        if (!wrapper.contains(e.target)) {
            list.classList.remove('active');
            const currentSel = originalSelect.querySelector('option:checked');
            if (currentSel) input.value = currentSel.textContent.trim().replace(/^[\s\xA0]+/, '');
        }
    });
    wrapper.appendChild(input); wrapper.appendChild(list); originalSelect.parentNode.insertBefore(wrapper, originalSelect);
}

// --- Shortcuts ---
async function clickAndWait(button, timeoutMs = 270000) {
    if (!button || button.disabled) return false;
    const completion = new Promise(resolve => {
        let settled = false;
        const finish = (success) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            button.removeEventListener('tp-ai-operation-complete', onComplete);
            resolve(Boolean(success));
        };
        const onComplete = event => finish(event.detail?.success);
        const timeoutId = setTimeout(() => finish(false), timeoutMs);
        button.addEventListener('tp-ai-operation-complete', onComplete, { once: true });
    });

    button.style.transform = 'scale(0.95)';
    button.style.transition = 'transform 0.1s ease';
    setTimeout(() => { button.style.transform = ''; }, 100);
    button.click();
    return completion;
}

function getPreferredFormForPipeline() {
    const activeForm = document.activeElement?.closest('form');
    if (activeForm && activeForm.querySelector('.tp-ai-corrector-section')) return activeForm;

    const visibleForms = Array.from(document.querySelectorAll('form')).filter(form => {
        const section = form.querySelector('.tp-ai-corrector-section');
        return section && form.offsetParent !== null;
    });

    return visibleForms[0] || null;
}

function hasCustomFieldsToCorrect(form) {
    const fieldInputs = form.querySelectorAll('dl.formRow--customField input[type="text"], dl.formRow--customField input[type="url"]');
    return Array.from(fieldInputs).some(input => input.value && input.value.trim() !== '');
}

async function runCorrectionPipeline(form, initiatorButton = null) {
    if (!form) {
        showToast('Pipeline için uygun form bulunamadı.', 'error', 2500);
        return;
    }

    if (form.dataset.tpPipelineRunning === 'true') {
        showToast('Bu formda pipeline zaten çalışıyor.', 'info', 1800);
        return;
    }

    form.dataset.tpPipelineRunning = 'true';
    if (initiatorButton) setButtonLoading(initiatorButton, true, '<i class="fa fa-bolt" aria-hidden="true"></i><span class="button-text">Pipeline...</span>');

    const customFieldsButton = form.querySelector('.tp-ai-custom-fields-button');
    const generateTitleButton = form.querySelector('.tp-ai-generate-title-button') || form.querySelector('.tp-ai-title-buttons .tp-ai-generate-title-button');
    const textButton = form.querySelector('.tp-ai-correct-button');
    const titleInput = form.querySelector('input[name="title"]');

    const hasCustom = Boolean(customFieldsButton && hasCustomFieldsToCorrect(form));
    const hasText = Boolean(textButton);
    const hasTitle = Boolean(generateTitleButton && titleInput);
    const totalSteps = Number(hasCustom) + Number(hasText) + Number(hasTitle);

    if (totalSteps === 0) {
        if (initiatorButton) setButtonLoading(initiatorButton, false, '<i class="fa fa-bolt" aria-hidden="true"></i><span class="button-text">Akıllı Düzelt</span>');
        form.dataset.tpPipelineRunning = 'false';
        showToast('Çalışacak adım bulunamadı.', 'info', 2200);
        return;
    }

    const startedAt = Date.now();
    let okCount = 0;

    try {
        // Metin ve bilgi kutuları birbirinden bağımsızdır. Paralel çalıştırmak toplam bekleme
        // süresini düşürür; başlık ise bu iki düzeltme bittikten sonra üretilir, böylece daha
        // temiz metin/kutucuk bağlamından yararlanır. Kaliteyi düşürmeden latency kazanırız.
        const preparationSteps = [];
        if (hasCustom) preparationSteps.push({ label: 'Kutucuklar', button: customFieldsButton });
        if (hasText) preparationSteps.push({ label: 'Metin', button: textButton });

        if (preparationSteps.length > 0) {
            showToast(`Pipeline: ${preparationSteps.map(step => step.label).join(' + ')}`, 'info', 1200);
            const results = await Promise.all(preparationSteps.map(async (step) => ({
                step,
                ok: await clickAndWait(step.button)
            })));
            for (const { step, ok } of results) {
                if (ok) okCount++;
                else showToast(`${step.label} adımı başarısız oldu veya atlandı.`, 'warning', 1800);
            }
        }

        if (hasTitle) {
            showToast('Pipeline: Başlık Üret', 'info', 1200);
            const ok = await clickAndWait(generateTitleButton);
            if (ok) okCount++;
            else showToast('Başlık Üret adımı başarısız oldu veya atlandı.', 'warning', 1800);
        }

        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
        if (okCount === totalSteps) {
            showToast(`Pipeline tamamlandı (${elapsed}s).`, 'success', 2600);
        } else {
            showToast(`Pipeline kısmen tamamlandı (${okCount}/${totalSteps}).`, 'warning', 3000);
        }
    } finally {
        if (initiatorButton) setButtonLoading(initiatorButton, false, '<i class="fa fa-bolt" aria-hidden="true"></i><span class="button-text">Akıllı Düzelt</span>');
        form.dataset.tpPipelineRunning = 'false';
    }
}

async function handleCorrectAllShortcut() {
    const form = getPreferredFormForPipeline();
    await runCorrectionPipeline(form, null);
}

document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
        const activeForm = document.activeElement?.closest('form');
        const targetForm = activeForm?.querySelector('.tp-ai-corrector-section') ? activeForm : getPreferredFormForPipeline();
        const undoButton = targetForm?.querySelector('.tp-ai-action-button.undo');
        if (undoButton && undoButton.style.display !== 'none' && undoButton.offsetParent !== null) {
            e.preventDefault();
            undoButton.click();
        }
    }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "trigger-correct-all") { handleCorrectAllShortcut(); sendResponse({ success: true }); return true; }
    return false;
});

// --- IMAGE EDITOR & PREVIEW LOGIC (UPDATED) ---

function enhanceAttachments() {
    if (!settings.enableImageEditor && !settings.enableImagePreview) return;
    const attachmentItems = document.querySelectorAll('.js-attachmentFile:not(.tp-enhanced)');
    
    if (!document.querySelector('.tp-img-preview-tooltip')) {
        const tooltip = document.createElement('div');
        tooltip.className = 'tp-img-preview-tooltip';
        tooltip.innerHTML = '<img src="" alt="Önizleme">';
        document.body.appendChild(tooltip);
    }

    attachmentItems.forEach(item => {
        item.classList.add('tp-enhanced');
        const enhancementController = new AbortController();
        attachmentEnhancementControllers.set(item, enhancementController);
        const deleteContainer = item.querySelector('.file-delete');
        
        // --- [GÜNCELLENDİ v2] Upload Config Scraping (Advanced) ---
        // Gizli attachment hash alanı çoğu XenForo görünümünde satırın değil formun
        // doğrudan çocuğudur; bu nedenle mümkün olduğunda tüm formu kapsam olarak kullan.
        const formRow = item.closest('form') || item.closest('.formRow');
        let uploadConfig = null;
        
        if (formRow) {
            // 1. input[name="attachment_hash_combined"] (En sağlam kaynak)
            const combinedInput = formRow.querySelector('input[name="attachment_hash_combined"]');
            const tokenInput = formRow.querySelector('input[name="_xfToken"]') || document.querySelector('input[name="_xfToken"]');
            const uploadBtn = formRow.querySelector('.js-attachmentUpload');
            const uploadHref = uploadBtn?.getAttribute('href') || uploadBtn?.dataset?.uploadEndpoint || '';
            let uploadEndpoint = '/sosyal/eklenti/upload';
            try {
                const parsedEndpoint = new URL(uploadHref, location.href);
                if (parsedEndpoint.origin === location.origin) uploadEndpoint = parsedEndpoint.pathname;
            } catch { /* sabit güvenli endpoint kullanılır */ }

            if (combinedInput && tokenInput) {
                try {
                    const rawData = JSON.parse(combinedInput.value);
                    // Beklenen format: { type: "post", context: {post_id: ...}, hash: "..." }
                    if (rawData.hash && rawData.type) {
                        uploadConfig = {
                            url: uploadEndpoint,
                            hash: rawData.hash,
                            type: rawData.type,
                            context: rawData.context || {}, // {post_id: 123}
                            token: tokenInput.value
                        };
                    }
                } catch(e) { console.warn("Upload config parse error", e); }
            } 
            
            // 2. Fallback: Upload Button URL Scraping
            if (!uploadConfig) {
                if (uploadBtn) {
                    const href = uploadHref;
                    if (href) {
                        const params = parseParams(href);
                        // context parametresi URL'de 'context[post_id]' şeklinde gelir
                        // Bunu ayrıştırıp temiz bir objeye çevirmek gerekir
                        const context = {};
                        for (const key in params) {
                            if (key.startsWith('context[')) {
                                const contextMatch = key.match(/^context\[([^\]]+)\]$/u);
                                if (contextMatch) context[contextMatch[1]] = params[key];
                            }
                        }

                        if (params.hash && params.type) {
                            uploadConfig = {
                                url: uploadEndpoint,
                                hash: params.hash,
                                type: params.type,
                                context: context,
                                token: tokenInput ? tokenInput.value : ''
                            };
                        }
                    }
                }
            }
        }

        if (deleteContainer && settings.enableImageEditor) {
            item.classList.add('tp-vertical-buttons'); 
            const editLink = document.createElement('a');
            editLink.className = 'file-deleteLink tp-img-edit-btn';
            editLink.role = 'button'; editLink.tabIndex = 0;
            editLink.title = 'Düzenle (Sansür/Çizim)';
            editLink.innerHTML = '<i class="fa fa-paint-brush" aria-hidden="true"></i><span class="u-srOnly">Düzenle</span>';
            const viewLink = item.querySelector('.js-attachmentView');
            if (viewLink) {
                const imgUrl = viewLink.href;
                editLink.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openImageEditor(imgUrl, item, uploadConfig); };
                editLink.addEventListener('keydown', event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        editLink.click();
                    }
                }, { signal: enhancementController.signal });
                deleteContainer.appendChild(editLink);
            }
        }

        if (settings.enableImagePreview) {
            const triggerElements = [];
            const thumbLink = item.querySelector('.js-attachmentView');
            const titleLink = item.querySelector('.file-info');
            if(thumbLink) triggerElements.push(thumbLink);
            if(titleLink) triggerElements.push(titleLink);

            if (triggerElements.length > 0) {
                const tooltip = document.querySelector('.tp-img-preview-tooltip');
                const tooltipImg = tooltip.querySelector('img');
                let hoverTimer = null;
                enhancementController.signal.addEventListener('abort', () => {
                    if (hoverTimer) clearTimeout(hoverTimer);
                    tooltip.style.display = 'none';
                    tooltipImg.removeAttribute('src');
                }, { once: true });
                const showPreview = (fullUrl, e) => {
                    if(fullUrl.match(/\.(jpeg|jpg|png|gif|webp)/i) || (thumbLink && thumbLink.querySelector('img'))) {
                        tooltipImg.src = fullUrl; tooltip.style.display = 'block'; updateTooltipPos(e);
                    }
                };
                triggerElements.forEach(el => {
                    el.addEventListener('mouseenter', (e) => {
                        if (!settings.enableImagePreview) return;
                        const fullUrl = el.href;
                        if (hoverTimer) clearTimeout(hoverTimer);
                        hoverTimer = setTimeout(() => {
                            if (settings.enableImagePreview) showPreview(fullUrl, e);
                        }, 750);
                    }, { signal: enhancementController.signal });
                    el.addEventListener('mousemove', (e) => {
                        if (settings.enableImagePreview && tooltip.style.display === 'block') updateTooltipPos(e);
                    }, { signal: enhancementController.signal });
                    el.addEventListener('mouseleave', () => {
                        if (hoverTimer) clearTimeout(hoverTimer);
                        tooltip.style.display = 'none';
                        tooltipImg.removeAttribute('src');
                    }, { signal: enhancementController.signal });
                });
            }
        }
    });
}

// URL Parametre Ayrıştırıcı
function parseParams(url) {
    const params = {};
    try {
        const parsed = new URL(String(url || ''), location.href);
        for (const [key, value] of parsed.searchParams.entries()) params[key] = value;
    } catch {
        return params;
    }
    return params;
}

function updateTooltipPos(e) {
    const tooltip = document.querySelector('.tp-img-preview-tooltip');
    const img = tooltip.querySelector('img');
    img.style.maxHeight = '80vh'; 
    tooltip.style.top = ''; tooltip.style.left = ''; tooltip.style.bottom = '';
    const offset = 20; const padding = 10; 
    const vW = window.innerWidth; const vH = window.innerHeight;
    const cX = e.clientX; const cY = e.clientY;
    const tW = tooltip.offsetWidth; const tH = tooltip.offsetHeight;
    const spaceAbove = cY - offset - padding; const spaceBelow = vH - cY - offset - padding;

    if (tH <= spaceAbove) { tooltip.style.bottom = (vH - cY + offset) + 'px'; tooltip.style.top = 'auto'; } 
    else if (tH <= spaceBelow) { tooltip.style.top = (cY + offset) + 'px'; tooltip.style.bottom = 'auto'; } 
    else {
        if (spaceAbove > spaceBelow) { img.style.maxHeight = spaceAbove + 'px'; tooltip.style.bottom = (vH - cY + offset) + 'px'; tooltip.style.top = 'auto'; } 
        else { img.style.maxHeight = spaceBelow + 'px'; tooltip.style.top = (cY + offset) + 'px'; tooltip.style.bottom = 'auto'; }
    }
    let leftPos = cX + offset;
    if (leftPos + tW > vW - padding) leftPos = cX - tW - offset;
    if (leftPos < padding) leftPos = padding;
    if (leftPos + tW > vW - padding) leftPos = vW - padding - tW;
    tooltip.style.left = leftPos + 'px';
}

// --- MODERNIZED IMAGE EDITOR (Apple Notes Style) ---

function openImageEditor(imgUrl, originalRow = null, uploadConfig = null) {
    const activeEditor = document.querySelector('.tp-editor-modal')?.closest('.tp-ai-modal-overlay');
    if (activeEditor) closeEditorOverlay(activeEditor);
    if (activeImageLoadController) activeImageLoadController.abort();

    const safeImageUrl = safeHttpUrl(imgUrl);
    if (!safeImageUrl) {
        showToast('Görsel adresi güvenli değil.', 'error');
        return;
    }

    const loadController = new AbortController();
    activeImageLoadController = loadController;
    let loadTimedOut = false;
    const loadTimeout = setTimeout(() => {
        loadTimedOut = true;
        loadController.abort();
    }, 30000);

    fetch(safeImageUrl, { signal: loadController.signal })
        .then(r => {
            if (!r.ok) throw new Error(`Görsel alınamadı (HTTP ${r.status})`);
            return r.blob();
        })
        .then(blob => {
            const objectUrl = URL.createObjectURL(blob);
            initEditorUI(objectUrl);
        })
        .catch(err => {
            if (err?.name === 'AbortError' && !loadTimedOut) return;
            console.error(err);
            showToast(loadTimedOut ? 'Görsel alınırken zaman aşımı oluştu.' : 'Görsel yüklenemedi.', 'error');
        })
        .finally(() => {
            clearTimeout(loadTimeout);
            if (activeImageLoadController === loadController) activeImageLoadController = null;
        });

    function initEditorUI(safeUrl) {
        const overlay = document.createElement('div');
        overlay.className = 'tp-ai-modal-overlay';
        const modal = document.createElement('div');
        modal.className = 'tp-ai-modal-content tp-editor-modal';
        
        // --- FIXED ICONS (NO SPACES, CLEAN PATHS) ---
        const icons = {
            hand: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M23 5.5V20c0 2.2-1.8 4-4 4h-7.3c-1.08 0-2.1-.43-2.85-1.19L1 14.83s1.26-1.23 1.3-1.25c.22-.19.49-.29.79-.29.22 0 .42.06.6.16l.04.03 3.27 2.04V5.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V11h1V3.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V11h1V1.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V11h1V11h1v-5.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V11h1V11h1v-5.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V11h1V11h1v-5.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V11h1V11h1v-5.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V11h1V11h1v-5.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5z"/></svg>`,
            pen: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`,
            eraser: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M15.14 3c-.51 0-1.02.2-1.41.59L2.59 14.73c-.78.78-.78 2.05 0 2.83L5.03 20h7.66l8.72-8.72c.78-.78.78-2.05 0-2.83l-4.85-4.85C16.16 3.2 15.65 3 15.14 3zM5.41 18L4 16.59l10.59-10.59 1.41 1.41L5.41 18z"/></svg>`,
            rect: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M3 3h18v18H3V3zm2 2v14h14V5H5z"/></svg>`,
            circle: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z"/></svg>`,
            arrow: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M16.01 11H4v2h12.01v3L20 12l-3.99-4v3z"/></svg>`,
            blur: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 2C7.58 2 4 5.58 4 10c0 2.03.76 3.87 2 5.28V22h12v-6.72c1.24-1.41 2-3.25 2-5.28 0-4.42-3.58-8-8-8zm0 16c-3.31 0-6-2.69-6-6s2.69-6 6-6 6 2.69 6 6-2.69 6-6 6z"/></svg>`,
            pixelate: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M4 4h4v4H4V4zm6 0h4v4h-4V4zm6 0h4v4h-4V4zM4 10h4v4H4v-4zm6 0h4v4h-4v-4zm6 0h4v4h-4v-4zM4 16h4v4H4v-4zm6 0h4v4h-4v-4zm6 0h4v4h-4v-4z"/></svg>`,
            undo: `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z"/></svg>`,
            reset: `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M15 3l2.3 2.3-2.89 2.87 1.42 1.42L18.7 6.7 21 9V3h-6zM3 9l2.3-2.3 2.87 2.89 1.42-1.42L6.7 5.3 9 3H3v6zm6 12l-2.3-2.3 2.89-2.87-1.42-1.42L5.3 17.3 3 15v6h6zm12-6l-2.3 2.3-2.87-2.89-1.42 1.42 2.89 2.87L15 21h6v-6z"/></svg>`,
            close: `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
            save: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M17 3H5c-1.11 0-2 .9-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V7l-4-4zm-5 16c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3zm3-10H5V5h10v4z"/></svg>`,
            download: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>`
        };
        
        modal.innerHTML = `
            <div class="tp-editor-header">
                <h3>Görsel Editörü</h3>
                <div class="tp-editor-header-actions">
                    <button class="tp-btn-icon" id="tp-undo" title="Geri Al">${icons.undo}</button>
                    <button class="tp-btn-icon" id="tp-reset" title="Yakınlaştırmayı Sıfırla">${icons.reset}</button>
                    <button class="tp-btn-secondary download-only-btn" title="Görseli sadece indir">${icons.download} <span>Yalnızca İndir</span></button>
                    <button class="tp-btn-icon close-modal" title="Kapat">${icons.close}</button>
                    <button class="tp-btn-primary save-modal">${icons.save} <span>${uploadConfig ? 'Kaydet' : 'İndir'}</span></button>
                </div>
            </div>
            
            <div class="tp-editor-workspace" id="tp-workspace">
                <div class="tp-canvas-viewport" id="tp-viewport">
                    <div class="tp-canvas-wrapper" id="tp-wrapper">
                        <canvas id="tp-base" class="tp-canvas-layer base"></canvas>
                        <canvas id="tp-draw" class="tp-canvas-layer drawing"></canvas>
                    </div>
                </div>
                <div id="tp-cursor" class="tp-custom-cursor"></div>
                <div class="tp-zoom-badge" id="tp-zoom-badge">100%</div>
                
                <div class="tp-floating-dock">
                    <button class="tp-tool-btn" data-tool="hand" title="Kaydır">${icons.hand}</button>
                    <button class="tp-tool-btn active" data-tool="pen" title="Kalem">${icons.pen}</button>
                    <button class="tp-tool-btn" data-tool="eraser" title="Silgi">${icons.eraser}</button>
                    <div class="tp-dock-sep"></div>
                    <button class="tp-tool-btn" data-tool="rect" title="Dikdörtgen">${icons.rect}</button>
                    <button class="tp-tool-btn" data-tool="circle" title="Daire">${icons.circle}</button>
                    <button class="tp-tool-btn" data-tool="arrow" title="Ok">${icons.arrow}</button>
                    <div class="tp-dock-sep"></div>
                    <button class="tp-tool-btn" data-tool="blur" title="Sansür (Blur)">${icons.blur}</button>
                    <button class="tp-tool-btn" data-tool="pixelate" title="Piksel (Mozaik)">${icons.pixelate}</button>
                    <div class="tp-dock-sep"></div>
                    <div class="tp-color-trigger-btn" id="tp-color-trigger" style="background:#ef4444;" title="Renk Seç"></div>
                    <input type="color" id="tp-native-color-picker" style="visibility:hidden; position:absolute; width:0; height:0;">
                </div>
                <div class="tp-props-panel" id="tp-props"></div>
            </div>
        `;

        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        const eventController = new AbortController();
        let editorClosed = false;
        let spacePressed = false;
        const cleanupEditor = () => {
            if (editorClosed) return;
            editorClosed = true;
            eventController.abort();
            if (String(safeUrl).startsWith('blob:')) URL.revokeObjectURL(safeUrl);
            overlay.remove();
        };
        overlay.__tpCleanup = cleanupEditor;

        window.addEventListener('keydown', event => {
            if (event.code === 'Space' && !/^(INPUT|TEXTAREA|SELECT)$/u.test(event.target?.tagName || '')) {
                spacePressed = true;
                event.preventDefault();
            }
        }, { signal: eventController.signal });
        window.addEventListener('keyup', event => {
            if (event.code === 'Space') spacePressed = false;
        }, { signal: eventController.signal });
        window.addEventListener('blur', () => { spacePressed = false; }, { signal: eventController.signal });

        const workspace = document.getElementById('tp-workspace');
        const viewport = document.getElementById('tp-viewport');
        const wrapper = document.getElementById('tp-wrapper');
        const baseCanvas = document.getElementById('tp-base');
        const drawCanvas = document.getElementById('tp-draw');
        const cursor = document.getElementById('tp-cursor');
        
        const ctxBase = baseCanvas.getContext('2d');
        const ctxDraw = drawCanvas.getContext('2d', { willReadFrequently: true });

        const state = {
            scale: 1, panning: false, panStartX: 0, panStartY: 0, offsetX: 0, offsetY: 0,
            tool: 'pen', color: '#ef4444', size: 5, fillType: 'none',
            blurIntensity: 15, // Default intensity
            isDrawing: false, startX: 0, startY: 0, snapshot: null,
            history: [], historyIndex: -1, maxHistoryEntries: 10, activePanelMode: null
        };

        const img = new Image();
        img.src = safeUrl;
        img.onload = () => {
            const w = img.width; const h = img.height;
            baseCanvas.width = w; baseCanvas.height = h;
            drawCanvas.width = w; drawCanvas.height = h;
            // Normal-size images retain all 10 undo steps. Large images target a 128 MiB
            // history budget while keeping at least two states for a useful one-step undo.
            const bytesPerFrame = Math.max(1, w * h * 4);
            state.maxHistoryEntries = Math.max(2, Math.min(10, Math.floor((128 * 1024 * 1024) / bytesPerFrame)));
            wrapper.style.width = w + 'px'; wrapper.style.height = h + 'px';
            ctxBase.drawImage(img, 0, 0);
            const fitScale = Math.min((workspace.clientWidth - 40) / w, (workspace.clientHeight - 40) / h);
            state.scale = Math.min(fitScale, 1);
            updateTransform();
            saveHistory();
        };
        img.onerror = () => {
            showToast('Görsel editörde açılamadı.', 'error');
            closeEditorOverlay(overlay);
        };

        function updateTransform() {
            wrapper.style.transform = `translate(-50%, -50%) translate(${state.offsetX}px, ${state.offsetY}px) scale(${state.scale})`;
            document.getElementById('tp-zoom-badge').textContent = Math.round(state.scale * 100) + '%';
            updateCursorSize();
        }

        viewport.addEventListener('wheel', (e) => {
            e.preventDefault();
            const delta = e.deltaY > 0 ? 0.9 : 1.1;
            const newScale = state.scale * delta;
            if (newScale > 0.1 && newScale < 10) { state.scale = newScale; updateTransform(); }
        });

        document.getElementById('tp-reset').onclick = () => { state.scale = 1; state.offsetX = 0; state.offsetY = 0; updateTransform(); };

        viewport.addEventListener('mousedown', (e) => {
            if (e.button === 1 || state.tool === 'hand' || spacePressed) {
                state.panning = true; state.panStartX = e.clientX - state.offsetX; state.panStartY = e.clientY - state.offsetY;
                viewport.classList.add('panning'); cursor.style.display = 'none'; e.preventDefault(); 
            }
        });
        
        window.addEventListener('mouseup', () => { state.panning = false; viewport.classList.remove('panning'); if (state.tool !== 'hand') cursor.style.display = 'block'; }, { signal: eventController.signal });
        window.addEventListener('mousemove', (e) => {
            if (state.panning) { state.offsetX = e.clientX - state.panStartX; state.offsetY = e.clientY - state.panStartY; updateTransform(); }
            if (state.panning || state.tool === 'hand') { cursor.style.display = 'none'; } 
            else {
                const rect = workspace.getBoundingClientRect();
                if(e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
                     cursor.style.display = 'block'; cursor.style.left = e.clientX + 'px'; cursor.style.top = e.clientY + 'px';
                } else { cursor.style.display = 'none'; }
            }
            if (state.isDrawing) draw(e);
        }, { signal: eventController.signal });

        function updateCursorSize() {
            if (state.tool === 'hand') { cursor.style.display = 'none'; return; }
            const s = state.size * state.scale;
            cursor.style.width = s + 'px'; cursor.style.height = s + 'px';
        }

        function getCanvasPoint(e) {
            const rect = drawCanvas.getBoundingClientRect();
            return { x: (e.clientX - rect.left) / state.scale, y: (e.clientY - rect.top) / state.scale };
        }

        const propsPanel = document.getElementById('tp-props');
        const colorTrigger = document.getElementById('tp-color-trigger');
        const nativePicker = document.getElementById('tp-native-color-picker');

        function updatePropsPanel() {
            let html = '';
            if (state.activePanelMode === 'color') {
                html = `
                    <div class="tp-prop-row"><span class="tp-prop-label">Renk Seçimi</span><div class="tp-colors-grid">
                        ${['#ef4444', '#eab308', '#22c55e', '#3b82f6', '#000000', '#ffffff'].map(c => 
                            `<div class="tp-color-swatch ${state.color === c ? 'active' : ''}" style="background:${c}" data-col="${c}"></div>`
                        ).join('')}
                    </div></div>`;
            } else if (state.activePanelMode === 'tool-settings') {
                if (state.tool === 'blur' || state.tool === 'pixelate') {
                    html += `
                        <div class="tp-prop-row">
                            <span class="tp-prop-label">Güç (${state.blurIntensity})</span>
                            <input type="range" class="tp-slider" id="tp-blur-slider" min="1" max="200" value="${state.blurIntensity}">
                        </div>`;
                } else {
                    html += `
                        <div class="tp-prop-row">
                            <span class="tp-prop-label">Kalınlık (${state.size}px)</span>
                            <input type="range" class="tp-slider" id="tp-size-slider" min="1" max="100" value="${state.size}">
                        </div>`;
                }
                if (['rect', 'circle'].includes(state.tool)) {
                    html += `
                        <div class="tp-prop-row" style="margin-top:8px;">
                            <span class="tp-prop-label">Dolgu</span>
                            <div class="tp-toggle-group">
                                <div class="tp-toggle-opt ${state.fillType === 'none' ? 'active' : ''}" data-fill="none">Yok</div>
                                <div class="tp-toggle-opt ${state.fillType === 'color' ? 'active' : ''}" data-fill="color">Renk</div>
                            </div>
                        </div>`;
                }
                if (state.tool === 'eraser') {
                    html += `
                        <div class="tp-prop-row" style="margin-top:8px;">
                            <button class="tp-btn-primary" id="tp-clear-canvas" style="width:100%; justify-content:center; background:#ef4444; color:white;">
                                <i class="fa fa-trash"></i> Tuvali Temizle
                            </button>
                        </div>`;
                }
            }
            propsPanel.innerHTML = html;
            if (state.activePanelMode === 'color') {
                propsPanel.querySelectorAll('.tp-color-swatch[data-col]').forEach(sw => {
                    sw.onclick = () => { setColor(sw.dataset.col); updatePropsPanel(); };
                });
            } else if (state.activePanelMode === 'tool-settings') {
                const sizeSlider = document.getElementById('tp-size-slider');
                if (sizeSlider) {
                    sizeSlider.oninput = (e) => {
                        state.size = parseInt(e.target.value);
                        sizeSlider.previousElementSibling.textContent = `Kalınlık (${state.size}px)`;
                        updateCursorSize();
                    };
                }
                const blurSlider = document.getElementById('tp-blur-slider');
                if (blurSlider) {
                    blurSlider.oninput = (e) => {
                        state.blurIntensity = parseInt(e.target.value);
                        blurSlider.previousElementSibling.textContent = `Güç (${state.blurIntensity})`;
                    };
                }
                propsPanel.querySelectorAll('.tp-toggle-opt').forEach(opt => {
                    opt.onclick = () => { state.fillType = opt.dataset.fill; updatePropsPanel(); };
                });
                const clearBtn = document.getElementById('tp-clear-canvas');
                if (clearBtn) {
                    clearBtn.onclick = () => {
                        if(confirm("Tüm çizimler silinecek. Emin misiniz?")) {
                            ctxDraw.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
                            saveHistory();
                        }
                    };
                }
            }
        }

        function setColor(hex) { state.color = hex; colorTrigger.style.background = hex; }
        colorTrigger.onclick = () => {
            if (state.activePanelMode === 'color') { state.activePanelMode = null; propsPanel.classList.remove('active'); } 
            else { state.activePanelMode = 'color'; propsPanel.classList.add('active'); updatePropsPanel(); }
        };
        nativePicker.oninput = (e) => {
            setColor(e.target.value);
            if (['hand', 'eraser', 'blur', 'pixelate'].includes(state.tool)) document.querySelector('.tp-tool-btn[data-tool="pen"]').click();
            if(state.activePanelMode === 'color') updatePropsPanel();
        };

        const tools = document.querySelectorAll('.tp-tool-btn');
        tools.forEach(btn => {
            btn.onclick = () => {
                const newTool = btn.dataset.tool;
                if (state.tool === newTool && ['pen', 'eraser', 'rect', 'circle', 'arrow', 'blur', 'pixelate'].includes(newTool)) {
                    if (state.activePanelMode === 'tool-settings') { state.activePanelMode = null; propsPanel.classList.remove('active'); } 
                    else { state.activePanelMode = 'tool-settings'; propsPanel.classList.add('active'); updatePropsPanel(); }
                    return;
                }
                tools.forEach(t => t.classList.remove('active'));
                btn.classList.add('active');
                state.tool = newTool;
                state.activePanelMode = null;
                propsPanel.classList.remove('active');
                updateCursorSize();
            };
        });

        viewport.addEventListener('mousedown', (e) => {
            if (state.panning || e.button !== 0 || state.tool === 'hand') return;
            if (e.target.closest('.tp-props-panel') || e.target.closest('.tp-floating-dock')) return;

            const pt = getCanvasPoint(e);
            state.startX = pt.x; state.startY = pt.y; state.isDrawing = true;
            state.snapshot = ['rect', 'circle', 'arrow', 'blur', 'pixelate'].includes(state.tool)
                ? ctxDraw.getImageData(0, 0, drawCanvas.width, drawCanvas.height)
                : null;

            ctxDraw.lineCap = 'round'; ctxDraw.lineJoin = 'round';
            ctxDraw.lineWidth = state.size; ctxDraw.strokeStyle = state.color; ctxDraw.fillStyle = state.color;
            ctxDraw.globalCompositeOperation = state.tool === 'eraser' ? 'destination-out' : 'source-over';

            if (state.tool === 'pen' || state.tool === 'eraser') {
                ctxDraw.beginPath(); ctxDraw.moveTo(state.startX, state.startY); ctxDraw.lineTo(state.startX, state.startY); ctxDraw.stroke();
            }
        });

        function draw(e) {
            if (!state.isDrawing) return;
            const pt = getCanvasPoint(e);
            if (state.tool === 'pen' || state.tool === 'eraser') {
                ctxDraw.lineTo(pt.x, pt.y); ctxDraw.stroke();
            } else {
                ctxDraw.putImageData(state.snapshot, 0, 0); drawShape(pt.x, pt.y, true); 
            }
        }

        window.addEventListener('mouseup', (e) => {
            if (state.isDrawing) {
                state.isDrawing = false;
                const pt = getCanvasPoint(e);
                if (['rect', 'circle', 'arrow', 'blur', 'pixelate'].includes(state.tool)) {
                    // Önizleme şekli yalnızca geçicidir; nihai çizimi temiz snapshot üzerine
                    // bir kez uygulayarak çift çizgi ve beyaz sansür katmanı oluşmasını önle.
                    ctxDraw.putImageData(state.snapshot, 0, 0);
                    ctxDraw.globalCompositeOperation = 'source-over';
                    drawShape(pt.x, pt.y, false);
                }
                saveHistory();
                state.snapshot = null;
                ctxDraw.beginPath();
            }
        }, { signal: eventController.signal });

        function drawShape(endX, endY, isPreview) {
            const w = endX - state.startX; const h = endY - state.startY;
            ctxDraw.beginPath();
            
            if (state.tool === 'blur' || state.tool === 'pixelate') {
                if (isPreview) {
                    ctxDraw.fillStyle = 'rgba(255, 255, 255, 0.2)';
                    ctxDraw.strokeStyle = 'rgba(255, 255, 255, 0.5)';
                    ctxDraw.lineWidth = 1;
                    ctxDraw.rect(state.startX, state.startY, w, h);
                    ctxDraw.fill(); ctxDraw.stroke();
                } else {
                    if (state.tool === 'blur') applyBlurRect(state.startX, state.startY, w, h);
                    else applyPixelateRect(state.startX, state.startY, w, h);
                }
                return;
            }

            if (state.tool === 'rect') ctxDraw.rect(state.startX, state.startY, w, h);
            else if (state.tool === 'circle') { const r = Math.sqrt(w*w + h*h); ctxDraw.arc(state.startX, state.startY, r, 0, 2 * Math.PI); } 
            else if (state.tool === 'arrow') drawArrow(ctxDraw, state.startX, state.startY, endX, endY, state.size * 3);

            if (state.fillType === 'color' && state.tool !== 'arrow') ctxDraw.fill();
            ctxDraw.stroke();
        }

        function clampSelectionRect(x, y, w, h) {
            if (w < 0) { x += w; w = -w; }
            if (h < 0) { y += h; h = -h; }
            const left = Math.max(0, Math.min(drawCanvas.width, x));
            const top = Math.max(0, Math.min(drawCanvas.height, y));
            const right = Math.max(left, Math.min(drawCanvas.width, x + w));
            const bottom = Math.max(top, Math.min(drawCanvas.height, y + h));
            return { x: left, y: top, w: right - left, h: bottom - top };
        }

        function applyBlurRect(x, y, w, h) {
            ({ x, y, w, h } = clampSelectionRect(x, y, w, h));
            if (w < 1 || h < 1) return;

            const blurAmount = state.blurIntensity;
            const padding = Math.ceil(blurAmount * 3);
            const tW = Math.max(1, Math.ceil(w + (padding * 2)));
            const tH = Math.max(1, Math.ceil(h + (padding * 2)));

            // Base ve çizim katmanını birleştir. Seçim görüntü kenarına değiyorsa kenar
            // piksellerini padding alanına uzatmak, şeffaf/beyaz halo oluşmasını engeller.
            const composite = document.createElement('canvas');
            composite.width = baseCanvas.width;
            composite.height = baseCanvas.height;
            const compositeCtx = composite.getContext('2d');
            compositeCtx.drawImage(baseCanvas, 0, 0);
            compositeCtx.drawImage(drawCanvas, 0, 0);

            const tCan = document.createElement('canvas');
            tCan.width = tW;
            tCan.height = tH;
            const tCtx = tCan.getContext('2d');
            const destX = padding - x;
            const destY = padding - y;
            tCtx.drawImage(composite, destX, destY);

            const leftGap = Math.max(0, Math.min(tW, destX));
            const rightStart = Math.max(0, Math.min(tW, destX + composite.width));
            const topGap = Math.max(0, Math.min(tH, destY));
            const bottomStart = Math.max(0, Math.min(tH, destY + composite.height));
            if (leftGap > 0 && leftGap < tW) tCtx.drawImage(tCan, leftGap, 0, 1, tH, 0, 0, leftGap, tH);
            if (rightStart > 0 && rightStart < tW) tCtx.drawImage(tCan, rightStart - 1, 0, 1, tH, rightStart, 0, tW - rightStart, tH);
            if (topGap > 0 && topGap < tH) tCtx.drawImage(tCan, 0, topGap, tW, 1, 0, 0, tW, topGap);
            if (bottomStart > 0 && bottomStart < tH) tCtx.drawImage(tCan, 0, bottomStart - 1, tW, 1, 0, bottomStart, tW, tH - bottomStart);

            const tCanFiltered = document.createElement('canvas');
            tCanFiltered.width = tW;
            tCanFiltered.height = tH;
            const tCtxFiltered = tCanFiltered.getContext('2d');
            tCtxFiltered.filter = `blur(${blurAmount}px)`;
            tCtxFiltered.drawImage(tCan, 0, 0);
            ctxDraw.drawImage(
                tCanFiltered,
                padding, padding, w, h,
                x, y, w, h
            );
        }

        function applyPixelateRect(x, y, w, h) {
            ({ x, y, w, h } = clampSelectionRect(x, y, w, h));
            if (w < 1 || h < 1) return;
            const regionX = x; const regionY = y;
            const regionW = w; const regionH = h;

            const sampleSize = Math.max(2, Math.floor(state.blurIntensity / 2.5));
            const tCan = document.createElement('canvas'); 
            const scaledW = Math.max(1, Math.floor(regionW / sampleSize));
            const scaledH = Math.max(1, Math.floor(regionH / sampleSize));
            tCan.width = scaledW; tCan.height = scaledH; 
            const tCtx = tCan.getContext('2d');
            
            tCtx.drawImage(baseCanvas, regionX, regionY, regionW, regionH, 0, 0, scaledW, scaledH);
            tCtx.drawImage(drawCanvas, regionX, regionY, regionW, regionH, 0, 0, scaledW, scaledH);
            
            ctxDraw.imageSmoothingEnabled = false;
            ctxDraw.drawImage(tCan, 0, 0, scaledW, scaledH, regionX, regionY, regionW, regionH);
            ctxDraw.imageSmoothingEnabled = true;
        }

        function drawArrow(ctx, fromx, fromy, tox, toy, headlen) {
            const dx = tox - fromx; const dy = toy - fromy; const angle = Math.atan2(dy, dx);
            ctx.moveTo(fromx, fromy); ctx.lineTo(tox, toy);
            ctx.lineTo(tox - headlen * Math.cos(angle - Math.PI / 6), toy - headlen * Math.sin(angle - Math.PI / 6));
            ctx.moveTo(tox, toy);
            ctx.lineTo(tox - headlen * Math.cos(angle + Math.PI / 6), toy - headlen * Math.sin(angle + Math.PI / 6));
        }

        function saveHistory() {
            if (state.historyIndex < state.history.length - 1) state.history = state.history.slice(0, state.historyIndex + 1);
            state.history.push(ctxDraw.getImageData(0, 0, drawCanvas.width, drawCanvas.height));
            while (state.history.length > state.maxHistoryEntries) state.history.shift();
            state.historyIndex = state.history.length - 1;
        }

        document.getElementById('tp-undo').onclick = () => {
            if (state.historyIndex > 0) { state.historyIndex--; ctxDraw.putImageData(state.history[state.historyIndex], 0, 0); } 
            else { ctxDraw.clearRect(0,0,drawCanvas.width, drawCanvas.height); state.historyIndex = -1; }
        };

        modal.querySelector('.close-modal').onclick = () => closeEditorOverlay(overlay);
        
        const downloadOnlyBtn = modal.querySelector('.download-only-btn');
        downloadOnlyBtn.onclick = () => {
             const finalCanvas = document.createElement('canvas'); finalCanvas.width = baseCanvas.width; finalCanvas.height = baseCanvas.height; const fCtx = finalCanvas.getContext('2d');
             fCtx.drawImage(baseCanvas, 0, 0); fCtx.drawImage(drawCanvas, 0, 0);
             finalCanvas.toBlob(blob => {
                 if (!blob) {
                     showToast('Görsel oluşturulamadı. Bellek kullanımını azaltıp tekrar deneyin.', 'error');
                     return;
                 }
                 const originalName = originalRow ? originalRow.querySelector('.file-name')?.textContent.trim() : 'gorsel';
                 downloadBlob(blob, buildEditedPngName(originalName));
                 showToast("Görsel indirildi.", "success");
             }, 'image/png');
        };

        const saveBtn = modal.querySelector('.save-modal');
        saveBtn.onclick = () => {
             if (saveBtn.disabled) return;
             saveBtn.disabled = true;
             const finalCanvas = document.createElement('canvas'); finalCanvas.width = baseCanvas.width; finalCanvas.height = baseCanvas.height; const fCtx = finalCanvas.getContext('2d');
             fCtx.drawImage(baseCanvas, 0, 0); fCtx.drawImage(drawCanvas, 0, 0);
             finalCanvas.toBlob(blob => {
                 if (!blob) {
                     saveBtn.disabled = false;
                     showToast('Görsel oluşturulamadı. Bellek kullanımını azaltıp tekrar deneyin.', 'error');
                     return;
                 }
                 if (uploadConfig && originalRow) {
                     const nameEl = originalRow.querySelector('.file-name');
                     const filename = buildEditedPngName(nameEl ? nameEl.textContent.trim() : 'gorsel');
                     handleAutoUpload(blob, filename, uploadConfig, originalRow, modal, overlay);
                 } else {
                     const originalName = originalRow ? originalRow.querySelector('.file-name')?.textContent.trim() : 'image';
                     downloadBlob(blob, buildEditedPngName(originalName));
                     showToast("Görsel indirildi.", "success"); closeEditorOverlay(overlay);
                 }
             }, 'image/png');
        };
    }
}

async function activateXfElements(elements) {
    await Promise.all(Array.from(elements || []).map(async (element, index) => {
        if (!(element instanceof Element)) return;
        const suffix = globalThis.crypto?.randomUUID
            ? globalThis.crypto.randomUUID()
            : `${Date.now()}-${index}-${Math.random().toString(36).slice(2)}`;
        const temporaryId = `tp-ai-activate-${suffix.toLowerCase()}`;
        const previousId = element.id;
        element.id = temporaryId;
        try {
            await requestPageScript('ACTIVATE_XF_ELEMENT', { elementId: temporaryId });
        } finally {
            if (previousId) element.id = previousId;
            else element.removeAttribute('id');
        }
    }));
}

function findValidAttachmentRow(elements) {
    for (const element of Array.from(elements || [])) {
        if (!(element instanceof Element)) continue;
        const row = element.matches('.js-attachmentFile')
            ? element
            : element.querySelector('.js-attachmentFile');
        if (!row) continue;

        const attachmentId = String(row.dataset.attachmentId || '').trim();
        const viewLink = row.querySelector('.js-attachmentView, .file-info');
        const filename = row.querySelector('.file-name')?.textContent?.trim();
        if (/^\d+$/u.test(attachmentId) && filename && safeHttpUrl(viewLink?.getAttribute('href'))) {
            return row;
        }
    }
    return null;
}

// [GÜNCELLENDİ] Güvenli Takas (Safe Swap) Yöntemi (METHOD A)
async function handleAutoUpload(blob, filename, uploadConfig, originalRow, modal, overlay) {
    const saveBtn = modal.querySelector('.save-modal');
    
    // UI Update: Loading State
    saveBtn.innerHTML = '<span class="loader"></span> Yükleniyor...';
    saveBtn.disabled = true;
    showToast("Yeni görsel yükleniyor...", "info");

    const formData = new FormData();
    formData.append('upload', blob, filename);
    formData.append('_xfToken', uploadConfig.token);
    formData.append('hash', uploadConfig.hash);
    
    // XenForo'ya JSON yanıt istediğimizi belirtiyoruz.
    formData.append('_xfResponseType', 'json'); 
    
    // [KRİTİK] Bu parametre sayesinde sunucu bize yeni satırın HTML'ini (templateHtml) döner.
    formData.append('_xfWithData', '1'); 
    
    // Context Parametrelerini Ekle (örn: context[post_id]=29007951)
    if (uploadConfig.context) {
        for (const [key, value] of Object.entries(uploadConfig.context)) {
            // Hash ve type zaten ayrıca eklenebilir veya config içinde olabilir
            if (key !== 'hash' && key !== 'type') {
                formData.append(`context[${key}]`, value);
            }
        }
    }
    
    // 'type' parametresi (örn: post)
    formData.append('type', uploadConfig.type);

    try {
        const uploadUrl = new URL(String(uploadConfig.url || ''), location.href);
        if (uploadUrl.origin !== location.origin) {
            throw new Error('Yükleme adresi site alan adıyla eşleşmiyor; güvenlik için işlem durduruldu.');
        }

        // --- ADIM 1: YÜKLEME İSTEĞİ (FETCH) ---
        const uploadController = new AbortController();
        const uploadTimeout = setTimeout(() => uploadController.abort(), 120000);
        let res;
        try {
            res = await fetch(uploadUrl.href, {
                method: 'POST',
                body: formData,
                signal: uploadController.signal
            });
        } finally {
            clearTimeout(uploadTimeout);
        }
        
        if (!res.ok) throw new Error(`HTTP Hata: ${res.status}`);
        
        const data = await res.json();
        
        // --- ADIM 2: YANIT İŞLEME ---
        if (data.status === 'ok') {
            // [YENİ] Liste bulma mantığı güçlendirildi
            let targetList = null;
            if (originalRow) {
                targetList = originalRow.closest('.js-attachmentFiles');
                // Orijinal satırın bulunduğu yükleme container'ına git
                const uploadContainer = targetList ? null : originalRow.closest('.js-attachmentUploads');
                if (!targetList && uploadContainer) {
                    targetList = uploadContainer.querySelector('.js-attachmentFiles');
                }
            }
            // Yalnızca belirli bir eski satır yoksa genel listeye düş. Birden fazla editörün
            // bulunduğu sayfada yanlış forma yeni görsel eklemek güvenli değildir.
            if (!targetList && !originalRow) targetList = document.querySelector('.js-attachmentFiles');
            
            // Eğer sunucu templateHtml döndüyse (Beklenen durum)
            if (targetList && data.templateHtml) {
                const cleanHtml = sanitizeServerTemplateHtml(data.templateHtml);
                const previousLastElement = targetList.lastElementChild;
                targetList.insertAdjacentHTML('beforeend', cleanHtml);
                const insertedElements = [];
                let inserted = previousLastElement ? previousLastElement.nextElementSibling : targetList.firstElementChild;
                while (inserted) {
                    insertedElements.push(inserted);
                    inserted = inserted.nextElementSibling;
                }
                const newAttachmentRow = findValidAttachmentRow(insertedElements);
                if (!newAttachmentRow) {
                    insertedElements.forEach(element => element.remove());
                    throw new Error('Sunucu geçerli bir yeni görsel satırı oluşturmadı; eski görsel korunuyor.');
                }
                try {
                    await activateXfElements([newAttachmentRow]);
                } catch (error) {
                    insertedElements.forEach(element => element.remove());
                    throw error;
                }
                
                finalizeUpload(originalRow, overlay);

            } 
            // [YENİ] Eğer templateHtml yoksa ama attachment verisi varsa (Fallback - Manuel DOM Oluşturma)
            else if (targetList && data.attachment) {
                 console.warn("Sunucu templateHtml dönmedi, manuel DOM oluşturuluyor (Fallback).");
                 const att = data.attachment;
                 const attachmentId = String(att.attachment_id ?? '').trim();
                 const attachmentLink = safeHttpUrl(att.link);
                 if (!/^\d+$/u.test(attachmentId) || !attachmentLink) {
                     throw new Error('Sunucu geçerli eklenti kimliği veya bağlantısı döndürmedi; eski görsel korunuyor.');
                 }
                 const thumbnailUrl = safeHttpUrl(att.thumbnail_url) || attachmentLink;
                 const renameLink = att.rename_link ? safeHttpUrl(att.rename_link) : null;
                 const filenameText = escapeHtml(att.filename || 'attachment');
                 const fileSizeText = escapeHtml(att.file_size_printable || '');
                 const typeGrouping = escapeHtml(String(att.type_grouping || '').replace(/[^a-z0-9_-]/gi, ''));
                 const imageWidth = Math.max(1, Number.parseInt(att.width, 10) || 1);
                 const imageHeight = Math.max(1, Number.parseInt(att.height, 10) || 1);
                 
                 // XenForo'nun varsayılan attachment yapısını taklit ediyoruz
                 const manualHtml = `
                    <li class="js-attachmentFile file" data-attachment-id="${attachmentId}">
                        <a class="file-preview js-attachmentView" href="${escapeHtml(attachmentLink)}" target="_blank" rel="noopener noreferrer">
                            <img src="${escapeHtml(thumbnailUrl)}" class="js-attachmentThumb" alt="${filenameText}" width="${imageWidth}" height="${imageHeight}">
                        </a>
                        <div class="file-content">
                            <div class="file-insert js-attachmentInsert">
                                <a class="file-insertLink" data-xf-click="toggle" data-target="< .js-attachmentInsert" role="button" tabindex="0">Ekle…</a>
                                <div class="file-menuOptions">
                                    <a class="js-attachmentAction" data-action="thumbnail" role="button" tabindex="0" data-xf-click="toggle" data-target="< .js-attachmentInsert">Küçük Resim</a>
                                    <a class="js-attachmentAction" data-action="full" role="button" tabindex="0" data-xf-click="toggle" data-target="< .js-attachmentInsert">Tam Resim</a>
                                </div>
                            </div>
                            <div class="file-checkbox">
                                <label class="iconic iconic--noLabel"><input type="checkbox" value="1"><i aria-hidden="true"></i></label>
                            </div>
                            <span class="file-delete">
                                <a class="file-deleteLink js-attachmentAction" data-action="delete" data-type="${typeGrouping}" role="button" tabindex="0">
                                    <i class="fa--xf far fa-trash-alt" aria-hidden="true"></i><span class="u-srOnly">Sil</span>
                                </a>
                                ${renameLink ? `
                                <a class="file-deleteLink js-attachmentAction js-attachmentAction--rename" href="${escapeHtml(renameLink)}" data-xf-click="overlay" data-action="rename" data-type="${typeGrouping}" role="button" tabindex="0">
                                    <i class="fa--xf far fa-pencil" aria-hidden="true"></i><span class="u-srOnly">rename</span>
                                </a>` : ''}
                            </span>
                            <a class="file-info" href="${escapeHtml(attachmentLink)}" target="_blank" rel="noopener noreferrer">
                                <span class="file-name" title="${filenameText}">${filenameText}</span>
                                <div class="file-meta">${fileSizeText}</div>
                            </a>
                        </div>
                    </li>`;
                    
                 targetList.insertAdjacentHTML('beforeend', manualHtml);
                 const manualRow = targetList.lastElementChild;
                 if (!findValidAttachmentRow([manualRow])) {
                     manualRow?.remove();
                     throw new Error('Yeni görsel satırı doğrulanamadı; eski görsel korunuyor.');
                 }
                 try {
                     await activateXfElements([manualRow]);
                 } catch (error) {
                     manualRow.remove();
                     throw error;
                 }

                 finalizeUpload(originalRow, overlay);
            }
            else {
                showToast("Yüklendi ama liste güncellenemedi.", "warning");
                closeEditorOverlay(overlay);
            }
        } else {
            throw new Error(data.error || "Sunucu hatası (Status not ok)");
        }
    } catch(e) {
        console.error("Yükleme Hatası:", e);
        showToast("Yükleme başarısız! Görseliniz korunuyor.", "error");
        
        // Hata Durumunda İndirme Butonu Aktif Et
        saveBtn.disabled = false;
        saveBtn.innerHTML = '<i class="fa fa-download"></i> Hata! İndir';
        saveBtn.classList.add('danger'); 
        saveBtn.onclick = () => {
             downloadBlob(blob, filename);
        };
    }
}

// Yükleme sonrası ortak temizlik işlemleri
function finalizeUpload(originalRow, overlay) {
    // Yeni elemanlar için event listener'ları tekrar bağla
    enhanceAttachments(); 
    
    // Eski görseli sil (Sadece yeni görsel başarıyla eklendiyse)
    const deleteBtn = originalRow.querySelector('.file-deleteLink[data-action="delete"]');
    if (deleteBtn) {
        deleteBtn.click();
        showToast("İşlem tamamlandı!", "success");
    } else {
        console.warn("Silme butonu bulunamadı, eski görsel kaldı.");
        showToast("Yeni görsel yüklendi ancak eski görsel otomatik silinemedi.", "warning", 5000);
    }

    closeEditorOverlay(overlay);
}
