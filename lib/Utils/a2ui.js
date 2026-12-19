import { randomBytes, randomUUID } from 'crypto';
import { proto } from '../../WAProto/index.js';
import { generateWAMessageFromContent } from './messages.js';
import { sanitizeRichContextInfo, validateRichUrl } from './rich-message-utils.js';
import { buildBloksWidget } from './bloks-widget.js';

const DEFAULT_CATALOG_ID = 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json';
export const A2UI_MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_COMPONENTS = 200;
const MAX_CHILDREN = 50;
const MAX_OPTIONS = 50;
const MAX_LIST_ITEMS = 50;
const MAX_BUTTONS = 10;
const MAX_TEXT_LENGTH = 5000;
const MAX_LABEL_LENGTH = 500;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const JID_PATTERN = /^[A-Za-z0-9._-]+@(s\.whatsapp\.net|lid|g\.us|newsletter|bot)$/;
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function assertText(value, field, max = MAX_TEXT_LENGTH) {
    if (typeof value !== 'string' || value.length > max) {
        throw new TypeError(`${field} harus berupa string (maks ${max} karakter)`);
    }
    return value;
}

function assertVariant(value, field) {
    if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)) {
        throw new TypeError(`${field} tidak valid`);
    }
    return value;
}

function assertJsonValue(value, field, maxBytes = 8192) {
    let serialized;
    try {
        serialized = JSON.stringify(value);
    } catch {
        throw new TypeError(`${field} harus dapat diserialisasi ke JSON`);
    }
    if (serialized === undefined || Buffer.byteLength(serialized, 'utf8') > maxBytes) {
        throw new RangeError(`${field} melebihi batas ${maxBytes} byte`);
    }
    return JSON.parse(serialized);
}

function assertChildIds(children, field) {
    if (!Array.isArray(children) || children.length === 0 || children.length > MAX_CHILDREN ||
        children.some((id) => typeof id !== 'string' || !ID_PATTERN.test(id))) {
        throw new TypeError(`${field} memerlukan 1-${MAX_CHILDREN} id child yang valid`);
    }
    if (new Set(children).size !== children.length) {
        throw new TypeError(`${field} tidak boleh memuat id child duplikat`);
    }
    return [...children];
}

