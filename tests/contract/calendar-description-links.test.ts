import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseGoogleEvent, normaliseMicrosoftEvent, MICROSOFT_EVENT_FIELDS } from '../../src/lib/server/workers/calendar';

const links = [
  ['meet', 'https://meet.google.com/abc-defg-hij'],
  ['zoom', 'https://zoom.us/j/81234567890?pwd=AbCdEf12'],
  ['teams', 'https://teams.microsoft.com/meet/2471234567890?p=AbCdEf'],
] as const;
for (const [platform, url] of links) {
  test(`Google recognises ${platform} from description only, plain or HTML`, () => {
    for (const description of [`Join here: ${url}`, `<p>Agenda</p><a href="${url}">Join meeting</a>`]) {
      const event = normaliseGoogleEvent({id:'test',start:{dateTime:'2026-10-05T20:00:00Z'},description});
      assert.equal(event?.target?.platform, platform);
      assert.equal(event?.conferenceUrl, url);
    }
  });
  test(`Outlook recognises ${platform} beyond its truncated body preview`, () => {
    const event = normaliseMicrosoftEvent({id:'test',start:{dateTime:'2026-10-05T20:00:00',timeZone:'UTC'},
      bodyPreview:'Agenda '.repeat(40),body:{contentType:'html',content:`<p>${'Agenda '.repeat(100)}</p><a href="${url}">Join meeting</a>`}});
    assert.equal(event?.target?.platform, platform);
    assert.equal(event?.conferenceUrl, url);
  });
}
test('Microsoft fetch explicitly requests the complete event body',()=>{
  assert.ok(MICROSOFT_EVENT_FIELDS.split(',').includes('body'));
});
test('an official meeting URL takes priority over unrelated description links',()=>{
  const event=normaliseGoogleEvent({id:'test',start:{dateTime:'2026-10-05T20:00:00Z'},
    hangoutLink:links[0][1],description:links[1][1]});
  assert.equal(event?.target?.platform,'meet');
});
