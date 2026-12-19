/**
 * BloksWidget ergonomics: normalize caller input into the proto shape
 * Message.InteractiveMessage.BloksWidget { uuid, data, type, fallback }
 * (InteractiveMessage field 8). Rendering depends on WhatsApp client
 * support; this only validates and shapes the payload.
 */
import { randomUUID } from 'crypto';

export const BLOKS_WIDGET_MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_FALLBACK_LENGTH = 1000;

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Build a BloksWidget proto object from any of:
 * - a data string: buildBloksWidget('{"type":"list_card",...}')
 * - a data object: buildBloksWidget({ type: 'list_card', items: [...] })
 *   (serialized to JSON as `data`; widget type defaults to 'im_a2ui')
 * - an explicit widget: buildBloksWidget({ uuid?, data, type?, fallback? })
 * - a builder with .build() returning one of the above (e.g. A2UI)
 * Options { uuid, type, fallback } override/complete the input.
 */
export function buildBloksWidget(input, options = {}) {
    if (!isPlainObject(options)) throw new TypeError('options buildBloksWidget harus berupa object');
    let widget = input;
    if (widget && typeof widget === 'object' && typeof widget.build === 'function') {
        widget = widget.build();
    }
    if (typeof widget === 'string') {
        widget = { data: widget };
    }
    if (!isPlainObject(widget)) {
        throw new TypeError('bloksWidget harus berupa string data, object data/widget, atau builder dengan build()');
    }
    // A plain data object (no data key) is serialized as the payload.
    const hasDataKey = 'data' in widget;
    const rawData = hasDataKey ? widget.data : widget;
    let data;
    if (typeof rawData === 'string') {
        data = rawData;
    } else if (isPlainObject(rawData) || Array.isArray(rawData)) {
        try {
            data = JSON.stringify(rawData);
        } catch {
            throw new TypeError('bloksWidget data harus dapat diserialisasi ke JSON');
        }
    }
    if (typeof data !== 'string' || !data) {
        throw new TypeError('bloksWidget memerlukan data string/object non-kosong');
    }
    if (Buffer.byteLength(data, 'utf8') > BLOKS_WIDGET_MAX_PAYLOAD_BYTES) {
        throw new RangeError(`bloksWidget data melebihi batas ${BLOKS_WIDGET_MAX_PAYLOAD_BYTES} byte`);
    }
    const uuid = options.uuid ?? (hasDataKey ? widget.uuid : undefined) ?? randomUUID();
    if (typeof uuid !== 'string' || !uuid || uuid.length > 128 || /\s/.test(uuid)) {
        throw new TypeError('bloksWidget uuid harus berupa string non-kosong tanpa spasi (maks 128 karakter)');
    }
    const type = options.type ?? (hasDataKey ? widget.type : undefined) ?? 'im_a2ui';
    if (typeof type !== 'string' || !/^[a-z0-9_]{1,64}$/.test(type)) {
        throw new TypeError('bloksWidget type tidak valid');
    }
    const fallback = options.fallback ?? (hasDataKey ? widget.fallback : undefined);
    if (fallback !== undefined && fallback !== null &&
        (typeof fallback !== 'string' || fallback.length > MAX_FALLBACK_LENGTH)) {
        throw new TypeError(`bloksWidget fallback harus berupa string (maks ${MAX_FALLBACK_LENGTH} karakter)`);
    }
    return {
        uuid,
        data,
        type,
        ...(fallback ? { fallback } : {})
    };
}

export default { buildBloksWidget, BLOKS_WIDGET_MAX_PAYLOAD_BYTES };
