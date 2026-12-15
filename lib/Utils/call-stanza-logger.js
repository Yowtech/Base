import { createHash } from 'crypto';

/**
 * Yowtech call-stanza logger (opt-in, off by default).
 *
 * Purpose: research tooling for call / group voice-chat signalling. A
 * <call> stanza never travels as a chat message, so replying to a message
 * (e.g. a callLogMessage) can never reveal it. This logger taps the raw
 * binary nodes instead:
 *   - inbound  <call> stanzas (before parsing, before the VoIP handler)
 *   - outbound <call> stanzas sent through sendNode (offer/accept/reject,
 *     link_create, terminate, ...)
 *   - inbound <notification> stanzas whose type/children look call-related
 *
 * Safety defaults:
 *   - disabled unless explicitly enabled (config.callStanzaLogger or
 *     sock.setCallStanzaLogger(...))
 *   - binary payloads (encrypted call keys, enc nodes, ...) are NEVER
 *     logged raw: only byte length + a short sha256 fingerprint, so two
 *     captures can be compared without leaking key material
 *   - attribute values that look like tokens/keys are redacted
 *   - bounded in-memory ring buffer; a throwing sink can never break the
 *     socket (errors are counted, not propagated)
 *   - it is a pure observer: it never acks, never mutates the node, and
 *     does not replace sock.setCallStanzaHandler (the VoIP engine hook)
 */

const SENSITIVE_ATTR = /(token|key|secret|auth|password|credential|enc$|signature|identity)/i;
const CALL_NOTIFICATION_HINT = /(call|voice|voip)/i;
const DEFAULT_MAX_ENTRIES = 200;
const MAX_DEPTH = 12;
const MAX_CHILDREN = 64;
const MAX_ATTR_CHARS = 512;

const fingerprint = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 12);

const redactAttrValue = (key, value, includeSensitive) => {
    if (value === undefined || value === null)
        return value;
    const str = String(value);
    if (!includeSensitive && SENSITIVE_ATTR.test(key) && str.length > 8) {
        return `<redacted ${str.length} chars sha256:${fingerprint(Buffer.from(str))}>`;
    }
    return str.length > MAX_ATTR_CHARS ? `${str.slice(0, MAX_ATTR_CHARS)}…<${str.length} chars>` : str;
};

/**
 * Deep-clone a binary node into a log-safe plain object.
 * Binary content becomes { $binary: '<n> bytes', sha256: '<12 hex>' }
 * unless includeBinary is explicitly true (then hex, capped).
 */
export const redactCallStanza = (node, options = {}, depth = 0) => {
    const { includeBinary = false, includeSensitive = false, maxBinaryHex = 256 } = options;
    if (!node || typeof node !== 'object')
        return node ?? null;
    if (node instanceof Uint8Array) {
        const buf = Buffer.from(node);
        if (includeBinary) {
            const hex = buf.toString('hex');
            return { $binary: `${buf.length} bytes`, hex: hex.length > maxBinaryHex * 2 ? `${hex.slice(0, maxBinaryHex * 2)}…` : hex };
        }
        return { $binary: `${buf.length} bytes`, sha256: fingerprint(buf) };
    }
    if (depth > MAX_DEPTH)
        return { $truncated: 'max depth' };
    const attrs = {};
    for (const [k, v] of Object.entries(node.attrs || {})) {
        if (v !== undefined)
            attrs[k] = redactAttrValue(k, v, includeSensitive);
    }
    const out = { tag: node.tag, attrs };
    if (Array.isArray(node.content)) {
        out.content = node.content.slice(0, MAX_CHILDREN).map(child => redactCallStanza(child, options, depth + 1));
        if (node.content.length > MAX_CHILDREN)
            out.content.push({ $truncated: `${node.content.length - MAX_CHILDREN} more children` });
    }
    else if (node.content !== undefined) {
        out.content = typeof node.content === 'string'
            ? redactAttrValue(node.tag || 'content', node.content, includeSensitive)
            : redactCallStanza(node.content, options, depth + 1);
    }
    return out;
};

const escapeXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&apos;');

/** Render a redacted node as indented XML-ish text, safe to paste/share. */
export const formatCallStanza = (redacted, indent = 0) => {
    const pad = '\t'.repeat(indent);
    if (!redacted || typeof redacted !== 'object')
        return pad + escapeXml(redacted ?? '');
    if (redacted.$binary)
        return `${pad}<binary ${redacted.$binary}${redacted.sha256 ? ` sha256:${redacted.sha256}` : ''}${redacted.hex ? ` hex:${redacted.hex}` : ''}/>`;
    if (redacted.$truncated)
        return `${pad}<!-- truncated: ${escapeXml(redacted.$truncated)} -->`;
    const attrs = Object.entries(redacted.attrs || {})
        .map(([k, v]) => `${k}='${escapeXml(v)}'`)
        .join(' ');
    const open = `${pad}<${redacted.tag}${attrs ? ' ' + attrs : ''}`;
    if (Array.isArray(redacted.content) && redacted.content.length) {
        const children = redacted.content.map(c => formatCallStanza(c, indent + 1)).join('\n');
        return `${open}>\n${children}\n${pad}</${redacted.tag}>`;
    }
    if (typeof redacted.content === 'string' && redacted.content)
        return `${open}>${escapeXml(redacted.content)}</${redacted.tag}>`;
    if (redacted.content && typeof redacted.content === 'object')
        return `${open}>\n${formatCallStanza(redacted.content, indent + 1)}\n${pad}</${redacted.tag}>`;
    return `${open}/>`;
};

