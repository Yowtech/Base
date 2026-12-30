/**
 * Rich response helpers (tables, code blocks, citations, inline media).
 *
 * Security notes:
 * - No fabricated Meta AI provenance: this module never emits verification
 *   proofs, signatures, certificates, forwarded-AI-bot info, or a META_AI
 *   forward origin, and it has no donation/URL fallback. Every URL in the
 *   output was supplied explicitly by the caller and validated as https.
 * - Caller-supplied contextInfo is allowlisted; provenance/forwarding
 *   fields cannot be smuggled in through it.
 */
import { randomUUID } from 'crypto';
import { LANGUAGE_KEYWORDS } from '../WABinary/constants.js';

// Local copy of the code lexer pattern: this module deliberately does not
// import Defaults (which previously also supplied a donation URL fallback).
const LEXER_REGEX = /(\/\/.*|\/\*[\s\S]*?\*\/|#.*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[\s\S]*?`)|(\b[a-zA-Z_]\w*\b)(?=\s*\()|(\b[a-zA-Z_]\w*\b)|(\b\d+(?:\.\d+)?\b)|(\s+|[^\w\s]+)/g;
import { CodeHighlightType, RichSubMessageType } from '../Types/RichType.js';
import { proto } from '../../WAProto/index.js';

export const RICH_MAX_PAYLOAD_BYTES = 128 * 1024;
export const RICH_MAX_SUBMESSAGES = 50;
const MAX_TEXT_LENGTH = 10000;
const MAX_CODE_LENGTH = 20000;
const MAX_LINKS = 20;
const MAX_SOURCES_PER_LINK = 10;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 20;
const MAX_CELL_LENGTH = 1000;
const MAX_ITEMS = 20;
const MAX_LATEX_EXPRESSIONS = 20;
const MAX_URL_LENGTH = 2048;

const NOOP = new Set([]);

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function assertString(value, field, { max = MAX_TEXT_LENGTH, allowEmpty = false } = {}) {
    if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
        throw new TypeError(`${field} harus berupa string${allowEmpty ? '' : ' non-kosong'}`);
    }
    if (value.length > max) {
        throw new RangeError(`${field} melebihi batas ${max} karakter`);
    }
    return value;
}

function optionalString(value, field, options) {
    return value === undefined || value === null ? undefined : assertString(value, field, options);
}

/** Validate a caller-supplied URL. Only https, no credentials, no local hosts. */
export function validateRichUrl(value, field = 'url') {
    assertString(value, field, { max: MAX_URL_LENGTH });
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        throw new TypeError(`${field} bukan URL yang valid`);
    }
    if (parsed.protocol !== 'https:') {
        throw new TypeError(`${field} harus menggunakan https`);
    }
    if (parsed.username || parsed.password) {
        throw new TypeError(`${field} tidak boleh memuat kredensial`);
    }
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
        throw new TypeError(`${field} harus menunjuk host publik bernama`);
    }
    return parsed.href;
}

const CONTEXT_INFO_ALLOWLIST = new Set(['expiration', 'ephemeralSettingTimestamp', 'mentionedJid', 'isSpoiler']);

/**
 * Allowlist caller contextInfo. Forwarding/provenance fields
 * (isForwarded, forwardingScore, forwardOrigin, forwardedAiBotMessageInfo,
 * forwardedNewsletterMessageInfo, quotedMessage, ...) are rejected so a
 * rich message cannot claim an origin it does not have.
 */