/** Builder deklaratif untuk widget BloksWidget/A2UI. Rendering bergantung pada dukungan klien WhatsApp. */
export class A2UI {
    constructor({ catalogId = DEFAULT_CATALOG_ID, version = 'v0.9' } = {}) {
        // Catalog ids are URLs the client may resolve: https only, no credentials.
        this._catalogId = validateRichUrl(catalogId, 'catalogId');
        if (typeof version !== 'string' || !/^v\d+(?:\.\d+){0,2}$/.test(version)) {
            throw new TypeError('version harus berupa versi seperti "v0.9"');
        }
        this._version = version;
        this._components = new Map();
        this._counter = 0;
        this._rootChildren = [];
        this._listCardPayload = undefined;
    }
    #nextId(prefix) { return `${prefix}_${(this._counter++).toString(36)}`; }
    #reg(id, component, extra = {}) {
        id ??= this.#nextId(component.toLowerCase());
        if (typeof id !== 'string' || !ID_PATTERN.test(id) || id === 'root') {
            throw new TypeError('Component id harus berupa string valid dan bukan "root"');
        }
        if (this._components.has(id)) throw new Error(`Component id "${id}" sudah digunakan`);
        if (this._components.size >= MAX_COMPONENTS) {
            throw new RangeError(`A2UI melebihi batas ${MAX_COMPONENTS} komponen`);
        }
        this._components.set(id, { id, component, ...extra });
        return id;
    }
    #childId(childId, field) {
        if (typeof childId !== 'string' || !ID_PATTERN.test(childId)) {
            throw new TypeError(`${field} memerlukan id komponen child yang valid`);
        }
        return childId;
    }
    text(text, { id, variant = 'body' } = {}) {
        return this.#reg(id, 'Text', { text: assertText(text, 'text'), variant: assertVariant(variant, 'variant') });
    }
    image(url, { id, variant, fit = 'cover' } = {}) {
        return this.#reg(id, 'Image', {
            url: validateRichUrl(url, 'image url'),
            ...(variant !== undefined ? { variant: assertVariant(variant, 'variant') } : {}),
            fit: assertVariant(fit, 'fit')
        });
    }
    video(url, { id } = {}) {
        return this.#reg(id, 'Video', { url: validateRichUrl(url, 'video url') });
    }
    checkbox(label, { id, value = false } = {}) {
        return this.#reg(id, 'CheckBox', { label: assertText(String(label ?? ''), 'label', MAX_LABEL_LENGTH), value: Boolean(value) });
    }
    textField(label, { id, variant = 'text' } = {}) {
        return this.#reg(id, 'TextField', { label: assertText(String(label ?? ''), 'label', MAX_LABEL_LENGTH), variant: assertVariant(variant, 'variant') });
    }
    button(childId, { id, variant = 'primary', action } = {}) {
        return this.#reg(id, 'Button', {
            child: this.#childId(childId, 'button(childId)'),
            variant: assertVariant(variant, 'variant'),
            ...(action !== undefined ? { action: assertJsonValue(action, 'button action') } : {})
        });
    }
    card(childId, { id } = {}) {
        return this.#reg(id, 'Card', { child: this.#childId(childId, 'card(childId)') });
    }
    column(children = [], { id, justify, align } = {}) {
        return this.#reg(id, 'Column', {
            children: assertChildIds(children, 'column(children)'),
            ...(justify !== undefined ? { justify: assertVariant(justify, 'justify') } : {}),
            ...(align !== undefined ? { align: assertVariant(align, 'align') } : {})
        });
    }
    row(children = [], { id } = {}) {
        return this.#reg(id, 'Row', { children: assertChildIds(children, 'row(children)') });
    }
    divider({ id } = {}) { return this.#reg(id, 'Divider', {}); }
    choicePicker(label, options, { id, variant = 'mutuallyExclusive', value, displayStyle = 'checkbox', filterable = false } = {}) {
        if (!Array.isArray(options) || options.length === 0 || options.length > MAX_OPTIONS) {
            throw new TypeError(`choicePicker memerlukan 1-${MAX_OPTIONS} options`);
        }
        const cleanOptions = options.map((option, index) => {
            if (!isPlainObject(option)) throw new TypeError(`choicePicker options[${index}] harus berupa object`);
            return {
                label: assertText(String(option.label ?? ''), 'option label', MAX_LABEL_LENGTH),
                value: assertText(String(option.value ?? ''), 'option value', MAX_LABEL_LENGTH)
            };
        });
        return this.#reg(id, 'ChoicePicker', {
            label: assertText(String(label ?? ''), 'label', MAX_LABEL_LENGTH),
            variant: assertVariant(variant, 'variant'),
            ...(value !== undefined ? { value: assertJsonValue(value, 'choicePicker value', 2048) } : {}),
            options: cleanOptions,
            displayStyle: assertVariant(displayStyle, 'displayStyle'),
            filterable: Boolean(filterable)
        });
    }
    root(children) {
        this._rootChildren = assertChildIds(children, 'root(children)');
        return this;
    }
    listCard({ title, items, fallbackText, uuid = randomUUID() } = {}) {
        assertText(title, 'listCard title', MAX_LABEL_LENGTH);
        if (!title) throw new TypeError('listCard memerlukan title');
        if (!Array.isArray(items) || items.length === 0 || items.length > MAX_LIST_ITEMS) {
            throw new TypeError(`listCard memerlukan 1-${MAX_LIST_ITEMS} items`);
        }
        if (typeof uuid !== 'string' || !uuid || uuid.length > 128) {
            throw new TypeError('uuid harus berupa string non-kosong (maks 128 karakter)');
        }
        const fallback = fallbackText === undefined || fallbackText === null
            ? ''
            : assertText(fallbackText, 'fallbackText', 1000);
        const data = JSON.stringify({
            type: 'list_card',
            title,
            fallback_text: fallback,
            items: items.map((item, index) => {
                if (!isPlainObject(item)) throw new TypeError(`listCard items[${index}] harus berupa object`);
                return {
                    asset_id: item.assetId === undefined || item.assetId === null
                        ? randomUUID().replace(/-/g, '').slice(0, 17)
                        : assertText(String(item.assetId), 'assetId', 128),
                    asset_type: assertVariant(item.assetType ?? 'PRODUCT_ITEM', 'assetType'),
                    title: assertText(String(item.title ?? ''), 'item title', MAX_LABEL_LENGTH),
                    trailing_label: assertText(String(item.price ?? item.trailingLabel ?? ''), 'item trailing label', 200),
                    trailing_emphasis: assertVariant(item.emphasis ?? 'strong', 'emphasis')
                };
            })
        });
        if (Buffer.byteLength(data, 'utf8') > A2UI_MAX_PAYLOAD_BYTES) {
            throw new RangeError(`A2UI payload melebihi batas ${A2UI_MAX_PAYLOAD_BYTES} byte`);
        }
        this._listCardPayload = { uuid, data, type: 'im_a2ui', fallback };
        return this;
    }
    build({ uuid = randomUUID(), surfaceId, type = 'im_a2ui', wrapped = true } = {}) {
        if (typeof uuid !== 'string' || !uuid || uuid.length > 128) {
            throw new TypeError('uuid harus berupa string non-kosong (maks 128 karakter)');
        }
        if (typeof type !== 'string' || !/^[a-z0-9_]{1,64}$/.test(type)) {
            throw new TypeError('type A2UI tidak valid');
        }
        if (surfaceId !== undefined && (typeof surfaceId !== 'string' || !surfaceId || surfaceId.length > 256)) {
            throw new TypeError('surfaceId harus berupa string non-kosong (maks 256 karakter)');
        }
        if (this._listCardPayload) return { ...this._listCardPayload };
        if (!this._rootChildren.length) throw new Error('Panggil root([...ids]) sebelum build()');
        // Every reference (root, child, children) must resolve; dangling ids
        // previously produced payloads the client could not render.
        const assertKnown = (id) => {
            if (!this._components.has(id)) throw new Error(`Merujuk component id yang tidak dikenal: ${id}`);
        };
        this._rootChildren.forEach(assertKnown);
        for (const component of this._components.values()) {
            if (component.child) assertKnown(component.child);
            if (Array.isArray(component.children)) component.children.forEach(assertKnown);
        }
        const components = [{ id: 'root', component: 'Column', children: this._rootChildren }, ...this._components.values()];
        const data = wrapped
            ? { version: this._version, createSurface: { surfaceId: surfaceId ?? `starcore-widget=${uuid}`, catalogId: this._catalogId, components } }
            : { components };
        const serialized = JSON.stringify(data);
        if (Buffer.byteLength(serialized, 'utf8') > A2UI_MAX_PAYLOAD_BYTES) {
            throw new RangeError(`A2UI payload melebihi batas ${A2UI_MAX_PAYLOAD_BYTES} byte`);
        }
        return { uuid, data: serialized, type };
    }
}

