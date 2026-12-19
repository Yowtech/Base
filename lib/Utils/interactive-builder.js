/**
 * Slim fluent builder over the existing local content primitives:
 * nativeFlow buttons, carousel cards, bloksWidget, and AI-rich
 * (richResponse/code/table/links/...) content keys. build() returns a
 * plain content object for sock.sendMessage(jid, content); it does not
 * replace or alter the pipeline MessageBuilder.
 */
import { buildBloksWidget } from './bloks-widget.js';
import { prepareRichResponseMessage, validateRichUrl } from './rich-message-utils.js';

const MAX_BUTTONS = 10;
const MAX_CARDS = 10;
const MAX_TEXT_LENGTH = 10000;
const JID_PATTERN = /^[A-Za-z0-9._-]+@(s\.whatsapp\.net|lid)$/;

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function assertText(value, field, { allowEmpty = false } = {}) {
    if (typeof value !== 'string' || (!allowEmpty && !value) || value.length > MAX_TEXT_LENGTH) {
        throw new TypeError(`${field} harus berupa string${allowEmpty ? '' : ' non-kosong'} (maks ${MAX_TEXT_LENGTH} karakter)`);
    }
    return value;
}

function normalizeButton(button, index = 0) {
    if (!isPlainObject(button)) throw new TypeError(`buttons[${index}] harus berupa object`);
    const kinds = ['id', 'url', 'copy', 'call', 'sections', 'name']
        .filter((key) => button[key] !== undefined && button[key] !== null);
    if (kinds.length !== 1) {
        throw new TypeError(`buttons[${index}] memerlukan tepat satu aksi: id, url, copy, call, sections, atau name`);
    }
    const kind = kinds[0];
    if (kind === 'name') {
        // Raw native-flow button, passed through to prepareNativeFlowButtons.
        if (typeof button.name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(button.name)) {
            throw new TypeError(`buttons[${index}].name tidak valid`);
        }
        const paramsJson = button.paramsJson ?? button.buttonParamsJson;
        if (paramsJson !== undefined && typeof paramsJson !== 'string') {
            throw new TypeError(`buttons[${index}].paramsJson harus berupa string JSON`);
        }
        if (typeof paramsJson === 'string') {
            try { JSON.parse(paramsJson); } catch {
                throw new TypeError(`buttons[${index}].paramsJson harus berupa JSON yang valid`);
            }
        }
        return { name: button.name, ...(paramsJson !== undefined ? { buttonParamsJson: paramsJson } : {}) };
    }
    const text = assertText(button.text ?? button.buttonText, `buttons[${index}].text`);
    const icon = button.icon !== undefined && button.icon !== null
        ? { icon: assertText(String(button.icon), `buttons[${index}].icon`) }
        : {};
    switch (kind) {
        case 'id':
            return { id: assertText(String(button.id), `buttons[${index}].id`), text, ...icon };
        case 'url':
            return { url: validateRichUrl(button.url, `buttons[${index}].url`), text, ...icon };
        case 'copy':
            return { copy: assertText(String(button.copy), `buttons[${index}].copy`), text, ...icon };
        case 'call':
            return { call: assertText(String(button.call), `buttons[${index}].call`), text, ...icon };
        case 'sections':
            if (!Array.isArray(button.sections) || !button.sections.length) {
                throw new TypeError(`buttons[${index}].sections harus berupa array non-kosong`);
            }
            return { sections: button.sections, text, ...icon };
        default:
            throw new TypeError(`buttons[${index}] tidak dikenal`);
    }
}

function normalizeCard(card, index = 0) {
    if (!isPlainObject(card)) throw new TypeError(`cards[${index}] harus berupa object`);
    if (!card.image && !card.video && !card.product) {
        throw new TypeError(`cards[${index}] memerlukan header image, video, atau product`);
    }
    const buttons = card.nativeFlow ?? card.buttons ?? [];
    if (!Array.isArray(buttons) || buttons.length > MAX_BUTTONS) {
        throw new TypeError(`cards[${index}] buttons harus berupa array (maks ${MAX_BUTTONS})`);
    }
    const out = { ...card };
    delete out.buttons;
    out.nativeFlow = buttons.map((button, i) => normalizeButton(button, i));
    if (out.text !== undefined && out.text !== null) assertText(out.text, `cards[${index}].text`, { allowEmpty: true });
    if (out.caption !== undefined && out.caption !== null) assertText(out.caption, `cards[${index}].caption`, { allowEmpty: true });
    if (out.footer !== undefined && out.footer !== null) assertText(out.footer, `cards[${index}].footer`, { allowEmpty: true });
    return out;
}