export function sanitizeRichContextInfo(contextInfo) {
    if (contextInfo === undefined || contextInfo === null) return undefined;
    if (!isPlainObject(contextInfo)) {
        throw new TypeError('contextInfo harus berupa object');
    }
    const clean = {};
    for (const [key, value] of Object.entries(contextInfo)) {
        if (!CONTEXT_INFO_ALLOWLIST.has(key)) {
            throw new TypeError(`contextInfo.${key} tidak diizinkan pada rich message`);
        }
        if (value === undefined || value === null) continue;
        if (key === 'mentionedJid') {
            if (!Array.isArray(value) || value.length > 100 ||
                value.some((jid) => typeof jid !== 'string' || !/^[A-Za-z0-9._-]+@(s\.whatsapp\.net|lid)$/.test(jid))) {
                throw new TypeError('contextInfo.mentionedJid harus berupa array JID pengguna (maks 100)');
            }
            clean.mentionedJid = [...value];
        }
        else if (key === 'isSpoiler') {
            if (typeof value !== 'boolean') throw new TypeError('contextInfo.isSpoiler harus boolean');
            clean.isSpoiler = value;
        }
        else {
            const num = typeof value?.toNumber === 'function' ? value.toNumber() : Number(value);
            if (!Number.isSafeInteger(num) || num < 0) {
                throw new TypeError(`contextInfo.${key} harus berupa integer non-negatif`);
            }
            clean[key] = num;
        }
    }
    return Object.keys(clean).length ? clean : undefined;
}

export const tokenizeCode = (code, language = 'javascript') => {
    assertString(code, 'code', { max: MAX_CODE_LENGTH, allowEmpty: true });
    const lang = optionalString(language, 'language', { max: 64 }) || 'javascript';
    const keywords = LANGUAGE_KEYWORDS[lang] || NOOP;
    const blocks = [];
    LEXER_REGEX.lastIndex = 0;
    let match;
    while ((match = LEXER_REGEX.exec(code)) !== null) {
        if (match[0].length === 0) { // defensive: never spin on an empty match
            LEXER_REGEX.lastIndex += 1;
            continue;
        }
        if (match[1]) {
            blocks.push({ highlightType: CodeHighlightType.COMMENT, codeContent: match[1] });
        }
        else if (match[2]) {
            blocks.push({ highlightType: CodeHighlightType.STRING, codeContent: match[2] });
        }
        else if (match[3]) {
            blocks.push({
                highlightType: keywords.has(match[3]) ? CodeHighlightType.KEYWORD : CodeHighlightType.METHOD,
                codeContent: match[3],
            });
        }
        else if (match[4]) {
            blocks.push({
                highlightType: keywords.has(match[4]) ? CodeHighlightType.KEYWORD : CodeHighlightType.DEFAULT,
                codeContent: match[4],
            });
        }
        else if (match[5]) {
            blocks.push({ highlightType: CodeHighlightType.NUMBER, codeContent: match[5] });
        }
        else {
            blocks.push({ highlightType: CodeHighlightType.DEFAULT, codeContent: match[6] });
        }
        if (blocks.length > 10000) {
            throw new RangeError('code menghasilkan terlalu banyak token');
        }
    }
    return blocks;
};

function normalizeCodeBlocks(code, language) {
    if (typeof code === 'string') {
        return tokenizeCode(code, language);
    }
    if (!Array.isArray(code) || code.length === 0 || code.length > 10000) {
        throw new TypeError('code harus berupa string atau array code block non-kosong');
    }
    let total = 0;
    return code.map((block) => {
        if (!isPlainObject(block)) throw new TypeError('setiap code block harus berupa object');
        const codeContent = assertString(block.codeContent, 'codeBlock.codeContent', { max: MAX_CODE_LENGTH, allowEmpty: true });
        total += codeContent.length;
        if (total > MAX_CODE_LENGTH) throw new RangeError(`code melebihi batas ${MAX_CODE_LENGTH} karakter`);
        const highlightType = block.highlightType ?? CodeHighlightType.DEFAULT;
        if (!Object.values(CodeHighlightType).includes(highlightType)) {
            throw new TypeError('codeBlock.highlightType tidak dikenal');
        }
        return { highlightType, codeContent };
    });
}

