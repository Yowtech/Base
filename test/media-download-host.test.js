import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { downloadContentFromMessage } from '../lib/Utils/messages-media.js'

const directPath = '/v/t62.15575-24/123_456_n.enc?ccb=11-4&oh=abc&oe=def&_nc_sid=5e03e0'

const captureDownloadUrl = async (message, options) => {
    const originalFetch = globalThis.fetch
    let requestedUrl
    globalThis.fetch = async url => {
        requestedUrl = String(url)
        throw new Error('stop after capturing download URL')
    }
    try {
        await assert.rejects(
            downloadContentFromMessage({ mediaKey: randomBytes(32), ...message }, 'sticker', options),
            /stop after capturing download URL/
        )
        return requestedUrl
    }
    finally {
        globalThis.fetch = originalFetch
    }
}

test('uses default media host when url uses the a.whatsapp.net placeholder', async () => {
    const url = await captureDownloadUrl({
        url: `https://a.whatsapp.net${directPath}&mms3=true`,
        directPath
    })

    assert.equal(url, `https://mmg.whatsapp.net${directPath}`)
})

test('preserves a real media host supplied in url', async () => {
    const url = await captureDownloadUrl({
        url: `https://media-cdn-1.cdn.whatsapp.net${directPath}&mms3=true`,
        directPath
    })

    assert.equal(url, `https://media-cdn-1.cdn.whatsapp.net${directPath}`)
})

test('uses default media host when url is absent', async () => {
    const url = await captureDownloadUrl({ directPath })

    assert.equal(url, `https://mmg.whatsapp.net${directPath}`)
})

test('explicit host option takes precedence over the url host', async () => {
    const url = await captureDownloadUrl({
        url: `https://media-cdn-1.cdn.whatsapp.net${directPath}&mms3=true`,
        directPath
    }, { host: 'custom-cdn.whatsapp.net' })

    assert.equal(url, `https://custom-cdn.whatsapp.net${directPath}`)
})
