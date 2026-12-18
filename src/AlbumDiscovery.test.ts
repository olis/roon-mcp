import test from 'node:test';
import assert from 'node:assert/strict';
import type {RoonLibraryClient} from 'roon-library-controls';
import {ObjectGraph,field,type RoonObject} from 'roon-library-controls/dist/src/graph.js';
import {BinaryWriter} from 'roon-library-controls/dist/src/wire.js';
import {albumMetadata,albumLibraryStatus,ensureAlbum,resolveAlbum,playAlbum} from './AlbumDiscovery.js';

function fixture(saved=0){
 const graph=new ObjectGraph();
 const object=(oid:bigint,type:string,fields:Record<string,unknown>):RoonObject=>{const o={oid,typeId:1,typeName:'Sooloos.Broker.Api.'+type,fields};graph.objects.set(oid,o);return o;};
 const album=object(20n,'AlbumLite',{'AlbumBase::Source':1,'AlbumBase::AlbumId':200n,'AlbumLite::Title':'Album','AlbumLite::PerformedBy':'Album Artist','AlbumLite::RoonAlbumId':500n,'AlbumLite::RoonReleaseId':600n,...(saved?{'AlbumLite::LibraryAlbumId':200n}:{})});
 const tracks=[object(30n,'TrackLite',{'TrackBase::Source':2,...(saved?{'TrackLite::LibraryTrackId':300n}:{})}),object(31n,'TrackLite',{'TrackBase::Source':2,...(saved===2?{'TrackLite::LibraryTrackId':301n}:{})})];
 const track=object(10n,'TrackLite',{'TrackLite::Album':{$ref:20n},'TrackLite::Title':'Opening track'});
 const item=object(41n,'TransportItem',{'TransportItem::TransportItemId':1n});
 const room=object(40n,'Zone',{'Zone::NowPlaying':{$ref:41n}});
 const readPlayback=async()=>({state:'playing' as const,title:'Opening track'});
 let advance=true;
 const calls:{kind:string;signature:string;args:Buffer}[]=[];
 let feedback:unknown={$type:'Sooloos.Broker.Api.PlayFeedback','PlayFeedback::Action':1,'PlayFeedback::ItemCount':2};
 const client={graph,trackObject:()=>track,zoneObject:(zone:string)=>zone==='room'?room:undefined,serviceOid:()=>50n,profileObject:()=>({oid:60n}),profileSooid:()=>Buffer.alloc(18),
  remoting:{
   struct:(_type:string,members:{name:string;value:Buffer}[])=>{
    assert.equal(members.find(x=>x.name.endsWith('::Shuffle'))!.value[0],0);
    assert.equal(members.find(x=>x.name.endsWith('::ClickElement'))!.value.subarray(1).toString(),'play_now');
    assert.equal(members.some(x=>x.name.endsWith('::LanguagePreferences')),false);
    return Buffer.from([0]);
   },
   callMethod:async(_oid:bigint,signature:string,args:Buffer)=>{calls.push({kind:'read',signature,args});
    if(signature.includes('GetAlbumTrackLites'))return {success:true,payload:Buffer.from([1])};
    if(signature.includes('GetAlbumLite('))return {success:true,payload:Buffer.from([2])};
    if(signature.includes('PlayAlbums')){
     if(advance)item.fields['TransportItem::TransportItemId']=2n;
     return {success:true,payload:Buffer.from([3])};
    }
    throw Error('Unexpected call');},
   callMethodNoReply:(_oid:bigint,signature:string,args:Buffer)=>{calls.push({kind:'write',signature,args});album.fields['AlbumLite::LibraryAlbumId']=200n;tracks.forEach((t,i)=>t.fields['TrackLite::LibraryTrackId']=BigInt(300+i));}
  }};
 graph.decodeReturnList=()=>tracks.map(t=>({$ref:t.oid}));
 graph.decodeReturnValue=(p:Uint8Array)=>p[0]===2?{$ref:20n}:feedback;
 return {client:client as unknown as RoonLibraryClient,album,tracks,calls,expected:{libraryAlbumId:'200',album:'Album',roonAlbumId:'500',roonReleaseId:'600'},feedback:(v:unknown)=>feedback=v,readPlayback,keepOldQueue:()=>advance=false};
}
test('album discovery adds all tracks when the current track was already saved',async()=>{
 const f=fixture(1);let checked=0;
 const saved=await ensureAlbum(f.client,'room',()=>{checked++;});
 assert.equal(saved.libraryAlbumId,'200');assert.equal(checked,1);
 assert.equal(f.calls.filter(c=>c.kind==='write').length,1);
 assert.match(f.calls.find(c=>c.kind==='write')!.signature,/AlbumBase/);
 assert.equal(f.tracks.every(t=>!!field(t,'LibraryTrackId')),true);
});
test('already complete albums require no library mutation',async()=>{
 const f=fixture(2);await ensureAlbum(f.client,'room',()=>{});assert.equal(f.calls.filter(c=>c.kind==='write').length,0);
});
test('album status distinguishes a partially saved album without writing',async()=>{
 for(const [saved,complete] of [[1,false],[2,true]] as const){const f=fixture(saved);assert.deepEqual(await albumLibraryStatus(f.client,f.album),{albumInLibrary:complete,albumTrackCount:2});assert.equal(f.calls.filter(c=>c.kind==='write').length,0);}
});
test('album artist labels strip Roon links and respect various-artists albums',()=>{
 const f=fixture();f.album.fields['AlbumLite::PerformedBy']='[[3869818|Mndsgn]]';assert.equal(albumMetadata(f.album).artist,'Mndsgn');f.album.fields['AlbumLite::IsVariousArtists']=true;assert.equal(albumMetadata(f.album).artist,'Various Artists');
});
test('unsaved streaming albums use their full album page to read all tracks',async()=>{
 const f=fixture();f.album.fields['AlbumBase::Source']=128;
 const internal=f.client as unknown as {graph:ObjectGraph;remoting:{callMethod:(oid:bigint,signature:string,args:Buffer)=>Promise<{success:boolean;payload:Buffer}>}};
 internal.graph.objects.set(90n,{oid:90n,typeId:1,typeName:'Sooloos.Broker.Api.Album',fields:{'Album::Tracks':{$ref:91n}}});
 internal.graph.objects.set(91n,{oid:91n,typeId:1,typeName:'Sooloos.Broker.Api.DataList',fields:{},items:[30n,31n]});
 internal.remoting.callMethod=async(_oid,signature)=>{assert.match(signature,/Library::GetAlbum\(/);return {success:true,payload:Buffer.from([9])};};
 internal.graph.decodeReturnValue=()=>({$ref:90n});
 assert.deepEqual(await albumLibraryStatus(f.client,f.album),{albumInLibrary:false,albumTrackCount:2});
 assert.equal(f.calls.length,0);
});
test('a changed song fails the last identity check before album addition',async()=>{
 const f=fixture();await assert.rejects(ensureAlbum(f.client,'room',()=>{throw Error('Changed track');}),/Changed track/);assert.equal(f.calls.filter(c=>c.kind==='write').length,0);
});
test('same-titled editions resolve by saved identity, never by title search',async()=>{
 const f=fixture(2);assert.equal(await resolveAlbum(f.client,f.expected),f.album);
 for(const changes of [{libraryAlbumId:'201'},{album:'Other'},{roonReleaseId:'601'},{roonAlbumId:'501'}])await assert.rejects(resolveAlbum(f.client,{...f.expected,...changes}));
 assert.equal(f.calls.filter(c=>c.signature.includes('PlayAlbums')).length,0);
});
test('the same library album can resolve and play when its lookup omits the saved release ID',async()=>{
 const f=fixture(2);
 delete f.album.fields['AlbumLite::RoonReleaseId'];
 assert.equal(await resolveAlbum(f.client,f.expected),f.album);
 assert.equal((await playAlbum(f.client,'room',f.album,f.readPlayback,f.expected)).ok,true);
 f.album.fields['AlbumLite::RoonAlbumId']='';
 await assert.rejects(resolveAlbum(f.client,{...f.expected,roonAlbumId:''}),/no longer matches/);
});
test('invalid saved ids and unavailable rooms do not submit playback',async()=>{
 const f=fixture(2);await assert.rejects(resolveAlbum(f.client,{...f.expected,libraryAlbumId:'../200'}));await assert.rejects(playAlbum(f.client,'other',f.album,f.readPlayback));assert.equal(f.calls.length,0);
});
test('album playback requires a positive playable-track confirmation',async()=>{
 const f=fixture(2);assert.equal((await playAlbum(f.client,'room',f.album,f.readPlayback)).ok,true);
 f.feedback({$type:'Sooloos.Broker.Api.PlayFeedback','PlayFeedback::Action':0});await assert.rejects(playAlbum(f.client,'room',f.album,f.readPlayback));
 const plays=f.calls.filter(c=>c.signature.includes('PlayAlbums'));
 assert.equal(plays.length,2);
 assert.match(plays[0]!.signature,/IEnumerable<Sooloos.Broker.Api.AlbumBase>/);
 assert.deepEqual([...plays[0]!.args.subarray(-5)],[2,1,20,0,0]);
 assert.equal(albumMetadata(f.album).artist,'Album Artist');
});
test('playable feedback cannot report success for an unchanged queue, even when that album is already playing',async()=>{
 const f=fixture(2);f.keepOldQueue();
 await assert.rejects(playAlbum(f.client,'room',f.album,f.readPlayback),/did not start the saved album/);
 assert.equal(f.calls.filter(call=>call.signature.includes('PlayAlbums')).length,1);
});
test('an uncertain album-add submission is never retried',async()=>{
 const f=fixture();let calls=0;
 const internal=f.client as unknown as {remoting:{callMethodNoReply:()=>void}};
 internal.remoting.callMethodNoReply=()=>{calls++;throw Error('Connection lost after submission');};
 await assert.rejects(ensureAlbum(f.client,'room',()=>{}),/Connection lost/);assert.equal(calls,1);
});
