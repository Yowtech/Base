import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs'; import { tmpdir } from 'os'; import { join } from 'path';
import { useSqliteAuthState } from '../lib/Utils/use-sqlite-auth-state.js';
import { generateWAMessageContent } from '../lib/Utils/messages.js';
test('node:sqlite auth roundtrip + reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(),'yow-')); const dbPath = join(dir,'auth.db');
  const a = await useSqliteAuthState({ dbPath }); await a.saveCreds();
  await a.state.keys.set({ session: { '1': { x: 1 } } }); await a.close();
  const b = await useSqliteAuthState({ dbPath });
  assert.equal(b.state.creds.registrationId, a.state.creds.registrationId);
  assert.deepEqual((await b.state.keys.get('session',['1']))['1'], { x: 1 });
  await b.clearState(); await b.close();
});
test('replyButtons -> interactive quick_reply', async () => {
  const m = await generateWAMessageContent({ text:'hi', replyButtons:[{id:'a',text:'A'}] }, {});
  const btn = m.interactiveMessage.nativeFlowMessage.buttons[0];
  assert.equal(btn.name,'quick_reply'); assert.deepEqual(JSON.parse(btn.buttonParamsJson),{display_text:'A',id:'a'});
  await assert.rejects(generateWAMessageContent({text:'x',replyButtons:[{text:'A'}]},{}),/id and text/);
});