function normalizeTableRows(table, { noHeading = false } = {}) {
    if (!Array.isArray(table) || table.length === 0 || table.length > MAX_TABLE_ROWS) {
        throw new TypeError(`table harus berupa array baris non-kosong (maks ${MAX_TABLE_ROWS})`);
    }
    return table.map((row, index) => {
        const items = Array.isArray(row) ? row : row?.items;
        if (!Array.isArray(items) || items.length === 0 || items.length > MAX_TABLE_COLUMNS) {
            throw new TypeError(`table row ${index} harus memiliki 1-${MAX_TABLE_COLUMNS} sel`);
        }
        return {
            isHeading: Array.isArray(row) ? (!noHeading && index === 0) : row.isHeading === true,
            items: items.map((item) => assertString(String(item ?? ''), 'table cell', { max: MAX_CELL_LENGTH, allowEmpty: true }))
        };
    });
}

function normalizeLatexExpressions(latex) {
    const list = Array.isArray(latex) ? latex : [latex];
    if (list.length === 0 || list.length > MAX_LATEX_EXPRESSIONS) {
        throw new TypeError(`latex harus berisi 1-${MAX_LATEX_EXPRESSIONS} ekspresi`);
    }
    return list.map((expression) => {
        if (typeof expression === 'string') {
            return { latexExpression: assertString(expression, 'latex expression', { max: MAX_CELL_LENGTH }) };
        }
        if (!isPlainObject(expression)) {
            throw new TypeError('setiap ekspresi latex harus berupa string atau object');
        }
        const clean = {
            latexExpression: assertString(expression.latexExpression ?? expression.expression ?? expression.text, 'latex expression', { max: MAX_CELL_LENGTH })
        };
        if (expression.url !== undefined && expression.url !== null) {
            clean.url = validateRichUrl(expression.url, 'latex.url');
        }
        for (const field of ['width', 'height', 'fontHeight', 'imageTopPadding', 'imageLeadingPadding', 'imageBottomPadding', 'imageTrailingPadding']) {
            if (expression[field] !== undefined && expression[field] !== null) {
                const num = Number(expression[field]);
                if (!Number.isFinite(num) || Math.abs(num) > 10000) {
                    throw new TypeError(`latex.${field} harus berupa angka terbatas`);
                }
                clean[field] = num;
            }
        }
        return clean;
    });
}

function normalizeInlineEntities(inlineEntities) {
    if (inlineEntities === undefined || inlineEntities === null) return undefined;
    if (!Array.isArray(inlineEntities) || inlineEntities.length > MAX_LINKS) {
        throw new TypeError(`inlineEntities harus berupa array (maks ${MAX_LINKS})`);
    }
    // Entities are embedded verbatim in the unified JSON; bound their size
    // and reject non-JSON values (functions, cycles) instead of crashing later.
    let serialized;
    try {
        serialized = JSON.stringify(inlineEntities);
    } catch {
        throw new TypeError('inlineEntities harus dapat diserialisasi ke JSON');
    }
    if (serialized === undefined || Buffer.byteLength(serialized, 'utf8') > 32 * 1024) {
        throw new RangeError('inlineEntities melebihi batas 32 KiB');
    }
    return JSON.parse(serialized);
}

function normalizeItems(items, field = 'items') {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) {
        throw new TypeError(`${field} harus berupa array non-kosong (maks ${MAX_ITEMS})`);
    }
    return items.map((item) => {
        if (!isPlainObject(item)) throw new TypeError(`setiap ${field} harus berupa object`);
        const reel = isPlainObject(item.reelItem) ? item.reelItem : item;
        const clean = {};
        if (reel.title !== undefined && reel.title !== null) clean.title = assertString(String(reel.title), `${field}.title`, { max: 500, allowEmpty: true });
        for (const urlField of ['profileIconUrl', 'thumbnailUrl', 'videoUrl']) {
            if (reel[urlField] !== undefined && reel[urlField] !== null) {
                clean[urlField] = validateRichUrl(reel[urlField], `${field}.${urlField}`);
            }
        }
        return { reelItem: clean };
    });
}

