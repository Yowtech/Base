import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareRichResponseMessage } from '../lib/Utils/rich-message-utils.js'

test('rich response code blocks default to JavaScript without mutating a const binding', () => {
    const message = prepareRichResponseMessage({ code: 'const value = 1' })
    const code = message.botForwardedMessage.message.richResponseMessage.submessages[0].codeMetadata

    assert.equal(code.codeLanguage, 'javascript')
    assert.equal(code.codeBlocks.map(block => block.codeContent).join(''), 'const value = 1')
})
