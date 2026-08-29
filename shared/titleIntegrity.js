/**
 * Pure helpers for title numeric fidelity.
 *
 * The title model is allowed to choose which source details are important, but it must
 * never invent or corrupt an explicit monetary value. These helpers normalize common
 * Turkish price/budget spellings so "40 bin", "40.000 TL" and "40k" compare as the
 * same value without forcing a particular display style on the generated title.
 */

const THOUSAND_SUFFIX_RE = String.raw`(?:bin(?:deki|lik|e|den|denki|de|in)?|k)`;
const MONEY_UNIT_RE = String.raw`(?:TL|₺|lira(?:sı|ya|yı|dan|da)?)`;
// Accept Turkish, English and space-grouped money spellings. The order matters:
// grouped forms must be consumed before the generic decimal alternative.
const NUMBER_RE = String.raw`(?:\d{1,3}(?:[\u00A0\u202F ]\d{3})+(?:[.,]\d{1,2})?|\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:[.,]\d+)?)`;
const NON_MONEY_COUNT_UNIT_RE = /^(?:\s|[,;:()\-–—]){0,5}(?:kişi|insan|kullanıcı|üye|takipçi|izlenme|görüntülenme|nüfus|adet|parça|satır(?:lık)?|kelime|karakter|puan|oy|devir|rpm|kilometre|km|metre|saat|gün|yıl|piksel|çözünürlük)\b/iu;

function parseNumericToken(raw) {
    const token = String(raw || '').trim().replace(/[\s\u00A0\u202F]+/g, '');
    if (!token) return null;

    // Turkish thousands notation: 2.500 / 1.250.000 / 2.500,00
    if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(token)) {
        const value = Number(token.replace(/\./g, '').replace(',', '.'));
        return Number.isFinite(value) ? value : null;
    }

    // Models occasionally use English grouping even in an otherwise Turkish title:
    // 2,500 / 1,250,000 / 2,500.00. Treat three-digit groups as thousands.
    if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(token)) {
        const value = Number(token.replace(/,/g, ''));
        return Number.isFinite(value) ? value : null;
    }

    // Plain integers are the overwhelmingly common case for forum budgets.
    if (/^\d+$/.test(token)) {
        const value = Number(token);
        return Number.isFinite(value) ? value : null;
    }

    // Decimal values (rare for money, but valid) use comma in Turkish. A single dot that
    // is not a thousands group is treated as a decimal separator as a compatibility path.
    if (/^\d+[,.]\d+$/.test(token)) {
        const value = Number(token.replace(',', '.'));
        return Number.isFinite(value) ? value : null;
    }

    return null;
}

function addFact(facts, value, raw, kind = 'money') {
    if (!Number.isFinite(value) || value < 0) return;
    const rounded = Math.round(value * 100) / 100;
    if (!facts.has(rounded)) {
        facts.set(rounded, { value: rounded, raw: String(raw || '').trim(), kind });
    }
}

function isClearlyNonMoneyCount(input, match) {
    if (!match || new RegExp(MONEY_UNIT_RE, 'iu').test(match[0])) return false;
    const following = String(input || '').slice((match.index || 0) + match[0].length, (match.index || 0) + match[0].length + 40);
    return NON_MONEY_COUNT_UNIT_RE.test(following);
}


function extractExplicitSentenceMoneyFacts(sentence) {
    const values = [];
    const input = String(sentence || '');

    const thousandRe = new RegExp(
        String.raw`(?<![\p{L}\p{N}])(${NUMBER_RE})\s*(${THOUSAND_SUFFIX_RE})(?:\s*${MONEY_UNIT_RE})?(?=\s|$|[.,;:!?"'’)])`,
        'giu'
    );
    for (const match of input.matchAll(thousandRe)) {
        const value = parseNumericToken(match[1]);
        if (value !== null) values.push(value * 1000);
    }

    const explicitUnitRe = new RegExp(
        String.raw`(?<![\p{L}\p{N}])(${NUMBER_RE})\s*(${MONEY_UNIT_RE})(?=\s|$|[.,;:!?"'’)])`,
        'giu'
    );
    for (const match of input.matchAll(explicitUnitRe)) {
        const value = parseNumericToken(match[1]);
        if (value !== null) values.push(value);
    }

    return values;
}