function normalizeAlignment(alignment) {
    if (alignment === undefined || alignment === null) return undefined;
    const values = proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment;
    if (typeof alignment === 'string' && alignment in values) return values[alignment];
    if (Number.isInteger(alignment) && Object.values(values).includes(alignment)) return alignment;
    throw new TypeError('alignment tidak dikenal');
}

function inlineImageSubmessage({ inlineImage, imageText, alignment, tapLinkUrl }) {
    const imageUrl = validateRichUrl(inlineImage, 'inlineImage');
    const cleanTap = tapLinkUrl === undefined || tapLinkUrl === null
        ? undefined
        : validateRichUrl(tapLinkUrl, 'tapLinkUrl');
    return {
        messageType: RichSubMessageType.INLINE_IMAGE,
        imageMetadata: {
            // Proto shape is an object, not a bare string.
            imageUrl: { imagePreviewUrl: imageUrl, imageHighResUrl: imageUrl, ...(cleanTap ? { sourceUrl: cleanTap } : {}) },
            ...(optionalString(imageText, 'imageText', { max: 1000, allowEmpty: true }) !== undefined ? { imageText } : {}),
            ...(normalizeAlignment(alignment) !== undefined ? { alignment: normalizeAlignment(alignment) } : {}),
            ...(cleanTap ? { tapLinkUrl: cleanTap } : {})
        }
    };
}

function placeholderSubmessage(value, field, label) {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ITEMS) {
        throw new TypeError(`${field} harus berupa array non-kosong (maks ${MAX_ITEMS})`);
    }
    return { messageType: RichSubMessageType.TEXT, messageText: label };
}

function optionalCount(value, field) {
    if (value === undefined || value === null) return undefined;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0 || num > 1e9) {
        throw new TypeError(`${field} harus berupa angka 0-1000000000`);
    }
    return num;
}

const dropUndefined = (obj) => Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined)
);

/**
 * Build one GenAIPostPrimitive (the same shape the AiRich composer in
 * yowtech-wave3.js emits). Shared so the legacy rich `posts` content key
 * renders as real post cards instead of the old 'POSTS' placeholder text.
 * Every URL is caller-supplied and https-validated; `is_verified` is only
 * ever the caller's own claim, never hardcoded.
 */
export function buildGenAIPostPrimitive(post) {
    if (!isPlainObject(post)) throw new TypeError('setiap post harus berupa object');
    const mediaUrl = post.mediaUrl ?? post.media_url ?? post.thumb ?? post.thumbnailUrl;
    const profileImage = post.profileImage ?? post.profile ?? post.authorProfileImage;
    const url = post.url ?? post.link;
    const timestamp = post.timestamp === undefined || post.timestamp === null
        ? Math.floor(Date.now() / 1000)
        : optionalCount(post.timestamp, 'post.timestamp');
    return dropUndefined({
        __typename: 'GenAIPostPrimitive',
        title: assertString(post.title, 'post.title', { max: 2000 }),
        caption: optionalString(post.caption, 'post.caption', { max: 5000 }),
        subtitle: optionalString(post.subtitle, 'post.subtitle', { max: 1000 }),
        author_display_name: optionalString(
            post.author ?? post.username ?? post.author_display_name,
            'post.author', { max: 500 }),
        author_profile_image: profileImage === undefined || profileImage === null
            ? undefined
            : validateRichUrl(profileImage, 'post.profileImage'),
        media_url: validateRichUrl(mediaUrl, 'post.mediaUrl'),
        url: url === undefined || url === null ? undefined : validateRichUrl(url, 'post.url'),
        likes: optionalCount(post.likes, 'post.likes'),
        comments: optionalCount(post.comments, 'post.comments'),
        shares: optionalCount(post.shares, 'post.shares'),
        source: optionalString(post.source, 'post.source', { max: 64 }),
        is_verified: typeof post.verified === 'boolean' ? post.verified
            : typeof post.is_verified === 'boolean' ? post.is_verified : undefined,
        timestamp
    });
}