function normalizeButtons(buttons) {
    if (!Array.isArray(buttons) || buttons.length > MAX_BUTTONS) {
        throw new TypeError(`buttons harus berupa array (maks ${MAX_BUTTONS})`);
    }
    return buttons.map((button, index) => {
        if (!isPlainObject(button)) throw new TypeError(`buttons[${index}] harus berupa object`);
        const name = button.name ?? 'cta_url';
        if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(name)) {
            throw new TypeError(`buttons[${index}].name tidak valid`);
        }
        let params = button.params ?? {};
        if (typeof params === 'string') {
            if (Buffer.byteLength(params, 'utf8') > 8192) throw new RangeError('button params melebihi batas 8 KiB');
            try {
                params = JSON.parse(params);
            } catch {
                throw new TypeError(`buttons[${index}].params harus berupa JSON yang valid`);
            }
        }
        params = assertJsonValue(params, `buttons[${index}].params`);
        if (!isPlainObject(params)) throw new TypeError(`buttons[${index}].params harus berupa object`);
        // Any URL a button can open must be an explicit https URL.
        for (const key of ['url', 'cta_url', 'link']) {
            if (params[key] !== undefined && params[key] !== null) {
                params[key] = validateRichUrl(params[key], `buttons[${index}].params.${key}`);
            }
        }
        if (name === 'cta_url' && !params.url) {
            throw new TypeError(`buttons[${index}] cta_url memerlukan params.url https`);
        }
        return { name, buttonParamsJson: JSON.stringify(params) };
    });
}

