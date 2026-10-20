import {test} from 'node:test';
import assert from 'node:assert/strict';
import {whatsappCommand,freshWhatsappCommand} from '../../src/lib/server/whatsapp-join';

test('only actual Zoom, Meet and Teams destinations become join commands',()=>{
  for(const url of ['https://zoom.us/j/12345678901?pwd=example','https://meet.google.com/abc-defg-hij','https://teams.live.com/meet/1234567890123?p=example']) {
    assert.equal(whatsappCommand(`הצטרף בבקשה ${url}`).kind,'join');
  }
  for(const url of ['https://evil.test/zoom.us/j/12345678901','https://zoom.us.evil.test/j/12345678901','https://127.0.0.1/']) {
    assert.equal(whatsappCommand(url).kind,'help');
  }
});
test('two different rooms require clarification; repeated same room does not dispatch twice',()=>{
  assert.equal(whatsappCommand('https://meet.google.com/abc-defg-hij https://meet.google.com/xyz-abcd-efg').kind,'multiple');
  assert.equal(whatsappCommand('https://meet.google.com/abc-defg-hij https://meet.google.com/abc-defg-hij').kind,'join');
});
test('only a complete one-time linking command is accepted',()=>{
  assert.equal(whatsappCommand(`WISS CONNECT ${'a'.repeat(43)}`).kind,'connect');
  assert.equal(whatsappCommand('WISS CONNECT 1234').kind,'help');
});
test('stale, future and invalid WhatsApp timestamps cannot trigger recording',()=>{
  const now=Date.now();
  assert.equal(freshWhatsappCommand(new Date(now),now),true);
  assert.equal(freshWhatsappCommand(new Date(now-301000),now),false);
  assert.equal(freshWhatsappCommand(new Date(now+61000),now),false);
  assert.equal(freshWhatsappCommand(new Date('invalid'),now),false);
});
