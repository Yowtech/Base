import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { downloadContentFromMessage, getStream } from '../lib/Utils/messages-media.js'
import { prepareRichResponseMessage } from '../lib/Utils/rich-message-utils.js'
import { MessageQueue } from '../lib/Utils/message-queue.js'
import { MemoryCacheAdapter, NamespacedCache } from '../lib/Utils/message-cache.js'
import { redactForLog } from '../lib/Utils/message-logger.js'
import { AdaptiveRetryManager, DEFAULT_SEND_POLICY } from '../lib/Utils/message-retry-adaptive.js'

test('media input rejects local files and insecure/private URLs by default', async () => {
    await assert.rejects(getStream({ url: '/etc/passwd' }), /allowLocalFile|local/i)
    await assert.rejects(getStream({ url: 'http://example.com/a.jpg' }), /https|insecure/i)
    await assert.rejects(getStream({ url: 'https://127.0.0.1/a.jpg' }), /private|reserved|loopback/i)
    await assert.rejects(getStream({ url: 'https://user:pass@example.com/a.jpg' }), /credential/i)
})

test('media download rejects non-WhatsApp hosts and unsafe direct paths', async () => {
    const mediaKey = randomBytes(32)
    await assert.rejects(
        downloadContentFromMessage({ mediaKey, url: 'https://evil.example/v/file.enc', directPath: '/v/file.enc' }, 'image'),
        /host|whatsapp/i
    )
    await assert.rejects(
        downloadContentFromMessage({ mediaKey, directPath: '//evil.example/file.enc' }, 'image'),
        /directPath|path/i
    )
})

test('rich response has no fabricated provenance and requires explicit citation URLs', () => {
    const message = prepareRichResponseMessage({ latex: 'x^2', text: 'formula' })
    const serialized = JSON.stringify(message)
    assert.doesNotMatch(serialized, /867051314767696|verificationMetadata|certificateChain|forwardedAiBotMessageInfo/)
    assert.throws(
        () => prepareRichResponseMessage({ links: [{ text: 'source' }] }),
        /url/i
    )
})

test('queue validates options and deduplicates running work', async () => {
    assert.throws(() => new MessageQueue({ concurrency: 0 }), /concurrency/)
    const queue = new MessageQueue({ concurrency: 1, rateLimitPerSec: 1000, rateLimitBurst: 1000 })
    let release
    const gate = new Promise(resolve => { release = resolve })
    const first = queue.enqueue(async () => { await gate; return 42 }, { dedupKey: 'same' })
    const second = queue.enqueue(async () => 7, { dedupKey: 'same' })
    assert.equal(first, second)
    release()
    assert.equal(await first, 42)
})

test('namespaced cache clear only clears its namespace and enforces byte cap', async () => {
    const adapter = new MemoryCacheAdapter({ maxBytes: 4096 })
    const a = new NamespacedCache('a', adapter)
    const b = new NamespacedCache('b', adapter)
    await a.set('key', 'a')
    await b.set('key', 'b')
    await a.clear()
    assert.equal(await a.get('key'), undefined)
    assert.equal(await b.get('key'), 'b')
    assert.equal(await adapter.set('huge', Buffer.alloc(8192)), false)
})

test('logger redacts secrets and message content', () => {
    const redacted = redactForLog({ token: 'abc', text: 'hello', nested: { mediaKey: Buffer.alloc(32) } })
    assert.equal(redacted.token, '[REDACTED]')
    assert.match(redacted.text, /REDACTED/)
    assert.equal(redacted.nested.mediaKey, '[REDACTED]')
})

test('retry does not repeat non-idempotent sends without a stable message id', async () => {
    const retry = new AdaptiveRetryManager()
    let attempts = 0
    await assert.rejects(retry.run(async () => {
        attempts++
        throw Object.assign(new Error('ambiguous failure'), { statusCode: 500 })
    }, { ...DEFAULT_SEND_POLICY, baseMs: 1, maxMs: 1, jitterMs: 0 }, 'security-test-op'))
    assert.equal(attempts, 1)
})
