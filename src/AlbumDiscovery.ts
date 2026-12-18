import {setTimeout as delay} from 'node:timers/promises';
import type {RoonLibraryClient} from 'roon-library-controls';
import {Arg,buildArgs} from 'roon-library-controls/dist/src/args.js';
import {field,PropertyType,type ObjectGraph,type RoonObject} from 'roon-library-controls/dist/src/graph.js';
import type {RemotingClient} from 'roon-library-controls/dist/src/remoting.js';
import {RoonMcpError,type NowPlayingInfo} from './types.js';

type Internal={graph:ObjectGraph;remoting:RemotingClient;trackObject(zone:string):RoonObject|undefined;zoneObject(zone:string):RoonObject|undefined;serviceOid(name:string):bigint|undefined;profileObject():RoonObject|undefined;profileSooid():Buffer|undefined};
const ADD='Sooloos.Broker.Api.Library::AddToLibrary(Sooloos.Broker.Api.Profile, Sooloos.Broker.Api.AlbumBase)';
const TRACKS='Sooloos.Broker.Api.Library::GetAlbumTrackLites(Sooloos.Broker.Api.AlbumBase, Base.ResultCallback<System.Collections.Generic.IList<Sooloos.Broker.Api.TrackLite>>)';
const GET='Sooloos.Broker.Api.Library::GetAlbumLite(long, Base.ResultCallback<Sooloos.Broker.Api.AlbumLite>)';
const PLAY='Sooloos.Broker.Api.Transport::PlayAlbums(Sooloos.Broker.Api.Zone, System.Sooid, Sooloos.Broker.Api.PlayParameters, System.Collections.Generic.IEnumerable<Sooloos.Broker.Api.AlbumBase>, bool, bool, Base.ResultCallback<Sooloos.Broker.Api.PlayFeedback>)';
const id=(v:unknown)=>typeof v==='bigint'||typeof v==='number'||typeof v==='string'?String(v):'';
const plain=(value:unknown)=>String(value||'').replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g,'$1');
export function currentAlbum(client:RoonLibraryClient,zone:string){
 const internal=client as unknown as Internal;
 const album=internal.graph.deref(field(internal.trackObject(zone),'Album'));
 if(!album||!field(album,'Title')||!id(field(album,'AlbumId')))throw Error('No identifiable album is loaded in this room.');
 return album;
}
export function albumMetadata(album:RoonObject){
 return {album:String(field(album,'Title')||''),artist:field(album,'IsVariousArtists')===true?'Various Artists':plain(field(album,'PerformedBy')),
  albumId:id(field(album,'AlbumId')),libraryAlbumId:id(field(album,'LibraryAlbumId')),
  roonAlbumId:id(field(album,'RoonAlbumId')),roonReleaseId:id(field(album,'RoonReleaseId')),
  version:plain(field(album,'Version'))};
}
async function albumTracks(internal:Internal,album:RoonObject){
 const library=internal.serviceOid('Library');if(library===undefined)throw Error('Roon library is unavailable.');
 // The lightweight Library track-list operation does not accept unsaved
 // streaming albums. Open their full album object, as the Roon album page does.
 if(field(album,'Source')!==1){
  const opened=await internal.remoting.callMethod(library,'Sooloos.Broker.Api.Library::GetAlbum(Sooloos.Broker.Api.AlbumBase, Base.ResultCallback<Sooloos.Broker.Api.Album>)',buildArgs([Arg.ref(album.oid)]));
  if(opened.success){
   const full=internal.graph.deref(internal.graph.decodeReturnValue(opened.payload));
   let list=internal.graph.deref(field(full,'Tracks'));
   const deadline=Date.now()+5000;
   while(full&&(!list?.items?.length)&&field(full,'IsLoading')===true&&Date.now()<deadline){await delay(50);list=internal.graph.deref(field(full,'Tracks'));}
   if(list?.items?.length){
    const tracks=list.items.map(oid=>internal.graph.getObject(oid));
    if(tracks.length<=2000&&tracks.every(t=>t&&/\.(Track|TrackLite)$/.test(t.typeName)))return tracks as RoonObject[];
   }
  }
 }
 const result=await internal.remoting.callMethod(library,TRACKS,buildArgs([Arg.ref(album.oid)]));
 if(!result.success)throw Error('Roon could not read the album tracks.');
 const tracks=internal.graph.decodeReturnList(result.payload).map(ref=>internal.graph.deref(ref));
 if(!tracks.length||tracks.length>2000||tracks.some(t=>!t||!t.typeName.endsWith('.TrackLite')))throw Error('Roon returned no verifiable album tracks.');
 return tracks as RoonObject[];
}
export async function albumLibraryStatus(client:RoonLibraryClient,album:RoonObject){
 const tracks=await albumTracks(client as unknown as Internal,album);
 return {albumInLibrary:!!id(field(album,'LibraryAlbumId'))&&tracks.every(t=>!!id(field(t,'LibraryTrackId'))),albumTrackCount:tracks.length};
}
export async function ensureAlbum(client:RoonLibraryClient,zone:string,check:()=>void){
 const internal=client as unknown as Internal,album=currentAlbum(client,zone);
 const complete=async()=>!!id(field(album,'LibraryAlbumId'))&&(await albumLibraryStatus(client,album)).albumInLibrary;
 if(await complete()){check();return albumMetadata(album);}
 const library=internal.serviceOid('Library'),profile=internal.profileObject();
 if(library===undefined||!profile)throw Error('Roon library profile is unavailable.');
 check();
 if(currentAlbum(client,zone).oid!==album.oid)throw Error('The album changed. Try again.');
 internal.remoting.callMethodNoReply(library,ADD,buildArgs([Arg.ref(profile.oid),Arg.ref(album.oid)]));
 const deadline=Date.now()+8000;
 do {
  await delay(250);
  if(await complete())return albumMetadata(album);
 }while(Date.now()<deadline);
 throw Error('Roon did not confirm adding the complete album. Check its library before trying again.');
}
type AlbumIdentity = Pick<ReturnType<typeof albumMetadata>,
 'libraryAlbumId'|'album'|'roonAlbumId'|'roonReleaseId'>;

