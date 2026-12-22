import { Push } from 'roon-library-controls/dist/src/frame.js';
import { field, isRef, type ObjectGraph, type RoonObject } from 'roon-library-controls/dist/src/graph.js';
import { BinaryReader } from 'roon-library-controls/dist/src/wire.js';

/**
 * The pinned adapter reads DataList entries as objects. Roon encodes waveform
 * entries as primitive integers, where 0 and 1 are valid amplitudes.
 * Keep the decoded samples alongside the graph without changing its other lists.
 */
export function readWaveformLists(graph: ObjectGraph) {
  const lists = new Map<bigint, [number, number][]>();
  const ingest = graph.ingest.bind(graph);
  graph.ingest = frame => {
    if (!frame.isResponse && (frame.cmd === Push.PUSHOBJ || frame.cmd === Push.UPDATEOBJ)) {
      try {
        const reader = new BinaryReader(frame.body);
        const id = reader.flexLong();
        const type = graph.types.get(reader.flexInt());
        if (type?.name.endsWith('.DataList<int>')) {
          const count = reader.integer();
          lists.delete(id);
          if (count < 2 || count > 8192 || count % 2 !== 0 || count > reader.remaining) return true;
          const values = Array.from({ length: count }, () => reader.integer());
          if (reader.remaining || !values.every(value => value >= 0 && value <= 255)) return true;
          if (lists.size >= 128) lists.delete(lists.keys().next().value!);
          const pairs = Array.from({ length: count / 2 }, (_, index): [number, number] =>
            [values[2 * index]!, values[2 * index + 1]!]);
          if (values.some(value => value > 0)) lists.set(id, pairs);
          return true;
        }
      } catch {
        // Other object types and malformed frames retain the adapter's handling.
      }
    }
    return ingest(frame);
  };
  return (zone: RoonObject | undefined) => {
    const ref = field(zone, 'WaveformData');
    return isRef(ref) ? lists.get(ref.$ref) : undefined;
  };
}