/**
 * Legacy `posts` rich content -> a TEXT submessage carrying the first
 * post title (fallback text for clients without rich rendering) plus an
 * internal `postsPrimitive` marker that toUnified() turns into an
 * HScroll section of GenAIPostPrimitive cards. The marker is stripped
 * before the proto message is built; it never reaches the wire.
 */
function postsSubmessage(posts) {
    if (!Array.isArray(posts) || posts.length === 0 || posts.length > MAX_ITEMS) {
        throw new TypeError(`posts harus berupa array non-kosong (maks ${MAX_ITEMS})`);
    }
    const primitives = posts.map(buildGenAIPostPrimitive);
    return {
        messageType: RichSubMessageType.TEXT,
        messageText: primitives[0].title,
        postsPrimitive: primitives
    };
}

// Inject buffer into unifiedResponse.data to support proper rendering of rich messages (ex: tables and code blocks)
export const toUnified = (submessages, uuid) => {
    if (!Array.isArray(submessages) || submessages.length > RICH_MAX_SUBMESSAGES) {
        throw new TypeError(`submessages harus berupa array (maks ${RICH_MAX_SUBMESSAGES})`);
    }
    const responseId = uuid === undefined || uuid === null
        ? randomUUID()
        : assertString(String(uuid), 'responseId', { max: 128 });
    return {
        response_id: responseId,
        sections: submessages.map((submessage) => {
            if (!isPlainObject(submessage)) throw new TypeError('setiap submessage harus berupa object');
            switch (submessage.messageType) {
                case RichSubMessageType.CODE: {
                    const codeMetadata = submessage.codeMetadata;
                    if (!isPlainObject(codeMetadata) || !Array.isArray(codeMetadata.codeBlocks)) {
                        throw new TypeError('codeMetadata.codeBlocks wajib berupa array');
                    }
                    return {
                        view_model: {
                            primitive: {
                                language: codeMetadata.codeLanguage || 'javascript',
                                code_blocks: codeMetadata.codeBlocks.map((block) => ({
                                    content: String(block?.codeContent ?? ''),
                                    type: CodeHighlightType[block?.highlightType] || 'DEFAULT'
                                })),
                                __typename: 'GenAICodeUXPrimitive'
                            },
                            __typename: 'GenAISingleLayoutViewModel'
                        }
                    };
                }
                case RichSubMessageType.CONTENT_ITEMS:
                case RichSubMessageType.INLINE_IMAGE:
                case RichSubMessageType.LATEX:
                    return {};
                case RichSubMessageType.TABLE: {
                    const tableMetadata = submessage.tableMetadata;
                    if (!isPlainObject(tableMetadata) || !Array.isArray(tableMetadata.rows)) {
                        throw new TypeError('tableMetadata.rows wajib berupa array');
                    }
                    return {
                        view_model: {
                            primitive: {
                                title: tableMetadata.title || '',
                                rows: tableMetadata.rows.map((row) => ({
                                    is_header: row?.isHeading === true,
                                    cells: Array.isArray(row?.items) ? row.items.map(String) : [],
                                    markdown_cells: (Array.isArray(row?.items) ? row.items : []).map((item) => ({ text: String(item) }))
                                })),
                                __typename: 'GenATableUXPrimitive'
                            },
                            __typename: 'GenAISingleLayoutViewModel'
                        }
                    };
                }
                case RichSubMessageType.TEXT:
                    if (Array.isArray(submessage.postsPrimitive) && submessage.postsPrimitive.length) {
                        return {
                            __typename: 'GenAIUnifiedResponseSection',
                            view_model: {
                                __typename: 'GenAIHScrollLayoutViewModel',
                                primitives: submessage.postsPrimitive
                            }
                        };
                    }
                    return {
                        view_model: {
                            primitive: {
                                text: String(submessage.messageText ?? ''),
                                inline_entities: submessage.inlineEntities || [],
                                __typename: 'GenAIMarkdownTextUXPrimitive'
                            },
                            __typename: 'GenAISingleLayoutViewModel'
                        }
                    };
                default:
                    // Unknown caller-built submessages are not passed through
                    // verbatim into the unified payload.
                    return {};
            }
        })
    };
};

