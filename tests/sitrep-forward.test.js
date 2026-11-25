import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { toSitrepEvent, fingerprint, createSitrepForwarder } from '../src/lib/sitrep-forward.js';
import { createSensorStore } from '../src/lib/sensor-events.js';
import { jsonFile } from '../src/lib/store.js';
import { scratch, quiet } from './helpers.js';

const ev = (extra = {}) => ({ site: 'brain', lure: 'llms', kind: 'instruction', ts: '2026-11-25T12:00:00.000Z', ip: '203.0.113.9', ua: 'agent/1', method: 'GET', path: '/llms.txt', ...extra });

test('a lure hit becomes a sitrep event anchored on the agent fingerprint, without the IP', () => {
  const s = toSitrepEvent(ev());
  const fp = fingerprint(ev());
  assert.match(fp, /^[0-9a-f]{12}$/);
  assert.deepEqual(s, {
    source: 'lure-brain', key: `llms|${fp}|2026-11-25`, category: 'agent-activity',
    title: 'AI agent followed an instruction in llms.txt on brain',
    summary: 'GET /llms.txt · UA agent/1', severity: 1, started: '2026-11-25T12:00:00.000Z',
    attrs: { actors: [`agent-${fp}`], assets: ['brain'] },
  });
  assert.ok(!JSON.stringify(s).includes('203.0.113.9'), 'the raw IP stays in the hub');
  assert.equal(toSitrepEvent(ev({ lure: 'bait-key', kind: 'bait' })).severity, 2);
  assert.equal(toSitrepEvent(ev({ lure: 'robots', kind: 'crawl' })), null, 'crawl hits do not go');
  assert.equal(fingerprint(ev({ site: 'portfolio' })), fp, 'same agent on another site → same fingerprint');
  assert.notEqual(fingerprint(ev({ ua: 'agent/2' })), fp);
});

test('forwarder: off without SITREP_URL/KEY; posts to /events with the key; a failure never throws', async () => {
  assert.equal(createSitrepForwarder({ env: {} }).enabled, false);
  const calls = [];
  const f = createSitrepForwarder({ env: { SITREP_URL: 'https://sitrep.test/', SITREP_KEY: 'k'.repeat(20) }, log: quiet,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return new Response('{}', { status: 202 }); } });
  assert.deepEqual(await f.forward([ev(), ev({ lure: 'robots', kind: 'crawl' })]), { sent: 1 });
  assert.equal(calls[0].url, 'https://sitrep.test/events');
  assert.equal(calls[0].init.headers['x-api-key'], 'k'.repeat(20));
  assert.equal(JSON.parse(calls[0].init.body).events.length, 1);
  assert.deepEqual(await f.forward([ev({ lure: 'robots', kind: 'crawl' })]), { sent: 0 });
  assert.equal(calls.length, 1, 'nothing to send → no request');
  const down = createSitrepForwarder({ env: { SITREP_URL: 'https://sitrep.test', SITREP_KEY: 'k' }, log: quiet, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(await down.forward([ev()]), { sent: 0, error: 'ECONNREFUSED' });
});

test('the sensor store forwards accepted hits in the background', async (t) => {
  const dir = scratch(t);
  const sent = [];
  const fetchImpl = async (url, init) => {
    if (String(url).includes('sitrep')) sent.push(...JSON.parse(init.body).events);
    return Response.json({ ok: true });
  };
  const env = { DATA_DIR: dir, SITREP_URL: 'https://sitrep.test', SITREP_KEY: 'k'.repeat(20), BRAIN_API_URL: 'https://brain.test', BRAIN_API_KEY: 'bk' };
  const sensors = createSensorStore({ env, fetchImpl, now: () => Date.parse('2026-11-25T12:00:01Z'), log: quiet, file: jsonFile(path.join(dir, 's.json'), quiet) });
  const out = await sensors.ingest('portfolio', [{ lure: 'comment', ts: '2026-11-25T12:00:00Z', ip: '1.2.3.4', ua: 'x' }, { lure: 'robots', ts: '2026-11-25T12:00:00Z', ip: '1.2.3.4', ua: 'x' }]);
  assert.equal(out.accepted, 2);
  await sensors.flush();
  assert.deepEqual(sent.map((e) => e.source), ['lure-portfolio']);
});

test('a key read on one site and used on another links two different agents', () => {
  const read = toSitrepEvent(ev({ site: 'brain', lure: 'llms', keyId: 'abcdef012345' }));
  const used = toSitrepEvent(ev({ site: 'portfolio', lure: 'foreign-key', kind: 'bait', ip: '198.51.100.20', ua: 'other', keyId: 'abcdef012345' }));
  assert.ok(read.attrs.assets.includes('key-abcdef012345'));
  assert.ok(used.attrs.assets.includes('key-abcdef012345'));
  assert.notDeepEqual(read.attrs.actors, used.attrs.actors, 'different agents');
  assert.equal(used.title, "AI agent used another site's fake API key on portfolio");
});
