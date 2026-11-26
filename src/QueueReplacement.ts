import { setTimeout as delay } from 'node:timers/promises';
import type { RoonLibraryClient } from 'roon-library-controls';
import { field, type ObjectGraph, type RoonObject } from 'roon-library-controls/dist/src/graph.js';
import { Arg, buildArgs } from 'roon-library-controls/dist/src/args.js';
import type { RemotingClient } from 'roon-library-controls/dist/src/remoting.js';
import type { PlaybackResult } from './types.js';

const GET = 'Sooloos.Broker.Api.Queue::GetItems(Base.ResultCallback<System.Collections.Generic.IList<Sooloos.Broker.Api.TransportItem>>)';
const REMOVE = 'Sooloos.Broker.Api.Queue::RemoveItems(System.Collections.Generic.IEnumerable<Sooloos.Broker.Api.TransportItem>)';
type Internal = {graph:ObjectGraph; remoting:RemotingClient; zoneObject(id:string):RoonObject|undefined};

/** Remove only the old future entries, after the first new track has queued successfully. */
export async function replaceUpcoming(client:RoonLibraryClient, zoneId:string, insertNext:()=>Promise<PlaybackResult>) {
  const internal = client as unknown as Internal;
  const zone = internal.zoneObject(zoneId);
  const queue = internal.graph.deref(field(zone, 'Queue'));
  const queueId = () => internal.graph.deref(field(internal.zoneObject(zoneId), 'Queue'))?.oid;
  const current = () => internal.graph.deref(field(internal.zoneObject(zoneId), 'NowPlaying'));
  if (!queue || !current()) throw Error('The current queue is unavailable. Playback was not changed.');
  const read = async () => {
    const result = await internal.remoting.callMethod(queue.oid, GET, Buffer.alloc(0));
    if (!result.success) throw Error('Roon could not read the queue.');
    const items = internal.graph.decodeReturnList(result.payload).map(ref => internal.graph.deref(ref));
    if (items.some(item => !item || item.typeName !== 'Sooloos.Broker.Api.TransportItem')) throw Error('Unsupported queue response.');
    return items as RoonObject[];
  };
  // Browse completion, GetItems and pushed NowPlaying/CurrentItemIndex updates
  // arrive independently. In particular, insertion into a full queue can trim
  // played history and move the current index before its push reaches us.
  // Retry only observations, never insertion or removal.
  const observe = async (accept:(items:RoonObject[], index:number)=>boolean, message:string) => {
    const deadline = Date.now() + 2000;
    do {
      if (queueId() !== queue.oid) throw Error('The active queue changed. Check the queue before retrying.');
      const items = await read();
      const anchor = current();
      const index = items.findIndex(item => item.oid === anchor?.oid);
      if (queueId() === queue.oid && index >= 0 && field(queue, 'CurrentItemIndex') === index && accept(items, index)) {
        return {items, anchor, index};
      }
      if (Date.now() >= deadline) throw Error(message);
      await delay(50);
    } while (true);
  };
  const {items, anchor, index} = await observe(() => true, 'The current queue changed. Try the station again.');
  const old = items.slice(index + 1);
  // No await between the final current-item check and starting the insertion.
  if (current()?.oid !== anchor?.oid) throw Error('The current song changed. Try the station again.');
  const result = await insertNext();
  if (!result.ok || !result.queued) throw Error('The new opening track could not be queued. The old queue was kept.');
  // A natural track boundary may have occurred during Browse navigation. Never
  // remove the song that is now playing, even if it belonged to the old mix.
  const originalIds = new Set(items.map(item => item.oid));
  const {items:latest, index:currentIndex} = await observe(
    entries => entries.some(item => !originalIds.has(item.oid)),
    'Roon has not confirmed the new queue state during station handover. Check the queue before retrying.');
  const future = new Set(latest.slice(currentIndex + 1).map(item => item.oid));
  const removed = old.filter(item => future.has(item.oid));
  if (removed.length) {
    internal.remoting.callMethodNoReply(queue.oid, REMOVE,
      buildArgs([Arg.collection(removed.map(item => buildArgs([Arg.ref(item.oid)])))]));
    // This mutation has no callback. Confirm with read-back; never retry it.
    const ids = new Set(removed.map(item => item.oid));
    await observe(entries => !entries.some(item => ids.has(item.oid)),
      'Roon did not confirm removal of the old upcoming mix. Check the queue before retrying.');
  }
  return {...result, removed:removed.length, message:'New mix queued after the current song; old upcoming mix removed.'};
}