function submessageFromRichEntry(submessage) {
    if (!isPlainObject(submessage)) {
        throw new TypeError('setiap entri richResponse harus berupa object');
    }
    // latex before text: an entry may carry both (text is the latex caption).
    if (submessage.latex !== undefined && submessage.latex !== null) {
        return {
            messageType: RichSubMessageType.LATEX,
            latexMetadata: {
                text: optionalString(submessage.text, 'latex text', { allowEmpty: true }) ?? '',
                expressions: normalizeLatexExpressions(submessage.latex)
            }
        };
    }
    if (submessage.code !== undefined && submessage.code !== null) {
        const language = optionalString(submessage.language, 'language', { max: 64 }) || 'javascript';
        return {
            messageType: RichSubMessageType.CODE,
            codeMetadata: { codeLanguage: language, codeBlocks: normalizeCodeBlocks(submessage.code, language) }
        };
    }
    if (submessage.table !== undefined && submessage.table !== null) {
        return {
            messageType: RichSubMessageType.TABLE,
            tableMetadata: {
                title: optionalString(submessage.title, 'table title', { max: 500, allowEmpty: true }) ?? '',
                rows: normalizeTableRows(submessage.table, { noHeading: submessage.noHeading === true })
            }
        };
    }
    if (submessage.inlineImage !== undefined && submessage.inlineImage !== null) {
        return inlineImageSubmessage(submessage);
    }
    if (submessage.items !== undefined && submessage.items !== null) {
        return {
            messageType: RichSubMessageType.CONTENT_ITEMS,
            contentItemsMetadata: {
                itemsMetadata: normalizeItems(submessage.items),
                contentType: proto.AIRichResponseContentItemsMetadata.ContentType.CAROUSEL
            }
        };
    }
    if (submessage.inlineVideo !== undefined && submessage.inlineVideo !== null) {
        validateRichUrl(submessage.inlineVideo, 'inlineVideo');
        return { messageType: RichSubMessageType.TEXT, messageText: 'INLINE_VIDEO' };
    }
    if (submessage.posts !== undefined && submessage.posts !== null) return postsSubmessage(submessage.posts);
    if (submessage.products !== undefined && submessage.products !== null) return placeholderSubmessage(submessage.products, 'products', 'PRODUCTS');
    if (submessage.suggested !== undefined && submessage.suggested !== null) return placeholderSubmessage(submessage.suggested, 'suggested', 'SUGGESTED_PROMPT');
    if (submessage.text !== undefined && submessage.text !== null) {
        const inlineEntities = normalizeInlineEntities(submessage.inlineEntities);
        return {
            messageType: RichSubMessageType.TEXT,
            messageText: assertString(submessage.text, 'text'),
            ...(inlineEntities ? { inlineEntities } : {})
        };
    }
    throw new TypeError('entri richResponse tidak memiliki konten yang dikenal (text/code/table/latex/inlineImage/items/...)');
}

