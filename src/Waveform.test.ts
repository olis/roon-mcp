import test from 'node:test';
import assert from 'node:assert/strict';
import { Push } from 'roon-library-controls/dist/src/frame.js';
import { ObjectGraph, type RoonObject } from 'roon-library-controls/dist/src/graph.js';
import { BinaryWriter } from 'roon-library-controls/dist/src/wire.js';
import { readWaveformLists } from './Waveform.js';

test('waveform lists preserve both amplitudes in order, including 0 and 1', () => {
  const graph = new ObjectGraph();
  graph.types.set(1, { id: 1, name: 'Sooloos.Broker.Api.DataList<int>', members: [] });
  const forZone = readWaveformLists(graph);
  const zone: RoonObject = { oid: 2n, typeId: 2, typeName: 'Zone', fields: { 'Zone::WaveformData': { $ref: 1n } } };
  function push(cmd: number, values: number[]) {
    const writer = new BinaryWriter().long(1n).flexInt(1).integer(values.length);
    for (const value of values) writer.integer(value);
    return graph.ingest({ isResponse: false, cmd, rid: null, isFinal: true, body: writer.toBuffer() });
  }
  assert.equal(push(Push.PUSHOBJ, [0, 0, 0, 1, 200, 125]), true);
  assert.deepEqual(forZone(zone), [[0, 0], [0, 1], [200, 125]]);
  assert.equal(push(Push.UPDATEOBJ, [0, 0]), true);
  assert.equal(forZone(zone), undefined);
  assert.equal(push(Push.UPDATEOBJ, [2, 256]), true);
  assert.equal(forZone(zone), undefined);
});