function matchesSavedAlbum(actual:AlbumIdentity,expected:AlbumIdentity){
 if(actual.libraryAlbumId!==expected.libraryAlbumId||actual.album!==expected.album||actual.roonAlbumId!==expected.roonAlbumId)return false;
 // The saved library object can omit the release ID carried by the streaming album.
 if(actual.roonReleaseId===expected.roonReleaseId)return true;
 return expected.roonAlbumId!==''&&(!actual.roonReleaseId||!expected.roonReleaseId);
}

export async function resolveAlbum(client:RoonLibraryClient,expected:AlbumIdentity){
 if(!/^[1-9]\d{0,19}$/.test(expected.libraryAlbumId))throw Error('Invalid saved album identity.');
 const internal=client as unknown as Internal,library=internal.serviceOid('Library');
 if(library===undefined)throw Error('Roon library is unavailable.');
 const result=await internal.remoting.callMethod(library,GET,buildArgs([Arg.long(BigInt(expected.libraryAlbumId))]));
 const album=result.success?internal.graph.deref(internal.graph.decodeReturnValue(result.payload)):undefined;
 if(!album||!album.typeName.endsWith('.AlbumLite'))throw new RoonMcpError('ALBUM_EDITION_UNAVAILABLE','This discovered album is no longer available in Roon.');
 if(!matchesSavedAlbum(albumMetadata(album),expected))throw new RoonMcpError('ALBUM_EDITION_UNAVAILABLE','The saved album edition no longer matches Roon. Discover it again.');
 return album;
}
export async function playAlbum(
 client:RoonLibraryClient,zone:string,album:RoonObject,
 readPlayback:()=>Promise<Pick<NowPlayingInfo,'state'|'title'>>,
 expected:AlbumIdentity=albumMetadata(album),
){
 const internal=client as unknown as Internal,target=internal.zoneObject(zone),transport=internal.serviceOid('Transport'),profile=internal.profileSooid();
 if(!target||transport===undefined||!profile)throw Error('The selected Roon room is unavailable.');
 const nowPlayingId=()=>id(field(internal.graph.deref(field(internal.zoneObject(zone),'NowPlaying')),'TransportItemId'));
 const previousItem=nowPlayingId();
 const type='Sooloos.Broker.Api.PlayParameters';
 const parameters=internal.remoting.struct(type,[
  {name:'Sooloos.Broker.Api.PlayPriority '+type+'::Priority',propType:PropertyType.Enum,value:buildArgs([Arg.enum(0)])},
  {name:'bool '+type+'::Shuffle',propType:PropertyType.Bool,value:buildArgs([Arg.bool(false)])},
  {name:'bool '+type+'::IsFromHere',propType:PropertyType.Bool,value:buildArgs([Arg.bool(false)])},
  {name:'string '+type+'::ClickSource',propType:PropertyType.String,value:buildArgs([Arg.str('music-command-album-discovery')])},
  {name:'string '+type+'::ClickElement',propType:PropertyType.String,value:buildArgs([Arg.str('play_now')])},
 ]);
 // Roon's client uses PlayAlbums even when playing a single album.
 const albums=Arg.collection([buildArgs([Arg.ref(album.oid)])]);
 const result=await internal.remoting.callMethod(transport,PLAY,Buffer.concat([buildArgs([Arg.ref(target.oid),Arg.sooid(profile)]),parameters,buildArgs([albums,Arg.bool(false),Arg.bool(false)])]));
 if(!result.success)throw Error('Roon did not confirm album playback. Check the room before trying again.');
 const feedback=internal.graph.decodeReturnValue(result.payload) as {$type:string;[key:string]:unknown};
 if(!feedback?.$type?.endsWith('.PlayFeedback')||field(feedback,'Action')!==1||!Number(field(feedback,'ItemCount')))throw Error('Roon did not confirm playable album tracks. Check the room before trying again.');
 // PlayFeedback can acknowledge a playable album while the room keeps its old queue.
 const deadline=Date.now()+3000;
 do {
  const item=nowPlayingId();
  const track=internal.trackObject(zone);
  const playingAlbum=internal.graph.deref(field(track,'Album'));
  if(item&&item!==previousItem&&playingAlbum){
   const current=albumMetadata(playingAlbum);
   if(matchesSavedAlbum(current,expected)){
    const playback=await readPlayback();
    const title=String(field(track,'Title')||'');
    if(playback.state==='playing'&&playback.title?.normalize('NFKC')===title.normalize('NFKC')&&nowPlayingId()===item){
     return {ok:true,zoneId:zone,album:expected.album};
    }
   }
  }
  await delay(100);
 }while(Date.now()<deadline);
 throw Error('Roon did not start the saved album in this room. Check the room before trying again.');
}
