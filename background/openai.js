const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const MODEL_LIST_TIMEOUT_MS = 30000;
const GENERATION_TIMEOUT_MS = 120000;

function createApiError(message, status = 0, code = '') {
    const error = new Error(message || 'OpenAI API hatası.');
    error.status = status;
    error.code = code || '';
    error.provider = 'openai';
    return error;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = GENERATION_TIMEOUT_MS) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw createApiError('OpenAI isteği zaman aşımına uğradı.', 0, 'request_timeout');
        }
        throw createApiError(error?.message || 'OpenAI ağına bağlanılamadı.', 0, 'network_error');
    } finally {
        clearTimeout(timeoutId);
    }
}

async function readJsonResponse(response) {
    let data = null;
    try {
        data = await response.json();
    } catch {
        if (!response.ok) {
            throw createApiError(`OpenAI API HTTP ${response.status} hatası.`, response.status);
        }
        throw createApiError('OpenAI API yanıtı JSON olarak okunamadı.', response.status);
    }

    if (!response.ok || data?.error) {
        const apiError = data?.error || {};
        throw createApiError(
            apiError.message || `OpenAI API HTTP ${response.status} hatası.`,
            response.status,
            apiError.code || apiError.type || ''
        );
    }
    return data;
}

export function isOpenAITextModel(modelId) {
    const id = String(modelId || '').toLowerCase();
    if (!/^(gpt-|o\d+(?:-|$))/.test(id)) return false;
    return !/(realtime|audio|tts|transcrib|image|embedding|moderation|computer-use|computer_use|search-preview|deep-research|codex)/.test(id);
}

export async function listOpenAIModels(apiKey) {
    const response = await fetchWithTimeout(`${OPENAI_BASE_URL}/models`, {
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Accept': 'application/json'
        }
    }, MODEL_LIST_TIMEOUT_MS);
    const data = await readJsonResponse(response);
    return (Array.isArray(data.data) ? data.data : [])
        .filter(model => isOpenAITextModel(model.id))
        .map(model => ({ id: model.id, displayName: model.id }));
}

function extractOutputText(data) {
    const chunks = [];
    for (const item of (Array.isArray(data?.output) ? data.output : [])) {
        for (const content of (Array.isArray(item?.content) ? item.content : [])) {
            if (content?.type === 'output_text' && typeof content.text === 'string') {
                chunks.push(content.text);
            }
        }
    }

    // Some compatible Responses implementations may expose the SDK-style convenience field.
    if (chunks.length === 0 && typeof data?.output_text === 'string') {
        chunks.push(data.output_text);
    }
    return chunks.join('');
}

function extractRefusalText(data) {
    for (const item of (Array.isArray(data?.output) ? data.output : [])) {
        for (const content of (Array.isArray(item?.content) ? item.content : [])) {
            if (content?.type === 'refusal' && typeof content.refusal === 'string' && content.refusal.trim()) {
                return content.refusal.trim();
            }
        }
    }
    return '';
}

export async function generateOpenAI({ apiKey, model, prompt, instructions = '', useReasoning = false, maxOutputTokens = 2048 }) {
    const payload = {
        model,
        input: prompt,
        store: false,
        max_output_tokens: maxOutputTokens,
        ...(instructions ? { instructions } : {})
    };

    // GPT-5.6 supports an explicit none/low reasoning switch. Avoid sending the
    // field to unrelated/legacy models, which may reject unknown reasoning options.
    if (/^gpt-5\.6(?:-|$)/i.test(model)) {
        payload.reasoning = { effort: useReasoning ? 'low' : 'none' };
    }

    const response = await fetchWithTimeout(`${OPENAI_BASE_URL}/responses`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Accept': 'application/json'
        },
        body: JSON.stringify(payload)
    }, GENERATION_TIMEOUT_MS);

    const data = await readJsonResponse(response);
    if (data?.status === 'incomplete') {
        const reason = data?.incomplete_details?.reason;
        const suffix = reason ? ` (${reason})` : '';
        throw createApiError(`OpenAI yanıtı tamamlanamadı${suffix}. Çıktı sınırını artırıp tekrar deneyin.`, 0, 'incomplete_response');
    }

    const text = extractOutputText(data).trim();
    if (text) return { text, raw: data };

    const refusal = extractRefusalText(data);
    if (refusal) throw createApiError(`OpenAI isteği reddetti: ${refusal}`, 0, 'content_refusal');

    throw createApiError('OpenAI boş bir metin yanıtı döndürdü.', 0, 'empty_response');
}
