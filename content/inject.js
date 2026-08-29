
(function() {
    // Prevent duplicate initialization
    if (window.TechnopatAIBridgeLoaded) {
        return;
    }
    window.TechnopatAIBridgeLoaded = true;

    const CHANNEL_IN = 'TP_AI_CONTENT_SCRIPT'; // Extension -> Page
    const CHANNEL_OUT = 'TP_AI_PAGE_SCRIPT';   // Page -> Extension

    // XenForo Font Size Mapping
    const SIZE_MAP = {
        '1': '9px', '2': '10px', '3': '12px', '4': '15px',
        '5': '18px', '6': '22px', '7': '26px'
    };
    
    /**
     * Converts XenForo/Froala HTML to BBCode (Data Extraction)
     */
    function htmlToBbCode(html) {
        if (!html) return "";

        const parser = new DOMParser();
        const doc = parser.parseFromString(`<div id="tp-ai-root">${html}</div>`, 'text/html');
        const root = doc.getElementById('tp-ai-root') || doc.body;

        // DOMParser metin düğümlerindeki HTML varlıklarını zaten bir kez çözer. Burada ikinci
        // kez decode etmek, kullanıcının özellikle yazdığı "&lt;" benzeri metinleri bozardı.
        const normalize = (value = "") => String(value)
            .replace(/\u00a0/g, ' ')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n[ \t]+/g, '\n')
            .replace(/\n{3,}/g, '\n\n');

        const getStyleValue = (el, prop) => {
            const inline = el.getAttribute('style') || '';
            const match = inline.match(new RegExp(`${prop}\\s*:\\s*([^;]+)`, 'i'));
            return match ? match[1].trim() : '';
        };

        const escapeBbCodeAttribute = (value = '') => String(value)
            .replace(/[\r\n]+/g, ' ')
            .replace(/"/g, '&quot;');

        const walkChildren = (node) => Array.from(node.childNodes).map(walk).join('');

        const walkList = (node, ordered = false) => {
            const items = Array.from(node.children)
                .filter(child => child.tagName && child.tagName.toLowerCase() === 'li')
                .map(li => `[*]${walkChildren(li).trim()}`)
                .filter(Boolean)
                .join('\n');
            return `\n[LIST${ordered ? '=1' : ''}]\n${items}\n[/LIST]\n`;
        };

        const walkQuote = (node) => {
            const parts = [];
            const quoteName = node.getAttribute('data-quote');
            const source = node.getAttribute('data-source');
            const attributes = node.getAttribute('data-attributes');

            if (quoteName) parts.push(quoteName);
            if (source) parts.push(source);
            if (attributes) parts.push(attributes);

            const contentNodes = Array.from(node.childNodes).filter(child => {
                if (child.nodeType !== Node.ELEMENT_NODE) return true;
                const className = child.getAttribute('class') || '';
                return !/bbCodeBlock-(title|expandLink)/i.test(className);
            });

            const content = contentNodes.map(walk).join('').trim();
            const attrs = parts.length ? `="${escapeBbCodeAttribute(parts.join(', '))}"` : '';
            return `\n[QUOTE${attrs}]${content}[/QUOTE]\n`;
        };

        function walk(node) {
            if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
            if (node.nodeType !== Node.ELEMENT_NODE) return '';

            const tag = node.tagName.toLowerCase();
            const className = node.getAttribute('class') || '';
            const content = () => walkChildren(node);

            if (/bbCodeBlock-(title|expandLink)/i.test(className)) return '';

            if (tag === 'br') return '\n';
            if (tag === 'blockquote') return walkQuote(node);
            if (tag === 'ul') return walkList(node, false);
            if (tag === 'ol') return walkList(node, true);
            if (tag === 'li') return `[*]${content().trim()}\n`;
            if (tag === 'h2') return `\n[HEADING=1]${content().trim()}[/HEADING]\n`;
            if (tag === 'h3') return `\n[HEADING=2]${content().trim()}[/HEADING]\n`;
            if (tag === 'h4') return `\n[HEADING=3]${content().trim()}[/HEADING]\n`;

            if (tag === 'pre') {
                const lang = node.getAttribute('data-lang') || '';
                const codeText = node.textContent || '';
                return `\n[CODE${lang ? '=' + lang : ''}]${codeText}[/CODE]\n`;
            }

            if (tag === 'strong' || tag === 'b') return `[B]${content()}[/B]`;
            if (tag === 'em' || tag === 'i') return `[I]${content()}[/I]`;
            if (tag === 'u') return `[U]${content()}[/U]`;
            if (tag === 's' || tag === 'strike') return `[S]${content()}[/S]`;
            if (tag === 'code') return `[ICODE]${node.textContent || ''}[/ICODE]`;

            if (tag === 'img') {
                if (/\bsmilie\b/i.test(className)) {
                    return node.getAttribute('alt') || node.getAttribute('title') || '';
                }

                const attachmentValue = node.getAttribute('data-attachment') || '';
                const attachmentId = node.getAttribute('data-attachment-id') || node.getAttribute('data-id') || (/^\d+$/u.test(attachmentValue) ? attachmentValue : '');
                const attachmentMode = node.getAttribute('data-attachment-type') || attachmentValue;
                if (/^\d+$/u.test(String(attachmentId || ''))) {
                    const mode = attachmentMode === 'thumb' ? 'thumb' : 'full';
                    return `[ATTACH=${mode}]${attachmentId}[/ATTACH]`;
                }

                const src = node.getAttribute('data-url') || node.getAttribute('data-src') || node.getAttribute('src') || '';
                return src ? `[IMG]${src}[/IMG]` : '';
            }

            if (tag === 'a') {
                const href = node.getAttribute('href') || '';
                const text = content();
                const userId = node.getAttribute('data-user-id');
                if (/\busername\b/i.test(className) && userId) return `[USER=${userId}]${text}[/USER]`;
                if (!href) return text;
                return text === href ? `[URL]${href}[/URL]` : `[URL="${escapeBbCodeAttribute(href)}"]${text}[/URL]`;
            }

            if (tag === 'span') {
                const inner = content();
                if (/bbCodeInlineSpoiler/i.test(className)) return `[ISPOILER]${inner}[/ISPOILER]`;

                const color = getStyleValue(node, 'color');
                if (color) return `[COLOR=${color}]${inner}[/COLOR]`;

                const fontSize = getStyleValue(node, 'font-size');
                if (fontSize) {
                    const bbSize = Object.entries(SIZE_MAP).find(([, px]) => px === fontSize)?.[0];
                    return bbSize ? `[SIZE=${bbSize}]${inner}[/SIZE]` : inner;
                }
                return inner;
            }

            if (tag === 'div' && /bbCodeSpoiler/i.test(className)) {
                const title = node.querySelector('.bbCodeSpoiler-button span')?.textContent?.trim() || '';
                const spoilerContent = node.querySelector('.bbCodeSpoiler-content .bbCodeBlock-content');
                const body = spoilerContent ? walkChildren(spoilerContent).trim() : content().trim();
                return `\n[SPOILER${title ? `="${title}"` : ''}]${body}[/SPOILER]\n`;
            }

            if (tag === 'p' || tag === 'div') {
                const inner = content();
                const align = getStyleValue(node, 'text-align').toLowerCase();
                if (align === 'center') return `[CENTER]${inner.trim()}[/CENTER]\n`;
                if (align === 'right') return `[RIGHT]${inner.trim()}[/RIGHT]\n`;
                if (align === 'justify') return `[JUSTIFY]${inner.trim()}[/JUSTIFY]\n`;
                if (align === 'left') return `[LEFT]${inner.trim()}[/LEFT]\n`;
                return `${inner}\n`;
            }

            return content();
        }

        return normalize(walkChildren(root)).trim();
    }

    /**
     * Converts BBCode to XenForo/Froala HTML (Data Injection)
     */
    function bbCodeToFroalaHtml(bbcode) {
        if (!bbcode) return "";
        let html = bbcode;

        const escapeAttr = (value = '') => String(value)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');

        const safeLink = (value = '') => {
            const raw = String(value).replace(/&amp;/g, '&').trim();
            try {
                const parsed = new URL(raw, location.origin);
                if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return null;
                return escapeAttr(raw);
            } catch {
                return null;
            }
        };

        const safeImageLink = (value = '') => {
            const raw = String(value).replace(/&amp;/g, '&').trim();
            try {
                const parsed = new URL(raw, location.origin);
                const sameOriginBlob = parsed.protocol === 'blob:' && parsed.origin === location.origin;
                if (!['http:', 'https:'].includes(parsed.protocol) && !sameOriginBlob) return null;
                return escapeAttr(raw);
            } catch {
                return null;
            }
        };

        const safeColor = (value = '') => {
            const raw = String(value).trim();
            return /^(?:#[0-9a-f]{3,8}|rgba?\([0-9.,%\s]+\)|hsla?\([0-9.,%\s]+\)|[a-z]{1,24})$/i.test(raw)
                ? escapeAttr(raw)
                : null;
        };

        // 1. Escape HTML entities
        html = html.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

        // 2. Handle Block Elements
        
        // LISTS
        html = html.replace(/\[LIST\]([\s\S]*?)\[\/LIST\]/gi, (match, content) => {
            let items = content.replace(/\[\*\]/g, '</li><li>');
            items = items.replace(/^<\/li>/, ''); 
            items += '</li>';
            items = items.replace(/<li>\s*<\/li>/g, '');
            return `<ul>${items}</ul>`;
        });
        html = html.replace(/\[LIST=1\]([\s\S]*?)\[\/LIST\]/gi, (match, content) => {
            let items = content.replace(/\[\*\]/g, '</li><li>');
            items = items.replace(/^<\/li>/, '');
            items += '</li>';
            items = items.replace(/<li>\s*<\/li>/g, '');
            return `<ol>${items}</ol>`;
        });

        // QUOTE
        html = html.replace(/\[QUOTE(?:=['"]?([^'"]*?)['"]?)?\]([\s\S]*?)\[\/QUOTE\]/gi, (match, attrs, content) => {
            let dataQuote = "";
            let dataSource = "";
            let dataAttributes = "";

            if (attrs) {
                attrs = attrs.trim();
                const parts = attrs.split(',').map(s => s.trim());
                parts.forEach(part => {
                    if (part.startsWith('post:')) dataSource = part;
                    else if (part.startsWith('member:')) dataAttributes = part;
                    else if (part) dataQuote = part;
                });
            }

            let attrString = "";
            if (dataQuote) attrString += ` data-quote="${dataQuote.replace(/"/g, '&quot;')}"`;
            if (dataSource) attrString += ` data-source="${dataSource.replace(/"/g, '&quot;')}"`;
            if (dataAttributes) attrString += ` data-attributes="${dataAttributes.replace(/"/g, '&quot;')}"`;

            return `<blockquote class="bbCodeBlock bbCodeBlock--expandable bbCodeBlock--quote"${attrString}><div class="bbCodeBlock-content"><div class="bbCodeBlock-expandContent">${content}</div></div></blockquote>`;
        });

        // CODE
        html = html.replace(/\[CODE(?:=(.*?))?\]([\s\S]*?)\[\/CODE\]/gi, (match, lang, content) => {
             // Keep real line breaks inside PRE protected from the global newline -> BR pass.
             const codeContent = content.replace(/\r?\n/g, '&#10;');
             return `<pre class="bbCodeCode" dir="ltr" data-xf-init="code-block" data-lang="${escapeAttr(lang || '')}">${codeContent}</pre>`;
        });

        // SPOILER
        html = html.replace(/\[SPOILER(?:="(.*?)")?\]([\s\S]*?)\[\/SPOILER\]/gi, '<div class="bbCodeSpoiler"><button type="button" class="bbCodeSpoiler-button"><span>$1</span></button><div class="bbCodeSpoiler-content"><div class="bbCodeBlock-content">$2</div></div></div>');
        
        // INLINE SPOILER
        html = html.replace(/\[ISPOILER\]([\s\S]*?)\[\/ISPOILER\]/gi, '<span class="bbCodeInlineSpoiler">$1</span>');

        // ALIGNMENT
        html = html.replace(/\[CENTER\]([\s\S]*?)\[\/CENTER\]/gi, '<p style="text-align: center;">$1</p>');
        html = html.replace(/\[RIGHT\]([\s\S]*?)\[\/RIGHT\]/gi, '<p style="text-align: right;">$1</p>');
        html = html.replace(/\[LEFT\]([\s\S]*?)\[\/LEFT\]/gi, '<p style="text-align: left;">$1</p>');
        html = html.replace(/\[JUSTIFY\]([\s\S]*?)\[\/JUSTIFY\]/gi, '<p style="text-align: justify;">$1</p>');

        // HEADINGS
        html = html.replace(/\[HEADING=1\]([\s\S]*?)\[\/HEADING\]/gi, '<h2>$1</h2>');
        html = html.replace(/\[HEADING=2\]([\s\S]*?)\[\/HEADING\]/gi, '<h3>$1</h3>');
        html = html.replace(/\[HEADING=3\]([\s\S]*?)\[\/HEADING\]/gi, '<h4>$1</h4>');

        // 3. Handle Inline Elements
        html = html.replace(/\[B\]([\s\S]*?)\[\/B\]/gi, '<strong>$1</strong>');
        html = html.replace(/\[I\]([\s\S]*?)\[\/I\]/gi, '<em>$1</em>');
        html = html.replace(/\[U\]([\s\S]*?)\[\/U\]/gi, '<u>$1</u>');
        html = html.replace(/\[S\]([\s\S]*?)\[\/S\]/gi, '<s>$1</s>');
        html = html.replace(/\[ICODE\]([\s\S]*?)\[\/ICODE\]/gi, '<code>$1</code>');

        // IMAGES: keep remote/attachment image BBCode as actual editor images. Unsafe
        // schemes fall back to harmless visible text instead of becoming executable HTML.
        html = html.replace(/\[IMG\]([\s\S]*?)\[\/IMG\]/gi, (match, imageUrl) => {
            const src = safeImageLink(imageUrl);
            return src ? `<img src="${src}" class="bbImage" alt="">` : imageUrl;
        });

        html = html.replace(/\[ATTACH(?:\s+type=['"]?(thumb|full)['"]?|=(thumb|full))?\](\d+)\[\/ATTACH\]/gi, (match, longMode, shortMode, attachmentId) => {
            const mode = (longMode || shortMode) === 'thumb' ? 'thumb' : 'full';
            return `<img src="/sosyal/attachments/${attachmentId}/" class="bbImage" data-attachment="${mode}" data-attachment-id="${attachmentId}" alt="">`;
        });
        
        // URL: allow only normal web/mail links. Never allow javascript:/data: schemes.
        html = html.replace(/\[URL\]([\s\S]*?)\[\/URL\]/gi, (match, urlText) => {
            const href = safeLink(urlText);
            return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${urlText}</a>` : urlText;
        });
        html = html.replace(/\[URL=['"]?(.*?)['"]?\]([\s\S]*?)\[\/URL\]/gi, (match, url, content) => {
            const href = safeLink(url);
            return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${content}</a>` : content;
        });

        // USER
        html = html.replace(/\[USER=(\d+)\]([\s\S]*?)\[\/USER\]/gi, '<a href="/sosyal/uye/$1/" class="username" data-user-id="$1">$2</a>');

        // COLOR & SIZE (FIXED: Uses ${content} instead of $2 to prevent literal string issues)
        html = html.replace(/\[COLOR=['"]?(.*?)['"]?\]([\s\S]*?)\[\/COLOR\]/gi, (match, color, content) => {
            const cleanColor = safeColor(color);
            return cleanColor ? `<span style="color: ${cleanColor};">${content}</span>` : content;
        });
        
        html = html.replace(/\[SIZE=['"]?(\d+)['"]?\]([\s\S]*?)\[\/SIZE\]/gi, (match, size, content) => {
            const px = SIZE_MAP[size];
            return px ? `<span style="font-size: ${px};">${content}</span>` : content;
        });

        // 4. Handle Newlines
        html = html.replace(/\n/g, '<br>');
        
        // Cleanup unnecessary <br>
        html = html.replace(/<\/ul><br>/gi, '</ul>');
        html = html.replace(/<\/ol><br>/gi, '</ol>');
        html = html.replace(/<\/blockquote><br>/gi, '</blockquote>');
        html = html.replace(/<\/pre><br>/gi, '</pre>');
        html = html.replace(/<\/h[234]><br>/gi, (match) => match.replace('<br>', '')); // Remove br after headings
        html = html.replace(/<br><ul>/gi, '<ul>');
        html = html.replace(/<br><ol>/gi, '<ol>');
        
        return html;
    }

    /**
     * Editör Instance'ını ID ile bulur.
     */
    function findEditorById(editorId) {
        const FroalaEditor = window.FroalaEditor;
        const $ = window.jQuery;
        if (FroalaEditor?.INSTANCES) {
            for (let i = 0; i < FroalaEditor.INSTANCES.length; i++) {
                const instance = FroalaEditor.INSTANCES[i];
                if (instance.$oel && instance.$oel.attr('id') === editorId) {
                    return instance;
                }
            }
        }
        
        if ($) {
            const nativeElement = document.getElementById(editorId);
            const $el = nativeElement ? $(nativeElement) : null;
            if ($el?.length && $el.data('froala.editor')) {
                return $el.data('froala.editor');
            }
        }

        return null;
    }

    function getNativeTextarea(editorId) {
        return document.getElementById(editorId);
    }

    function bbCodeToPlainTextFast(bbcode) {
        if (!bbcode) return "";
        return bbcode
            // Title generation should use the author's own prose, not quoted replies or
            // large code/log blocks. Remove their contents before stripping remaining BBCode.
            .replace(/\[QUOTE\b[^\]]*\][\s\S]*?\[\/QUOTE\]/gi, ' ')
            .replace(/\[CODE\b[^\]]*\][\s\S]*?\[\/CODE\]/gi, ' ')
            .replace(/\[(?:IMG|ATTACH|MEDIA)\b[^\]]*\][\s\S]*?\[\/(?:IMG|ATTACH|MEDIA)\]/gi, ' ')
            .replace(/\[\/?(B|I|U|S|URL|IMG|QUOTE|CODE|ICODE|LIST|\*|SPOILER|ISPOILER|ATTACH|MEDIA|CENTER|RIGHT|LEFT|HEADING(?:=\d+)?)\b[^\]]*\]/gi, '')
            .replace(/\[USER=\d+\]([^\[]*?)\[\/USER\]/gi, '$1')
            .replace(/\[COLOR=[^\]]+\]([\s\S]*?)\[\/COLOR\]/gi, '$1')
            .replace(/\[SIZE=[^\]]+\]([\s\S]*?)\[\/SIZE\]/gi, '$1')
            .replace(/\r/g, '')
            .trim();
    }

    function looksLikeHtml(text) {
        if (!text || typeof text !== 'string') return false;
        return /<\/?[a-z][\s\S]*>/i.test(text) || /&nbsp;|&lt;|&gt;/i.test(text);
    }

    function htmlToPlainTextFast(html) {
        if (!html) return "";
        const div = document.createElement("div");
        div.innerHTML = html;
        div.querySelectorAll('blockquote, pre, .bbCodeBlock--quote, .bbCodeCode').forEach(el => el.remove());
        return (div.textContent || div.innerText || "").trim();
    }

    // --- Action Handlers ---

    function handleGetBbCode(editorId) {
        const editor = findEditorById(editorId);
        
        if (editor) {
            // Fast path: XenForo keeps BBCode on original textarea in most cases.
            if (editor.$oel && typeof editor.$oel.val === 'function') {
                const raw = editor.$oel.val();
                if (raw && raw.trim()) {
                    if (!looksLikeHtml(raw)) return { bbcode: raw, wasRich: false };
                    // XF 2.3 bazı durumlarda HTML tutabiliyor; BBCode dönüşüm yoluna düş.
                }
            }

            if (editor.codeView && editor.codeView.isActive()) {
                const text = editor.codeView.get();
                if (!text && editor.$oel) return { bbcode: editor.$oel.val(), wasRich: false };
                return { bbcode: text, wasRich: false };
            } else {
                const html = editor.html.get();
                const bbcode = htmlToBbCode(html);
                return { bbcode: bbcode, wasRich: true };
            }
        }

        const nativeEl = getNativeTextarea(editorId);
        if (nativeEl) {
            return { bbcode: nativeEl.value, wasRich: false };
        }

        throw new Error("EDITOR_NOT_FOUND");
    }

    function handleSetBbCode(editorId, text) {
        const editor = findEditorById(editorId);

        if (editor) {
            const isCodeView = editor.codeView && editor.codeView.isActive();
            if (isCodeView) {
                editor.codeView.set(text);
                if(editor.$oel) {
                    editor.$oel.val(text);
                    editor.$oel.trigger('input');
                }
            } else {
                // Background responses are always BBCode/plain text. Treating user text such
                // as "<div>" as trusted HTML would both corrupt it and create an injection path.
                const html = bbCodeToFroalaHtml(text);
                editor.html.set(html);
            }
            
            if (editor.events) {
                editor.events.trigger('contentChanged');
                editor.events.trigger('keyup', [{
                    preventDefault:()=>{}, stopPropagation:()=>{}, target: editor.el
                }]);
                if(editor.undo) editor.undo.saveStep();
            }
            return { success: true };
        }

        const nativeEl = getNativeTextarea(editorId);
        if (nativeEl) {
            nativeEl.value = text;
            nativeEl.dispatchEvent(new Event('input', {bubbles: true}));
            nativeEl.dispatchEvent(new Event('change', {bubbles: true}));
            return { success: true };
        }

        throw new Error("EDITOR_NOT_FOUND");
    }

    function handleGetPlainText(editorId) {
        const editor = findEditorById(editorId);
        if (editor) {
            // Fast path from source textarea value.
            if (editor.$oel && typeof editor.$oel.val === 'function') {
                const raw = editor.$oel.val();
                if (raw && raw.trim()) {
                    return { content: looksLikeHtml(raw) ? htmlToPlainTextFast(raw) : bbCodeToPlainTextFast(raw) };
                }
            }

            if (editor.codeView && editor.codeView.isActive()) {
                return { content: bbCodeToPlainTextFast(editor.codeView.get()) };
            } else {
                const div = document.createElement("div");
                div.innerHTML = editor.html.get();
                return { content: div.textContent || div.innerText || "" };
            }
        }
        const nativeEl = getNativeTextarea(editorId);
        if (!nativeEl) return { content: "" };
        const raw = nativeEl.value || "";
        return { content: looksLikeHtml(raw) ? htmlToPlainTextFast(raw) : bbCodeToPlainTextFast(raw) };
    }

    function handleActivateXfElement(elementId) {
        if (!/^tp-ai-activate-[a-z0-9-]+$/iu.test(String(elementId || ''))) {
            throw new Error('INVALID_ELEMENT_ID');
        }
        const element = document.getElementById(elementId);
        if (!element) throw new Error('ELEMENT_NOT_FOUND');
        if (window.XF && typeof window.XF.activate === 'function') {
            window.XF.activate(element);
            return { success: true };
        }
        return { success: false, error: 'XF_ACTIVATE_UNAVAILABLE' };
    }

    // --- Message Listener ---
    window.addEventListener('message', async (event) => {
        if (event.source !== window || event.origin !== location.origin || event.data?.source !== CHANNEL_IN) return;
        const { action, reqId, editorId, ...payload } = event.data;
        let response = {};

        try {
            switch (action) {
                case 'GET_BBCODE':
                    response = handleGetBbCode(editorId);
                    break;
                case 'SET_BBCODE':
                    response = handleSetBbCode(editorId, payload.text);
                    break;
                case 'GET_PLAIN_TEXT':
                    response = handleGetPlainText(editorId);
                    break;
                case 'ACTIVATE_XF_ELEMENT':
                    response = handleActivateXfElement(payload.elementId);
                    break;
                default:
                    throw new Error("UNKNOWN_ACTION");
            }
        } catch (e) {
            console.error("[TechnopatAI Inject] Error:", e);
            response = { error: e.message || "UNKNOWN_BRIDGE_ERROR" };
        }

        window.postMessage({ source: CHANNEL_OUT, reqId, ...response }, location.origin);
    });

})();