/** Mengirim widget A2UI dengan relayMessage target; format ini internal dan tidak dijamin dirender klien. */
export async function sendA2UIWidget(client, jid, {
    a2ui,
    bodyText = '',
    footer = '',
    buttons = [],
    contextInfo = {},
    expiration,
    quoted,
    type = 'im_a2ui',
    wrapped = true,
    singleScreen = false,
    userJid
} = {}) {
    if (!client || typeof client.relayMessage !== 'function') throw new TypeError('Socket harus menyediakan relayMessage()');
    if (typeof jid !== 'string' || !(JID_PATTERN.test(jid) || jid === 'status@broadcast')) {
        throw new TypeError('jid wajib berupa JID yang valid');
    }
    if (!(a2ui instanceof A2UI)) throw new TypeError('a2ui harus berupa instance A2UI');
    assertText(bodyText ?? '', 'bodyText');
    assertText(footer ?? '', 'footer', 1000);
    if (expiration !== undefined && expiration !== null &&
        (!Number.isSafeInteger(expiration) || expiration < 0)) {
        throw new TypeError('expiration harus berupa integer non-negatif');
    }

    const cleanButtons = normalizeButtons(buttons);
    const nativeFlowMessage = cleanButtons.length
        ? { buttons: cleanButtons, messageParamsJson: '{}', messageVersion: 1 }
        : { messageParamsJson: '' };
    // contextInfo is allowlisted (no forwarding/provenance override) and an
    // explicit expiration cannot be overridden by a contextInfo expiration.
    const cleanContextInfo = sanitizeRichContextInfo({
        ...(isPlainObject(contextInfo) ? contextInfo : (() => { throw new TypeError('contextInfo harus berupa object'); })()),
        ...(expiration !== undefined && expiration !== null ? { expiration } : {})
    });
    const ctx = cleanContextInfo ? { contextInfo: cleanContextInfo } : {};
    const bloksWidget = buildBloksWidget(a2ui.build({ type, wrapped: Boolean(wrapped) }));
    const interactiveMessage = singleScreen
        ? { nativeFlowMessage, bloksWidget, ...ctx }
        : {
            header: { hasMediaAttachment: false },
            body: { text: bodyText ?? '' },
            footer: { text: footer ?? '' },
            nativeFlowMessage,
            bloksWidget,
            ...ctx
        };
    const messageContent = proto.Message.fromObject({
        messageContextInfo: { messageSecret: randomBytes(32) },
        interactiveMessage
    });
    const resolvedUserJid = userJid || client.user?.id || client.authState?.creds?.me?.id;
    const msg = generateWAMessageFromContent(jid, messageContent, { quoted, userJid: resolvedUserJid });
    const now = String(Math.floor(Date.now() / 1000));
    await client.relayMessage(msg.key.remoteJid, msg.message, {
        messageId: msg.key.id,
        additionalNodes: [{
            tag: 'biz',
            attrs: { actual_actors: '2', host_storage: '2', privacy_mode_ts: now },
            content: [
                { tag: 'interactive', attrs: { type: 'native_flow', v: '1' }, content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }] }
                // No fabricated quality_control/decision_source node.
            ]
        }]
    }, msg);
    return msg;
}

export default { A2UI, sendA2UIWidget, buildBloksWidget, A2UI_MAX_PAYLOAD_BYTES };
