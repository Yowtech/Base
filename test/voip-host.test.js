import test from 'node:test'
import assert from 'node:assert/strict'
import { readTcToken, issueTcTokenIfNeeded } from '../lib/Utils/tc-token-utils.js'
import * as entry from '../lib/index.js'

function fakeSock(entry) {
    const store = new Map(entry ? [['123@lid', entry]] : [])
    const issued = []
    const sock = {
        authState: {
            keys: {
                get: async (_type, ids) => Object.fromEntries(ids.map(id => [id, store.get(id)])),
                set: async (data) => {
                    for (const [id, value] of Object.entries(data.tctoken || {})) {
                        if (value === null) store.delete(id)
                        else store.set(id, value)
                    }
                }
            }
        },
        signalRepository: {
            lidMapping: {
                getLIDForPN: async () => '123@lid',
                getPNForLID: async () => '123@s.whatsapp.net'
            }
        },
        serverProps: { lidTrustedTokenIssueToLid: false },
        issuePrivacyTokens: async (jids, ts) => { issued.push([jids, ts]); return { tag: 'iq', attrs: {}, content: [] } }
    }
    return { sock, store, issued }
}

test('voip host exports are public', () => {
    assert.equal(typeof entry.readTcToken, 'function')
    assert.equal(typeof entry.issueTcTokenIfNeeded, 'function')
})

test('readTcToken returns unexpired token from LID storage, undefined when expired', async () => {
    const now = Math.floor(Date.now() / 1000)
    const fresh = fakeSock({ token: Buffer.from('tok'), timestamp: String(now) })
    assert.equal(Buffer.from(await readTcToken(fresh.sock, '123@s.whatsapp.net')).toString(), 'tok')
    const stale = fakeSock({ token: Buffer.from('tok'), timestamp: String(now - 40 * 86400) })
    assert.equal(await readTcToken(stale.sock, '123@s.whatsapp.net'), undefined)
})

test('issueTcTokenIfNeeded issues once when due and skips when fresh or ineligible', async () => {
    const due = fakeSock(undefined)
    await issueTcTokenIfNeeded(due.sock, '123@s.whatsapp.net')
    assert.equal(due.issued.length, 1)
    assert.ok(due.store.get('123@lid')?.senderTimestamp)
    await issueTcTokenIfNeeded(due.sock, '123@s.whatsapp.net')
    assert.equal(due.issued.length, 1, 'fresh senderTimestamp must skip re-issue')
    await issueTcTokenIfNeeded(due.sock, '120363@g.us')
    assert.equal(due.issued.length, 1, 'group jid is not a regular user')
})
