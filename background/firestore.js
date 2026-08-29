/**
 * Hafif siklet Firestore REST API Yöneticisi
 * SDK kullanmadan direkt HTTP istekleri ile veritabanına erişir.
 */
const REQUEST_TIMEOUT_MS = 30000;

async function fetchWithTimeout(url, options = {}) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timeoutId);
    }
}

export class Firestore {
    constructor(config) {
        if (!config || !config.projectId || !config.apiKey) {
            console.error("Firestore Config Eksik:", config);
            throw new Error("Firebase yapılandırması eksik.");
        }
        this.projectId = config.projectId;
        this.apiKey = config.apiKey;
        this.baseUrl = `https://firestore.googleapis.com/v1/projects/${this.projectId}/databases/(default)/documents`;
    }

    /**
     * Belirtilen dokümanı getirir.
     * @param {string} collection Koleksiyon adı (örn: 'users')
     * @param {string} docId Doküman ID (örn: Technopat ID)
     */
    async getDoc(collection, docId) {
        const url = `${this.baseUrl}/${collection}/${docId}?key=${this.apiKey}`;
        try {
            const response = await fetchWithTimeout(url);
            if (response.status === 404) return null; // Doküman yoksa null dön
            
            const data = await response.json();
            if (!response.ok || data.error) {
                throw new Error(data?.error?.message || `Firestore HTTP ${response.status} hatası.`);
            }
            return this._parseDocument(data);
        } catch (e) {
            console.error("Firestore Get Error:", e);
            return null;
        }
    }

    /**
     * Kullanım sayacını atomic olarak 1 artırır.
     * Eğer doküman yoksa oluşturur.
     */
    async incrementUsage(userId, rankLabel, currentRank) {
        // Not: REST API'de karmaşık transaction işlemleri yerine
        // background.js tarafında okuma -> kontrol -> yazma mantığı (Optimistic Locking olmadan)
        // kullandığımız için buradaki increment fonksiyonunu, direkt setDoc ile yönetiyoruz.
    }

    /**
     * Basit yazma işlemi (Dokümanı oluşturur veya üzerine yazar)
     */
    async setDoc(collection, docId, data) {
        const params = new URLSearchParams({ key: this.apiKey });
        // Firestore PATCH without an update mask can replace fields that are not included
        // in this request. Explicitly mask our fields so metadata such as customLimit or
        // server-managed flags stays untouched.
        for (const fieldName of Object.keys(data || {})) {
            params.append('updateMask.fieldPaths', fieldName);
        }
        const url = `${this.baseUrl}/${collection}/${docId}?${params.toString()}`;
        const body = {
            fields: this._formatFields(data)
        };

        const response = await fetchWithTimeout(url, {
            method: 'PATCH', // Merge update
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const result = await response.json();
        if (!response.ok || result?.error) {
            throw new Error(result?.error?.message || `Firestore HTTP ${response.status} hatası.`);
        }
        return result;
    }

    /**
     * Firebase REST formatını (stringValue, arrayValue vs.) normal JSON'a çevirir.
     */
    _parseDocument(doc) {
        if (!doc || !doc.fields) return {};
        const result = {};
        for (const [key, fieldObj] of Object.entries(doc.fields)) {
            result[key] = this._parseValue(fieldObj);
        }
        return result;
    }

    /**
     * Tekil bir alan değerini ayrıştırır (Recursive çalışabilir).
     */
    _parseValue(fieldObj) {
        if (fieldObj.stringValue !== undefined) return fieldObj.stringValue;
        if (fieldObj.integerValue !== undefined) return parseInt(fieldObj.integerValue, 10);
        if (fieldObj.doubleValue !== undefined) return parseFloat(fieldObj.doubleValue);
        if (fieldObj.booleanValue !== undefined) return fieldObj.booleanValue;
        
        if (fieldObj.mapValue !== undefined) {
            const mapResult = {};
            if (fieldObj.mapValue.fields) {
                for (const [k, v] of Object.entries(fieldObj.mapValue.fields)) {
                    mapResult[k] = this._parseValue(v);
                }
            }
            return mapResult;
        }

        if (fieldObj.arrayValue !== undefined) {
            if (!fieldObj.arrayValue.values) return [];
            return fieldObj.arrayValue.values.map(v => this._parseValue(v));
        }

        return null;
    }

    /**
     * Normal JSON verisini Firebase field formatına çevirir.
     */
    _formatFields(data) {
        const fields = {};
        for (const [key, value] of Object.entries(data)) {
            if (typeof value === 'string') fields[key] = { stringValue: value };
            else if (typeof value === 'number') {
                if (Number.isInteger(value)) {
                    fields[key] = { integerValue: value.toString() };
                } else {
                    fields[key] = { doubleValue: value };
                }
            }
            else if (typeof value === 'boolean') fields[key] = { booleanValue: value };
        }
        return fields;
    }
}