export class InteractiveBuilder {
    constructor() {
        this._body = undefined;
        this._footer = undefined;
        this._buttons = [];
        this._cards = [];
        this._bloksWidget = undefined;
        this._aiRich = undefined;
        this._mentions = undefined;
    }

    body(text) { this._body = assertText(text, 'body', { allowEmpty: true }); return this; }
    text(text) { return this.body(text); }
    footer(text) { this._footer = assertText(text, 'footer', { allowEmpty: true }); return this; }

    button(button) {
        if (this._buttons.length >= MAX_BUTTONS) throw new RangeError(`buttons melebihi batas ${MAX_BUTTONS}`);
        this._buttons.push(normalizeButton(button, this._buttons.length));
        return this;
    }
    buttons(buttons) {
        if (!Array.isArray(buttons)) throw new TypeError('buttons harus berupa array');
        for (const button of buttons) this.button(button);
        return this;
    }
    quickReply(id, text) { return this.button({ id, text }); }
    urlButton(text, url) { return this.button({ url, text }); }
    copyButton(text, copy) { return this.button({ copy, text }); }
    callButton(text, call) { return this.button({ call, text }); }

    card(card) {
        if (this._cards.length >= MAX_CARDS) throw new RangeError(`cards melebihi batas ${MAX_CARDS}`);
        this._cards.push(normalizeCard(card, this._cards.length));
        return this;
    }
    carousel(cards) {
        if (!Array.isArray(cards) || !cards.length) throw new TypeError('carousel memerlukan array cards non-kosong');
        for (const card of cards) this.card(card);
        return this;
    }

    /** Attach a BloksWidget (input for buildBloksWidget, or an A2UI builder). */
    bloks(input, options) { this._bloksWidget = buildBloksWidget(input, options); return this; }
    widget(input, options) { return this.bloks(input, options); }

    /**
     * AI-rich content keys (richResponse, code, table, links, items,
     * headerText/contentText, latex, ...). Exclusive with buttons/cards/bloks.
     */
    aiRich(content) {
        if (!isPlainObject(content) || !Object.keys(content).length) {
            throw new TypeError('aiRich memerlukan object konten rich non-kosong');
        }
        // Eager validation through the existing primitive; result discarded,
        // build() returns the content keys for the normal send path.
        prepareRichResponseMessage(content);
        this._aiRich = { ...content };
        return this;
    }
    rich(content) { return this.aiRich(content); }

    mentions(jids) {
        if (!Array.isArray(jids) || jids.some((jid) => typeof jid !== 'string' || !JID_PATTERN.test(jid))) {
            throw new TypeError('mentions harus berupa array JID pengguna');
        }
        this._mentions = [...new Set(jids)];
        return this;
    }

    build() {
        const mentions = this._mentions?.length ? { mentions: this._mentions } : {};
        if (this._aiRich) {
            if (this._buttons.length || this._cards.length || this._bloksWidget) {
                throw new TypeError('aiRich tidak dapat digabung dengan buttons/cards/bloksWidget');
            }
            return { ...this._aiRich, ...mentions };
        }
        if (this._buttons.length && this._cards.length) {
            throw new TypeError('buttons dan cards (carousel) tidak dapat digabung; taruh buttons di tiap card');
        }
        if (!this._buttons.length && !this._cards.length && !this._bloksWidget) {
            throw new TypeError('InteractiveBuilder memerlukan buttons, cards, bloksWidget, atau aiRich sebelum build()');
        }
        return {
            ...(this._body !== undefined ? { text: this._body } : {}),
            ...(this._footer !== undefined ? { footer: this._footer } : {}),
            ...(this._buttons.length ? { nativeFlow: [...this._buttons] } : {}),
            ...(this._cards.length ? { cards: [...this._cards] } : {}),
            ...(this._bloksWidget ? { bloksWidget: this._bloksWidget } : {}),
            ...mentions
        };
    }
    toContent() { return this.build(); }

    static buttons(body, buttons, footer) {
        const builder = new InteractiveBuilder().buttons(buttons);
        if (body !== undefined) builder.body(body);
        if (footer !== undefined) builder.footer(footer);
        return builder;
    }
    static carousel(cards, body, footer) {
        const builder = new InteractiveBuilder().carousel(cards);
        if (body !== undefined) builder.body(body);
        if (footer !== undefined) builder.footer(footer);
        return builder;
    }
    static aiRich(content) { return new InteractiveBuilder().aiRich(content); }
}

export default InteractiveBuilder;