/**
 * Extract explicit monetary/budget values from Turkish forum prose.
 * Returns unique normalized values as numbers (TL base unit) plus their first raw spelling.
 */
export function extractMoneyFacts(text) {
    const input = String(text || '');
    const facts = new Map();
    const compositeSpans = [];

    // 2 bin 500 TL is a single amount, not two independent values (2.000 + 500).
    const compositeThousandRe = new RegExp(
        String.raw`(?<![\p{L}\p{N}])(\d{1,3})\s*bin\s+(${NUMBER_RE})\s*(${MONEY_UNIT_RE})(?=\s|$|[.,;:!?"'’)])`,
        'giu'
    );
    for (const match of input.matchAll(compositeThousandRe)) {
        const thousands = parseNumericToken(match[1]);
        const remainder = parseNumericToken(match[2]);
        if (thousands === null || remainder === null || remainder >= 1000) continue;
        addFact(facts, (thousands * 1000) + remainder, match[0], 'composite-thousand');
        compositeSpans.push([match.index, match.index + match[0].length]);
    }

    const overlapsComposite = match => {
        const start = match.index || 0;
        const end = start + match[0].length;
        return compositeSpans.some(([spanStart, spanEnd]) => start < spanEnd && end > spanStart);
    };

    // 35-40 bin / 35 - 40 bin TL / 70.000-110.000 TL
    const rangeRe = new RegExp(
        String.raw`(?<![\p{L}\p{N}])(${NUMBER_RE})\s*[-–—]\s*(${NUMBER_RE})\s*(${THOUSAND_SUFFIX_RE})?\s*(${MONEY_UNIT_RE})?(?=\s|$|[.,;:!?"'’)])`,
        'giu'
    );
    for (const match of input.matchAll(rangeRe)) {
        if (overlapsComposite(match)) continue;
        // Require either a thousand marker or an explicit money unit; otherwise this could
        // simply be a model range such as "14-16 inç" and is not a budget fact.
        if (!match[3] && !match[4]) continue;
        if (!match[4] && isClearlyNonMoneyCount(input, match)) continue;
        const left = parseNumericToken(match[1]);
        const right = parseNumericToken(match[2]);
        if (left === null || right === null) continue;
        const suffix = String(match[3] || '').toLocaleLowerCase('tr-TR');
        // Bare 4K/8K are overwhelmingly display-resolution terms, not budgets.
        if (suffix === 'k' && !match[4] && Math.max(left, right) < 10) continue;
        const multiplier = match[3] ? 1000 : 1;
        addFact(facts, left * multiplier, match[0], 'range');
        addFact(facts, right * multiplier, match[0], 'range');
    }

    // 40 bin / 40 bindeki / 40 binlik / 40k — unit may be omitted because "bin" itself
    // is enough to establish the scale in Turkish marketplace/forum language.
    const thousandRe = new RegExp(
        String.raw`(?<![\p{L}\p{N}])(${NUMBER_RE})\s*(${THOUSAND_SUFFIX_RE})(?:\s*${MONEY_UNIT_RE})?(?=\s|$|[.,;:!?"'’)])`,
        'giu'
    );
    for (const match of input.matchAll(thousandRe)) {
        if (overlapsComposite(match)) continue;
        const value = parseNumericToken(match[1]);
        if (value === null) continue;
        if (isClearlyNonMoneyCount(input, match)) continue;
        const suffix = String(match[2] || '').toLocaleLowerCase('tr-TR');
        // Avoid treating 4K/8K display resolution as 4.000/8.000 TL. Budget shorthand such
        // as 40k remains supported; explicit currency always remains unambiguous.
        const hasExplicitUnit = new RegExp(MONEY_UNIT_RE, 'iu').test(match[0]);
        if (suffix === 'k' && !hasExplicitUnit && value < 10) continue;
        addFact(facts, value * 1000, match[0], 'thousand');
    }

    // Contextual shorthand such as "40 bin lira, pazarlıkla 35 yaptı". We only
    // promote the bare value to thousands when the SAME sentence already establishes a
    // thousand-scale monetary value, keeping the inference narrow and deterministic.
    for (const sentence of input.split(/[.!?\n]+/u)) {
        const sentenceFactsBefore = extractExplicitSentenceMoneyFacts(sentence);
        const hasThousandScale = sentenceFactsBefore.some(value => value >= 1000 && value % 1000 === 0);
        if (!hasThousandScale) continue;

        const shorthandRe = /\b(?:pazarlık(?:la)?|son\s+fiyat(?:ı)?|en\s+son)\D{0,18}(\d{1,3})(?![\d.,])/giu;
        for (const match of sentence.matchAll(shorthandRe)) {
            const value = Number(match[1]);
            if (Number.isFinite(value) && value > 0) addFact(facts, value * 1000, match[0], 'contextual-thousand');
        }
    }

    // 40.000 TL / 1999 TL / 50 ₺ / 40.000 lira
    const explicitUnitRe = new RegExp(
        String.raw`(?<![\p{L}\p{N}])(${NUMBER_RE})\s*(${MONEY_UNIT_RE})(?=\s|$|[.,;:!?"'’)])`,
        'giu'
    );
    for (const match of input.matchAll(explicitUnitRe)) {
        if (overlapsComposite(match)) continue;
        const value = parseNumericToken(match[1]);
        if (value === null) continue;
        addFact(facts, value, match[0], 'explicit');
    }

    return [...facts.values()].sort((a, b) => a.value - b.value);
}

