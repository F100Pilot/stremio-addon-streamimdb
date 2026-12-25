'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { web } = require('../net');
const { probeStreams, probeStats, slowSources } = require('../stream_probe');

test('uma fonte cujas medições falham conta como problema, e recupera', async () => {
  let vivo = false;
  web.get = async (u, o) => {
    if (o.responseType === 'stream') { const { Readable } = require('stream'); return { status: 200, headers: {}, data: Readable.from([Buffer.alloc(1000)]) }; }
    if (!vivo) return { status: 502, data: '' };
    return { status: 200, data: '#EXTM3U\n#EXTINF:9,\na.ts\n' };
  };
  const mede = () => probeStreams([{ url: 'https://c/m', source: 'F' }], 'tt1');
  for (let i = 0; i < 4; i++) await mede();
  assert.deepEqual(slowSources(), [], 'poucas medições: não se conclui nada');
  await mede();
  assert.equal(slowSources()[0].source, 'F'); assert.equal(probeStats().sources.F.errors, 5);
  vivo = true; for (let i = 0; i < 12; i++) await mede();
  assert.deepEqual(slowSources(), []); assert.equal(probeStats().sources.F.samples, 12);
  assert.doesNotMatch(JSON.stringify(probeStats()), /tt1/);
});
