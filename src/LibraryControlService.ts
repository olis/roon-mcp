import {replaceUpcoming} from './QueueReplacement.js';
import {RoonMcpError,type PlaybackResult} from './types.js';
import {releaseMetadata} from './ReleaseDate.js';
import {readWaveformLists} from './Waveform.js';
import type {ObjectGraph,RoonObject} from 'roon-library-controls/dist/src/graph.js';
import { RoonLibraryClient, type TrackInfo } from "roon-library-controls";
import { changeFavorite, resolvedFavorite } from "./FavoriteControl.js";
import { prepareRemoval } from "./LibraryRemoval.js";
import { RoonClient } from "./RoonClient.js";
import { TransportService } from "./TransportService.js";

import {readListenLater,changeListenLater,readListenLaterTarget,changeAlbumListenLater} from './ListenLaterControl.js';
import {currentAlbum,albumMetadata,albumLibraryStatus,ensureAlbum,resolveAlbum,playAlbum} from './AlbumDiscovery.js';

class CurrentTrackMismatchError extends Error {}

/** Optional internal-protocol adapter, confined to the already paired Core. */
export class LibraryControlService {
  private client?: RoonLibraryClient;
  private waveformForZone?: ReturnType<typeof readWaveformLists>;
  private readonly lastWaveforms = new Map<string, { trackId: string; signature: string }>();
  private identity = "";
  private connectedAt = 0;
  private lastResync = 0;
  private removability = new Map<string,{at:number;canRemove:boolean;removeReason?:string}>();
  private retryAfter = 0;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly roon: RoonClient, private readonly transport: TransportService) {}
  close() { const client = this.client; this.client = undefined; this.waveformForZone = undefined; client?.close(); this.removability.clear(); }
  albumStatus(zoneId:string) {
    return this.exclusive(async()=>{
      const client=await this.connection(),track=await this.current(client,zoneId);
      const album=currentAlbum(client,zoneId);
      return {zoneId,trackId:track.trackId,title:track.title,coreId:this.identity.split(':')[0],...albumMetadata(album),...readListenLaterTarget(client,album),...await albumLibraryStatus(client,album)};
    });
  }
  addAlbum(zoneId:string,expected:{trackId:string;title:string;album:string;albumId:string}) {
    return this.exclusive(async()=>{
      const client=await this.connection();
      validateExpected(await this.current(client,zoneId),expected);
      const check=()=>{
        this.checkProfile(client);
        const track=client.trackForZone(zoneId);if(!track)throw Error('Nothing playing.');validateExpected(track,expected);
        if(albumMetadata(currentAlbum(client,zoneId)).albumId!==expected.albumId)throw Error('The album edition changed. Try again.');
      };
      check();
      const album=await ensureAlbum(client,zoneId,check);
      return {zoneId,coreId:this.identity.split(':')[0],...album,albumInLibrary:true};
    });
  }
  albumListenLater(zoneId: string, expected: {trackId: string; title: string; album: string; albumId: string}, saved: boolean) {
    return this.exclusive(async () => {
      const current = async (client: RoonLibraryClient) => {
        validateExpected(await this.current(client, zoneId), expected);
        const album = currentAlbum(client, zoneId);
        if (albumMetadata(album).albumId !== expected.albumId) throw Error('The album edition changed. Try again.');
        return album;
      };
      const client = await this.connection();
      const album = await current(client);
      if (readListenLaterTarget(client, album).listenLater !== saved) {
        await changeAlbumListenLater(client, album, saved, () => current(client));
        this.close();
        const fresh = await this.connection();
        if (readListenLaterTarget(fresh, await current(fresh)).listenLater !== saved) {
          throw Error('Roon did not confirm the album Listen Later change.');
        }
      }
      return {zoneId, albumId: expected.albumId, listenLater: saved};
    });
  }
  playDiscoveredAlbum(zoneId:string,expected:{coreId:string;libraryAlbumId:string;album:string;roonAlbumId:string;roonReleaseId:string}) {
    return this.exclusive(async()=>{
      // Room transfers and regrouping can leave a long-lived remoting graph stale.
      this.close();
      const client=await this.connection();this.checkProfile(client);
      if(expected.coreId!==this.identity.split(':')[0])throw new RoonMcpError('ALBUM_EDITION_UNAVAILABLE','This album belongs to a different Roon Core.');
      const album=await resolveAlbum(client,expected);this.checkProfile(client);
      const identity = {...expected,roonReleaseId:expected.roonReleaseId || albumMetadata(album).roonReleaseId};
      return playAlbum(client,zoneId,album,()=>this.transport.getNowPlaying(zoneId),identity);
    });
  }
  discoveredAlbum(expected:{coreId:string;libraryAlbumId:string;album:string;roonAlbumId:string;roonReleaseId:string}) {
    return this.exclusive(async()=>{
      const client=await this.connection();this.checkProfile(client);
      if(expected.coreId!==this.identity.split(':')[0])throw new RoonMcpError('ALBUM_EDITION_UNAVAILABLE','This album belongs to a different Roon Core.');
      return {coreId:expected.coreId,...albumMetadata(await resolveAlbum(client,expected))};
    });
  }
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run, run); this.tail = result.catch(() => {}); return result;
  }
  private async connection() {
    if (process.env.ROON_LIBRARY_CONTROLS === "0") throw new Error("Library controls are disabled.");
    const core = await this.roon.waitForCore();
    const host = (core as unknown as { moo?: { transport?: { host?: string } } }).moo?.transport?.host;
    if (!host) throw new Error("Paired Core address unavailable.");
    const identity = core.core_id + ":" + host;
    if (identity !== this.identity) { this.close(); this.lastWaveforms.clear(); this.retryAfter = 0; this.identity = identity; }
    if (Date.now() < this.retryAfter) throw new Error("Library connection unavailable. Retrying later.");
    if (this.client?.connected && (this.client.objectCount > 20000 || Date.now() - this.connectedAt > 86400000)) this.close();
    if (!this.client?.connected) {
      this.close();
      const client = new RoonLibraryClient({ host, coreId: core.core_id, requestTimeoutMs:8000, confirmTimeoutMs:8000 });
      this.client = client;
      client.on("disconnected", () => { if (this.client === client) this.retryAfter = Date.now() + 300000; });
      try {
        // connect() constructs the graph synchronously before opening the socket.
        const connecting = client.connect();
        this.waveformForZone = readWaveformLists((client as unknown as {graph:ObjectGraph}).graph);
        await connecting;
        this.connectedAt = Date.now();
      }
      catch (error) { this.close(); this.retryAfter = Date.now() + 300000; throw error; }
    }
    return this.client!;
  }
  private checkProfile(client: RoonLibraryClient) {
    // The pinned adapter uses the first Profile object. Fail closed unless it is Oliver.
    const profile = (client as unknown as { profileObject(): { fields: Record<string, unknown> } | undefined }).profileObject();
    const name = Object.entries(profile?.fields ?? {}).find(([key]) => key.endsWith("::Name"))?.[1];
    if (name !== "Oliver") throw new Error('Library controls require Roon profile "Oliver".');
  }
  private async current(client: RoonLibraryClient, zoneId: string) {
    this.checkProfile(client);
    const official = await this.transport.getNowPlaying(zoneId);
    const track = client.trackForZone(zoneId);
    if (!track?.trackId || !same(track.title, official.title) || !same(track.album?.title, official.album)) throw new CurrentTrackMismatchError("Track changed or library status is unavailable. Refresh and try again.");
    return track;
  }
  private async readStatus(client:RoonLibraryClient,track:TrackInfo){
    const favorite=await resolvedFavorite(client,track);
    const result={...status(track),...readListenLater(client,track),favorite,canFavorite:favorite!==null&&(track.inLibrary||track.source==="streaming")};if(!track.inLibrary)return result;
    const key=track.libraryTrackId??track.trackId??'';let capability=this.removability.get(key);
    if(!capability||Date.now()-capability.at>90000){
      try{await prepareRemoval(client,track);capability={at:Date.now(),canRemove:true};}
      catch(error){capability={at:Date.now(),canRemove:false,removeReason:error instanceof Error?error.message:'Removal preview unavailable.'};}
      if(this.removability.size>=32)this.removability.delete(this.removability.keys().next().value!);
      this.removability.set(key,capability);
    }
    return {...result,canRemove:capability.canRemove,...(capability.removeReason?{removeReason:capability.removeReason}:{})};
  }
  waveform(zoneId: string) {
    return this.exclusive(async () => {
      const now = await this.transport.getNowPlaying(zoneId);
      const playback = {
        zoneId: now.zoneId, room: now.displayName, state: now.state,
        title: now.title, artist: now.artist, album: now.album,
        imageKey: now.imageKey, isLiveStream: now.isLiveStream,
        lengthSec: now.lengthSec, seekPositionSec: now.seekPositionSec,
      };
      if (!now.title || now.state === 'stopped') return { ...playback, status: 'empty' };
      if (now.isLiveStream) return { ...playback, status: 'live' };
      if (!now.lengthSec || now.state === 'loading') return { ...playback, status: 'waiting' };

      const client = await this.connection();
      const internal = client as unknown as { zoneObject(id: string): RoonObject | undefined };
      const track = client.trackForZone(now.zoneId);
      const channelBins = this.waveformForZone?.(internal.zoneObject(now.zoneId));
      if (!track?.trackId || !same(track.title, now.title) || !same(track.album?.title, now.album) || !channelBins) {
        return { ...playback, status: 'waiting' };
      }

      // Roon can temporarily retain the previous track's list after changing tracks.
      const signature = JSON.stringify(channelBins);
      const previous = this.lastWaveforms.get(now.zoneId);
      if (previous && previous.trackId !== track.trackId && previous.signature === signature) {
        return { ...playback, status: 'waiting' };
      }
      if (!previous && this.lastWaveforms.size >= 64) {
        this.lastWaveforms.delete(this.lastWaveforms.keys().next().value!);
      }
      this.lastWaveforms.set(now.zoneId, { trackId: track.trackId, signature });
      // Keep aggregate bins for clients that predate the two-value display.
      const bins = channelBins.map(([first, second]) => Math.max(first, second));
      return { ...playback, status: 'ready', bins, channelBins };
    });
  }
  releaseDate(zoneId:string) {
    return this.exclusive(async()=>{
      const client=await this.connection(),track=await this.current(client,zoneId);
      const internal=client as unknown as {graph:ObjectGraph;trackObject(zoneId:string):RoonObject|undefined};
      const object=internal.trackObject(zoneId);
      if(!object)throw Error('Current recording metadata unavailable.');
      return {zoneId,trackId:track.trackId,title:track.title,album:track.album?.title??'',...releaseMetadata(internal.graph,object)};
    });
  }
  status(zoneId: string) {
    return this.exclusive(async () => {
      try { const client=await this.connection();return this.readStatus(client,await this.current(client,zoneId)); }
      catch (error) {
        // Group/zone changes can leave the internal session's graph behind.
        // Refresh reads once, at most once a minute; never retry a mutation.
        if (!(error instanceof CurrentTrackMismatchError) || Date.now() - this.lastResync < 60000) throw error;
        this.lastResync = Date.now(); this.close();
        const client=await this.connection();return this.readStatus(client,await this.current(client,zoneId));
      }
    });
  }
  listenLater(zoneId:string,expected:{trackId:string;title:string;album:string},saved:boolean){
    return this.exclusive(async()=>{
      const client=await this.connection(),track=await this.current(client,zoneId);validateExpected(track,expected);
      const before=readListenLater(client,track);
      if(!before.canListenLater)throw Error("Listen Later is unavailable for this recording.");
      if(before.listenLater===saved)return this.readStatus(client,track);
      await changeListenLater(client,track,saved,async()=>{validateExpected(await this.current(client,zoneId),expected);});
      this.close();const fresh=await this.connection(),confirmed=await this.current(fresh,zoneId);validateExpected(confirmed,expected);
      const result=await this.readStatus(fresh,confirmed);
      if(result.listenLater!==saved)throw Error("Roon did not confirm the Listen Later change for this song.");
      return result;
    });
  }
  favorite(zoneId:string,expected:{trackId:string;title:string;album:string},favorite:boolean){
    return this.exclusive(async()=>{
      const client=await this.connection();let track=await this.current(client,zoneId);validateExpected(track,expected);
      if(!track.inLibrary){
        if(!favorite)return {...status(track),favorite:false,canFavorite:true};
        if(track.source!=="streaming")throw Error("This recording cannot be liked.");
        const latest=client.trackForZone(zoneId);if(!latest)throw Error("Nothing playing.");validateExpected(latest,expected);
        track=await client.addToLibrary(zoneId,"track");
        if(!track.inLibrary||!same(track.title,expected.title)||!same(track.album?.title,expected.album))throw Error("The song changed while adding it for liking.");
      }
      const target={trackId:track.trackId!,title:track.title,album:track.album?.title??''},libraryId=track.libraryTrackId;
      await changeFavorite(client,zoneId,track,favorite,async()=>{const latest=await this.current(client,zoneId);validateExpected(latest,target);if(latest.libraryTrackId!==libraryId)throw Error("Library track changed. Nothing was liked or unliked.");});
      this.close();const fresh=await this.connection(),confirmed=await this.current(fresh,zoneId),result=await this.readStatus(fresh,confirmed);
      if(!same(confirmed.title,expected.title)||!same(confirmed.album?.title,expected.album)||result.favorite!==favorite)throw Error("Roon did not confirm the favourite change for this song.");
      return result;
    });
  }
  replaceUpcoming(zoneId: string, insertNext: () => Promise<PlaybackResult>) {
    return this.exclusive(async () => {
      const client = await this.connection();
      this.checkProfile(client);
      return replaceUpcoming(client, zoneId, insertNext);
    });
  }
  remove(zoneId: string, expected: { trackId: string; title: string; album: string }) {
    return this.exclusive(async () => {
      const client=await this.connection(),track=await this.current(client,zoneId);validateExpected(track,expected);
      if(!track.inLibrary)return this.readStatus(client,track);
      const remove=await prepareRemoval(client,track);
      // Previewing is read-only; recheck the exact song immediately before writing.
      const latest=await this.current(client,zoneId);validateExpected(latest,expected);
      if(latest.libraryTrackId!==track.libraryTrackId)throw new Error("Library track changed. Nothing was removed.");
      await remove();
      // A fresh read confirms membership; never retry the mutation.
      this.close();const fresh=await this.connection(),confirmed=await this.current(fresh,zoneId);
      if(confirmed.inLibrary||!same(confirmed.title,expected.title)||!same(confirmed.album?.title,expected.album))throw new Error("Roon did not confirm removal of the expected song.");
      return this.readStatus(fresh,confirmed);
    });
  }
  add(zoneId: string, expected: { trackId: string; title: string; album: string }) {
    return this.exclusive(async () => {
      const client = await this.connection();
      const track = await this.current(client, zoneId);
      validateExpected(track, expected);
      if (track.inLibrary) return this.readStatus(client,track);
      if (track.source !== "streaming") throw new Error("This track cannot be added to the library.");
      // No await between checking the current object and the adapter capturing that object.
      const latest = client.trackForZone(zoneId); if (!latest) throw new Error("Nothing playing.");
      validateExpected(latest, expected);
      const added = await client.addToLibrary(zoneId, "track");
      if (!added.inLibrary || !same(added.title, expected.title) || !same(added.album?.title, expected.album)) throw new Error("Song changed while adding. Refresh to check its status.");
      return this.readStatus(client,added);
    });
  }
}
function same(a?: string, b?: string) { return (a ?? "").normalize("NFKC") === (b ?? "").normalize("NFKC"); }
export function validateExpected(track: TrackInfo, expected: { trackId: string; title: string; album: string }) {
  if (track.trackId !== expected.trackId || !same(track.title, expected.title) || !same(track.album?.title, expected.album)) throw new Error("The current song changed. Nothing was added.");
}
function status(track: TrackInfo) { return { zoneId: track.zoneId, trackId: track.trackId, title: track.title, album: track.album?.title ?? "", inLibrary: track.inLibrary, canRemove: track.inLibrary && !!track.libraryTrackId, canAdd: !track.inLibrary && track.source === "streaming" }; }