const childTags = (node) => Array.isArray(node?.content)
    ? node.content.filter(c => c && typeof c === 'object' && c.tag).map(c => c.tag)
    : [];

/** True when an inbound <notification> looks call/voice-chat related. */
export const isCallRelatedNotification = (node) => {
    if (!node || node.tag !== 'notification')
        return false;
    if (CALL_NOTIFICATION_HINT.test(String(node.attrs?.type || '')))
        return true;
    return childTags(node).some(tag => CALL_NOTIFICATION_HINT.test(tag));
};

/**
 * Create a logger instance.
 * options: true | function(entry) | {
 *   enabled, maxEntries, sink(entry), logger, level,
 *   includeBinary, includeSensitive, directions: ['in','out'],
 *   notifications: boolean (capture call-related notifications, default true)
 * }
 */
export const createCallStanzaLogger = (options) => {
    let opts = {};
    if (typeof options === 'function')
        opts = { enabled: true, sink: options };
    else if (options === true)
        opts = { enabled: true };
    else if (options && typeof options === 'object')
        opts = { ...options };
    const state = {
        enabled: !!opts.enabled,
        maxEntries: Math.max(1, Math.min(5000, opts.maxEntries || DEFAULT_MAX_ENTRIES)),
        sink: typeof opts.sink === 'function' ? opts.sink : undefined,
        logger: opts.logger,
        level: opts.level || 'info',
        includeBinary: !!opts.includeBinary,
        includeSensitive: !!opts.includeSensitive,
        directions: new Set(opts.directions || ['in', 'out']),
        notifications: opts.notifications !== false,
        entries: [],
        seq: 0,
        dropped: 0,
        sinkErrors: 0
    };
    const configure = (next) => {
        if (next === false || next === null || next === undefined) {
            state.enabled = false;
            return api;
        }
        if (next === true) {
            state.enabled = true;
            return api;
        }
        if (typeof next === 'function') {
            state.enabled = true;
            state.sink = next;
            return api;
        }
        if (typeof next === 'object') {
            if (next.enabled !== undefined) state.enabled = !!next.enabled;
            else state.enabled = true;
            if (next.maxEntries) state.maxEntries = Math.max(1, Math.min(5000, next.maxEntries));
            if ('sink' in next) state.sink = typeof next.sink === 'function' ? next.sink : undefined;
            if ('logger' in next) state.logger = next.logger;
            if (next.level) state.level = next.level;
            if (next.includeBinary !== undefined) state.includeBinary = !!next.includeBinary;
            if (next.includeSensitive !== undefined) state.includeSensitive = !!next.includeSensitive;
            if (next.directions) state.directions = new Set(next.directions);
            if (next.notifications !== undefined) state.notifications = !!next.notifications;
        }
        return api;
    };
    const shouldCapture = (direction, node) => {
        if (!state.enabled || !node || typeof node !== 'object')
            return false;
        if (!state.directions.has(direction))
            return false;
        if (node.tag === 'call')
            return true;
        if (direction === 'in' && state.notifications && isCallRelatedNotification(node))
            return true;
        return false;
    };
    const log = (direction, node, meta = {}) => {
        try {
            if (!shouldCapture(direction, node))
                return undefined;
            const redacted = redactCallStanza(node, state);
            const kids = childTags(node);
            const firstChild = Array.isArray(node.content) ? node.content.find(c => c && typeof c === 'object') : undefined;
            const entry = {
                seq: ++state.seq,
                at: new Date().toISOString(),
                direction,
                tag: node.tag,
                childTags: kids,
                status: firstChild?.tag,
                callId: firstChild?.attrs?.['call-id'] || node.attrs?.id,
                from: node.attrs?.from,
                to: node.attrs?.to,
                type: node.attrs?.type || firstChild?.attrs?.type,
                groupJid: firstChild?.attrs?.['group-jid'] || node.attrs?.['group-jid'],
                offline: !!node.attrs?.offline,
                ...meta,
                node: redacted,
                xml: formatCallStanza(redacted)
            };
            state.entries.push(entry);
            while (state.entries.length > state.maxEntries) {
                state.entries.shift();
                state.dropped++;
            }
            if (state.logger && typeof state.logger[state.level] === 'function') {
                state.logger[state.level]({ callStanza: { seq: entry.seq, direction, tag: entry.tag, status: entry.status, callId: entry.callId, from: entry.from, to: entry.to, groupJid: entry.groupJid }, xml: entry.xml }, 'yowtech call stanza');
            }
            if (state.sink) {
                try {
                    const r = state.sink(entry);
                    if (r && typeof r.catch === 'function')
                        r.catch(() => { state.sinkErrors++; });
                }
                catch {
                    state.sinkErrors++;
                }
            }
            return entry;
        }
        catch {
            state.sinkErrors++;
            return undefined;
        }
    };
    const api = {
        configure,
        log,
        shouldCapture,
        entries: () => [...state.entries],
        clear: () => { state.entries.length = 0; },
        stats: () => ({ enabled: state.enabled, captured: state.seq, buffered: state.entries.length, dropped: state.dropped, sinkErrors: state.sinkErrors, maxEntries: state.maxEntries }),
        get enabled() { return state.enabled; }
    };
    return api;
};