export function formatMoneyValue(value) {
    if (!Number.isFinite(value)) return '';
    if (Number.isInteger(value)) return `${Math.trunc(value).toLocaleString('tr-TR')} TL`;
    return `${value.toLocaleString('tr-TR', { maximumFractionDigits: 2 })} TL`;
}

export function buildMoneyIntegrityInstruction(sourceText) {
    const facts = extractMoneyFacts(sourceText);
    if (facts.length === 0) {
        return {
            facts,
            instruction: `SAYISAL DOĞRULAMA: Kaynakta açık bir para/bütçe değeri tespit edilmedi. Başlığa yeni bir para değeri uydurma.`
        };
    }

    const values = facts.map(fact => formatMoneyValue(fact.value)).join(', ');
    return {
        facts,
        instruction: `SAYISAL DOĞRULAMA (kod tarafından kaynaktan çıkarıldı): ${values}. Başlıkta para/bütçe değeri kullanacaksan yalnızca bu değerleri kullan. Değerleri 40.000 TL -> 000 TL gibi eksiltme, basamak düşürme, yuvarlama veya başka bir tutara dönüştürme.`
    };
}

/**
 * Validate only monetary values. The model may legitimately omit a source budget, but any
 * monetary value it does emit must be supported by the source. This catches the recurring
 * "40 bin -> 000 TL" failure without constraining normal title wording.
 */
export function validateTitleMoneyIntegrity(title, sourceFacts, options = {}) {
    const outputFacts = extractMoneyFacts(title);
    const sourceValues = new Set((sourceFacts || []).map(fact => fact.value));
    const outputValues = new Set(outputFacts.map(fact => fact.value));
    const issues = [];

    // Catch malformed zero-thousand outputs even when the generic extractor would parse it.
    if (/(?:^|\s)0{3}(?:\.0{3})*\s*(?:TL|₺|lira)\b/iu.test(String(title || ''))) {
        issues.push('Başlıkta eksik/bozulmuş "000 TL" değeri var.');
    }

    if (outputFacts.length > 0 && sourceValues.size === 0) {
        issues.push('Başlık kaynakta bulunmayan bir para/bütçe değeri içeriyor.');
    } else {
        for (const fact of outputFacts) {
            if (!sourceValues.has(fact.value)) {
                issues.push(`Başlıktaki ${formatMoneyValue(fact.value)} kaynak para/bütçe değerleriyle eşleşmiyor.`);
            }
        }
    }

    // A generated suggestion may legitimately omit an unimportant budget. A title edit is
    // different: its job is to correct the existing title without deleting information.
    // Callers can therefore require every source monetary value to survive the edit.
    if (options.requireAllSourceFacts === true) {
        for (const fact of (sourceFacts || [])) {
            if (!outputValues.has(fact.value)) {
                issues.push(`Kaynaktaki ${formatMoneyValue(fact.value)} düzeltilmiş başlıkta eksik.`);
            }
        }
    }

    return {
        valid: issues.length === 0,
        issues,
        outputFacts
    };
}