export const prepareRichResponseMessage = (content) => {
    if (!isPlainObject(content)) {
        throw new TypeError('prepareRichResponseMessage: content harus berupa object');
    }
    const { alignment, code, contentText, contextInfo, disclaimerText, footerText, headerText, imageText, inlineImage, inlineVideo, items, language, latex, links, noHeading, posts, products, suggested, richResponse, table, tapLinkUrl, text, title } = content;
    let submessages = [];
    if (richResponse !== undefined && richResponse !== null) {
        if (!Array.isArray(richResponse) || richResponse.length === 0 || richResponse.length > RICH_MAX_SUBMESSAGES) {
            throw new TypeError(`richResponse harus berupa array non-kosong (maks ${RICH_MAX_SUBMESSAGES})`);
        }
        submessages = richResponse.map(submessageFromRichEntry);
    }
    else {
        if (headerText !== undefined && headerText !== null) {
            submessages.push({ messageType: RichSubMessageType.TEXT, messageText: assertString(headerText, 'headerText') });
        }
        if (contentText !== undefined && contentText !== null) {
            submessages.push({ messageType: RichSubMessageType.TEXT, messageText: assertString(contentText, 'contentText') });
        }
        if (code !== undefined && code !== null) {
            const codeLanguage = optionalString(language, 'language', { max: 64 }) || 'javascript';
            submessages.push({
                messageType: RichSubMessageType.CODE,
                codeMetadata: { codeLanguage, codeBlocks: normalizeCodeBlocks(code, codeLanguage) }
            });
        }
        if (items !== undefined && items !== null) {
            submessages.push({
                messageType: RichSubMessageType.CONTENT_ITEMS,
                contentItemsMetadata: {
                    itemsMetadata: normalizeItems(items),
                    contentType: proto.AIRichResponseContentItemsMetadata.ContentType.CAROUSEL
                }
            });
        }
        if (inlineImage !== undefined && inlineImage !== null) {
            submessages.push(inlineImageSubmessage({ inlineImage, imageText, alignment, tapLinkUrl }));
        }
        if (inlineVideo !== undefined && inlineVideo !== null) {
            validateRichUrl(inlineVideo, 'inlineVideo');
            submessages.push({ messageType: RichSubMessageType.TEXT, messageText: 'INLINE_VIDEO' });
        }
        if (latex !== undefined && latex !== null) {
            submessages.push({
                messageType: RichSubMessageType.LATEX,
                latexMetadata: {
                    text: optionalString(text ?? contentText, 'latex text', { allowEmpty: true }) ?? '',
                    expressions: normalizeLatexExpressions(latex)
                }
            });
        }
        if (links !== undefined && links !== null) {
            if (!Array.isArray(links) || links.length === 0 || links.length > MAX_LINKS) {
                throw new TypeError(`links harus berupa array non-kosong (maks ${MAX_LINKS})`);
            }
            links.forEach((linkField, index) => {
                if (!isPlainObject(linkField)) throw new TypeError('setiap links harus berupa object');
                // No fallback URL: a citation without an explicit caller URL is an error.
                const url = validateRichUrl(linkField.url, `links[${index}].url`);
                const hostname = new URL(url).hostname;
                const linkText = assertString(linkField.text, `links[${index}].text`, { max: 2000 });
                let sources = [];
                if (linkField.sources !== undefined && linkField.sources !== null) {
                    if (!Array.isArray(linkField.sources) || linkField.sources.length > MAX_SOURCES_PER_LINK) {
                        throw new TypeError(`links[${index}].sources harus berupa array (maks ${MAX_SOURCES_PER_LINK})`);
                    }
                    sources = linkField.sources.map((sourceField, sourceIndex) => {
                        if (!isPlainObject(sourceField)) throw new TypeError('setiap source harus berupa object');
                        const sourceUrl = sourceField.url === undefined || sourceField.url === null
                            ? url
                            : validateRichUrl(sourceField.url, `links[${index}].sources[${sourceIndex}].url`);
                        return {
                            source_type: 'THIRD_PARTY',
                            source_display_name: optionalString(sourceField.displayName, 'source.displayName', { max: 200 }) || new URL(sourceUrl).hostname,
                            source_subtitle: optionalString(sourceField.subtitle, 'source.subtitle', { max: 200, allowEmpty: true }) ?? '',
                            source_url: sourceUrl
                        };
                    });
                }
                const prefix = 'SS_' + index;
                submessages.push({
                    messageType: RichSubMessageType.TEXT,
                    messageText: linkText + ` {{${prefix}}}¹{{/${prefix}}} `,
                    inlineEntities: [{
                        key: prefix,
                        metadata: {
                            reference_id: index + 1,
                            reference_url: url,
                            reference_title: optionalString(linkField.title, 'link.title', { max: 500 }) || hostname,
                            reference_display_name: optionalString(linkField.displayName, 'link.displayName', { max: 200 }) || hostname,
                            sources,
                            __typename: 'GenAISearchCitationItem'
                        }
                    }]
                });
            });
        }
        if (posts !== undefined && posts !== null) submessages.push(postsSubmessage(posts));
        if (products !== undefined && products !== null) submessages.push(placeholderSubmessage(products, 'products', 'PRODUCTS'));
        if (suggested !== undefined && suggested !== null) submessages.push(placeholderSubmessage(suggested, 'suggested', 'SUGGESTED_PROMPT'));
        if (table !== undefined && table !== null) {
            submessages.push({
                messageType: RichSubMessageType.TABLE,
                tableMetadata: {
                    title: optionalString(title, 'table title', { max: 500, allowEmpty: true }) ?? '',
                    rows: normalizeTableRows(table, { noHeading: noHeading === true })
                }
            });
        }
        if (footerText !== undefined && footerText !== null) {
            submessages.push({ messageType: RichSubMessageType.TEXT, messageText: assertString(footerText, 'footerText') });
        }
    }
    if (submessages.length === 0) {
        throw new TypeError('prepareRichResponseMessage: tidak ada konten rich yang dapat dikirim');
    }
    if (submessages.length > RICH_MAX_SUBMESSAGES) {
        throw new RangeError(`submessages melebihi batas ${RICH_MAX_SUBMESSAGES}`);
    }
    const uuid = randomUUID();
    const unified = toUnified(submessages, uuid);
    const unifiedBytes = Buffer.from(JSON.stringify(unified), 'utf8');
    if (unifiedBytes.byteLength > RICH_MAX_PAYLOAD_BYTES) {
        throw new RangeError(`rich payload melebihi batas ${RICH_MAX_PAYLOAD_BYTES} byte`);
    }
    const cleanContextInfo = sanitizeRichContextInfo(contextInfo);
    const wireSubmessages = submessages.map(({ postsPrimitive, ...rest }) => rest);
    const richResponseMessage = proto.AIRichResponseMessage.create({
        submessages: wireSubmessages,
        messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
        unifiedResponse: { data: unifiedBytes },
        ...(cleanContextInfo ? { contextInfo: cleanContextInfo } : {})
    });
    const message = wrapToBotForwardedMessage(richResponseMessage);
    const botMetadata = message.messageContextInfo.botMetadata;
    if (disclaimerText !== undefined && disclaimerText !== null) {
        botMetadata.messageDisclaimerText = assertString(disclaimerText, 'disclaimerText', { max: 1000 });
    }
    botMetadata.botResponseId = uuid;
    return message;
};

/**
 * @deprecated Fabricated verification material is no longer generated.
 * Kept as an export so existing imports fail loudly instead of silently
 * producing a fake Meta AI signature.
 */
export const botMetadataSignature = () => {
    throw new Error('botMetadataSignature tidak lagi tersedia: signature palsu tidak dibuat');
};

/** @deprecated See botMetadataSignature. */
export const botMetadataCertificate = () => {
    throw new Error('botMetadataCertificate tidak lagi tersedia: sertifikat palsu tidak dibuat');
};

export const wrapToBotForwardedMessage = (richResponseMessage) => {
    if (!isPlainObject(richResponseMessage)) {
        throw new TypeError('wrapToBotForwardedMessage: richResponseMessage harus berupa object');
    }
    return {
        messageContextInfo: {
            // Intentionally empty: no verificationMetadata/proofs. Callers may
            // add their own disclaimer/response id, nothing that claims an
            // external provenance.
            botMetadata: {}
        },
        botForwardedMessage: {
            message: { richResponseMessage }
        }
    };
};
