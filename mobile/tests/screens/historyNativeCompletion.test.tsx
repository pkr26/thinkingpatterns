import React from "react";
import ReactTestRenderer,{act} from "react-test-renderer";
import {afterEach,beforeEach,describe,expect,it,vi,type MockedFunction} from "vitest";
import {Text,TextInput,TouchableOpacity,Alert,FlatList,ScrollView,ActivityIndicator} from "react-native";
import {HistoryScreen} from "../../src/screens/HistoryScreen";
import {ErrorBoundary} from "../../src/ErrorBoundary";
import {api} from "../../src/api/client";
import {vault} from "../../src/vault";
import {encryptEntry,decryptEntry,encryptAudio} from "../../src/crypto/journalCrypto";
import {engine} from "../../src/crypto/engine";
import {buildAad,encrypt} from "../../src/crypto/envelope";
import {recordMood,recentMoods} from "../../src/moodLog";
import {clearCrisisDialogStamp} from "../../src/crisisDialog";
import {resetEntryVersionMirrors} from "../../src/entryVersions";
import {accountStorageKey} from "../../src/accountStorage";
import {SessionProvider} from "../../src/store";
import {setSecureStoreBackend,secureStore} from "../../src/secureStore";
import {__resetLocalKeyLifecycleForTests} from "../../src/localWriteGuard";
import * as localWriteScope from "../../src/localWriteGuard";
import {runTestControl} from "../helpers/testControl";
import storage from "../helpers/storageMock";
import * as files from "../helpers/expoFsMock";
import {createAudioPlayer} from "expo-audio";
import {emitBackPress} from "../helpers/rnMock";
import {nativeWritingAtScrollOffset} from "../helpers/nativeListLayout";
import {setFlagsFromString} from "node:v8";
import {runInNewContext} from "node:vm";
(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
type Root=ReturnType<typeof ReactTestRenderer.create>;
const USER="c".repeat(32),KEY=Buffer.alloc(32,7),DAY="2026-10-05";
const nativeFileWrite=files.writeAsStringAsync.getMockImplementation()!,nativePlayerFactory=vi.mocked(createAudioPlayer).getMockImplementation()!;
let root:Root|undefined,nativeAsyncErrors:unknown[]=[];
const nativePromiseError=(error:unknown)=>nativeAsyncErrors.push(error);
function row(id:string,text:string,date=DAY,version=1){return {id:`server-${id}`,client_entry_id:id,entry_date:date,received_at:`${date}T12:00:00Z`,content_version:version,blob:encryptEntry({dataKey:KEY},USER,id,text,date,null,undefined,version).blobB64};}
function nativeResponse(url:string,body:unknown,headers:Record<string,string>={},status=200){const response=new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json",...headers}});Object.defineProperty(response,"url",{value:url});return response;}
function transport(entries:ReturnType<typeof row>[]){vi.stubGlobal("fetch",async(url:string)=>{const path=new URL(url).pathname;if(path.endsWith("/entries"))return nativeResponse(url,entries,{"X-Entries-Revision":"1"});if(path.endsWith("/insights"))return nativeResponse(url,{active_days:5});if(path.endsWith("/meta"))return nativeResponse(url,{unlock_days:30});return nativeResponse(url,{});});}
async function mount(navigation:any={navigate:()=>undefined},provider=false){await act(async()=>{root=ReactTestRenderer.create(provider?<SessionProvider><HistoryScreen navigation={navigation}/></SessionProvider>:<HistoryScreen navigation={navigation}/>);});await flush();return root!;}
async function flush(){await act(async()=>{for(let i=0;i<80;i++)await Promise.resolve();});}
function text(){return root!.root.findAllByType(Text).map(n=>n.props.children).flat(Infinity).filter(x=>typeof x==="string"||typeof x==="number").join(" ");}
function filterSummaryText(){return root!.root.findAllByType(Text).map(node=>[node.props.children].flat(Infinity).filter(value=>typeof value==="string"||typeof value==="number").join("")).find(value=>/^\d+ entr(?:y|ies) match/.test(value));}
async function press(label:string){const button=root!.root.findAllByType(TouchableOpacity).find(n=>n.props.accessibilityLabel===label);if(!button)throw new Error(`missing public button ${label}: ${text()}`);if(button.props.disabled)throw new Error(`disabled public button ${label}`);await act(async()=>{void button.props.onPress();});await flush();}
async function refresh(){await act(async()=>{void root!.root.findByType(FlatList).props.refreshControl.props.onRefresh();});await flush();}
async function chooseAlert(label:string){const buttons=(Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[2] as Array<{text:string;onPress?:()=>void}>|undefined;const button=buttons?.find(item=>item.text===label);if(!button)throw new Error(`missing native alert choice ${label}`);await act(async()=>button.onPress?.());await flush();}
function navigation(){const listeners=new Map<string,Set<()=>void>>();return {navigate:vi.fn(),addListener(event:string,callback:()=>void){const group=listeners.get(event)??new Set();group.add(callback);listeners.set(event,group);return()=>group.delete(callback);},async focus(){await act(async()=>listeners.get("focus")?.forEach(callback=>callback()));await flush();},async blur(){await act(async()=>listeners.get("blur")?.forEach(callback=>callback()));await flush();}};}
beforeEach(async()=>{nativeAsyncErrors=[];process.on("unhandledRejection",nativePromiseError);vi.useRealTimers();vi.useFakeTimers({toFake:["Date"],now:new Date(2026,9,5,12)});vi.restoreAllMocks();files.writeAsStringAsync.mockImplementation(nativeFileWrite);vi.mocked(createAudioPlayer).mockImplementation(nativePlayerFactory);storage.__reset();files.__resetFiles();runTestControl(setSecureStoreBackend,null);runTestControl(__resetLocalKeyLifecycleForTests);runTestControl(resetEntryVersionMirrors);vault.lock();await api.setSession("native-history-bearer",USER,"native-history");vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,3),dataKey:Buffer.from(KEY)},USER);await clearCrisisDialogStamp(USER);(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();});
afterEach(async()=>{if(root){await act(async()=>root!.unmount());root=undefined;}vi.useRealTimers();vi.restoreAllMocks();vault.lock();await api.clearSession();vi.unstubAllGlobals();await new Promise<void>(resolve=>setImmediate(resolve));process.off("unhandledRejection",nativePromiseError);expect(nativeAsyncErrors,"Native asynchronous error surface must stay empty during playback and teardown").toEqual([]);});
describe("native history completion",()=>{
 it("a retired Native generation commit cannot replace the next login's physical mood",async()=>{
  const id="entry-native-finish-mood-owner";let current=row(id,"Native earlier mood writing"),armed=false,entered=false,release!:()=>void;
  const held=new Promise<void>(resolve=>release=resolve),write=storage.setItem;
  await recordMood(KEY,USER,DAY,-1);
  vi.spyOn(storage,"setItem").mockImplementation(async(key,value)=>{await write(key,value);if(armed&&key===accountStorageKey.entryVersions(USER)){armed=false;entered=true;await held;}});
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){const body=JSON.parse(init.body as string);current={...current,blob:body.blob,content_version:body.content_version};return nativeResponse(url,{});}return nativeResponse(url,[current],{"X-Entries-Revision":"1"});});
  await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");
  await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("I feel wonderful and grateful"));
  armed=true;await press("Save changes");expect(entered).toBe(true);
  const adoption=api.setSession("replacement Native mood bearer",USER,"native-history");release();await flush();await adoption;await flush();
  expect((await recentMoods(KEY,USER)).find(day=>day.date===DAY)?.value).toBe(-1);
 });
 for(const phase of Array.from({length:6},(_,index)=>index+1))it(`Native saved-body completion phase ${phase} preserves a finite physical generation-store refusal for the next login`,async()=>{
  const id="entry-native-finish-head-owner",initial=row(id,"Native earlier completion writing"),fresh=row(id,"Native newest account writing",DAY,3),replay=row(id,"Native recoverable second generation",DAY,2);
  let state="initial",armed=false,unavailable=false,adoption:Promise<void>|undefined;const write=storage.setItem;
  vi.spyOn(storage,"setItem").mockImplementation(async(key,value)=>{if(unavailable&&key===accountStorageKey.entryVersions(USER)){unavailable=false;throw new Error("Native generation provider temporarily refused");}return write(key,value);});
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{
   if(init.method==="PUT"){
    const result=nativeResponse(url,{}),read=result.json.bind(result);result.json=async()=>{const value=await read();if(armed){armed=false;let nativeDelivery=Promise.resolve();for(let turn=0;turn<phase;turn++)nativeDelivery=nativeDelivery.then(()=>undefined);void nativeDelivery.then(()=>{adoption=api.setSession("replacement Native generation bearer",USER,"native-history");});}return value;};return result;
   }
   return nativeResponse(url,[state==="initial"?initial:state==="fresh"?fresh:replay],{"X-Entries-Revision":"1"});
  });
  await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");
  await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native retired completion words"));
  unavailable=true;armed=true;await press("Save changes");await adoption;await flush();
  await act(async()=>{root!.unmount();root=undefined;});state="fresh";await mount();expect(text()).toContain("Native newest account writing");
  await act(async()=>{root!.unmount();root=undefined;});runTestControl(resetEntryVersionMirrors);state="replay";await mount();expect(text()).toContain("Native recoverable second generation");
 });
 it("Native heap collection releases the rendered plaintext after its History route unmounts",async()=>{
  transport([row("entry-native-memory-retirement","Native plaintext retired with its route")]);await mount();
  const retiredWriting=new WeakRef(root!.root.findByType(FlatList).props.data[0]as object);
  await act(async()=>{root!.unmount();root=undefined;});
  setFlagsFromString("--expose_gc");const collect=runInNewContext("gc")as()=>void;
  for(let attempt=0;attempt<8;attempt++){await new Promise<void>(resolve=>setImmediate(resolve));collect();}
  expect(retiredWriting.deref(),"Native heap must not retain a closed route's decrypted writing").toBeUndefined();
 });
 it("a pending replacement Native refresh hides paging until its current page arrives",async()=>{
  const first=row("entry-native-refresh-admission","Native first refresh writing"),extra=row("entry-native-forbidden-paging","Native current older writing","2026-10-04");
  let request=0,releaseOld!:()=>void,releaseNew!:()=>void;
  const oldGate=new Promise<void>(resolve=>releaseOld=resolve),newGate=new Promise<void>(resolve=>releaseNew=resolve);
  vi.stubGlobal("fetch",async(url:string)=>{
   if(new URL(url).searchParams.get("offset")==="1")return nativeResponse(url,[extra],{"X-Entries-Revision":"1"});
   const admitted=++request;if(admitted===2)await oldGate;if(admitted===3)await newGate;
   return nativeResponse(url,[first],{"X-Entries-Revision":"1","X-Next-Offset":"1"});
  });
  try{
  await mount();await refresh();await refresh();releaseOld();await new Promise<void>(resolve=>setImmediate(resolve));await flush();
  expect(root!.root.findByType(FlatList).props.refreshControl.props.refreshing).toBe(true);
  expect(root!.root.findAllByType(TouchableOpacity).some(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")).toBe(false);
  expect(text()).not.toContain("Native current older writing");
  releaseNew();await flush();expect(text()).toContain("Native first refresh writing");
  expect(root!.root.findByType(FlatList).props.refreshControl.props.refreshing).toBe(false);
  await press("Load older encrypted journal entries");expect(text()).toContain("Native current older writing");
  }finally{releaseOld();releaseNew();await flush();await new Promise<void>(resolve=>setImmediate(resolve));await flush();}
 });
 it("a fresh Native refresh recovers downloaded writing after a finite offline refresh",async()=>{
  const first=row("entry-native-offline-first","Native first offline writing"),extra=row("entry-native-offline-recovery","Native recovered second generation","2026-10-04",2),replay=row("entry-native-offline-recovery","Native rejected cold replay","2026-10-04",1);let unavailable=false,recovered=false,cold=false;
  vi.stubGlobal("fetch",async(url:string)=>{
   if(unavailable){unavailable=false;recovered=true;throw new TypeError("Native radio offline");}
   return nativeResponse(url,cold?[replay]:recovered?[extra]:[first],{"X-Entries-Revision":"1"});
  });
  await mount();unavailable=true;await refresh();expect(text()).not.toContain("Native first offline writing");
  expect(root!.root.findAllByType(TouchableOpacity).some(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")).toBe(false);
  await refresh();expect(text()).toContain("Native recovered second generation");
  await act(async()=>{root!.unmount();root=undefined;});runTestControl(resetEntryVersionMirrors);cold=true;await mount();
  expect(text()).not.toContain("Native rejected cold replay");expect(text()).toContain("Sign out");
 });
 it("a current Native continuation started after deletion preserves a later search",async()=>{
  const first=row("entry-native-gone-first","Native removed first writing"),second=row("entry-native-gone-second","Native matching second writing","2026-10-04"),fourth=row("entry-native-gone-fourth","Native matching fourth writing","2026-10-02");let revision="1",entered=false,release!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve);
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{
   if(init.method==="DELETE"){revision="2";return nativeResponse(url,{detail:"Entry not found"},{},404);}
   const query=new URL(url).searchParams;
   if(query.get("offset")==="2"){
    entered=true;await gate;
    if(query.has("expected_revision")&&query.get("expected_revision")!==revision)return nativeResponse(url,{detail:"changed",code:"entries_revision_conflict"},{},409);
    return nativeResponse(url,[fourth],{"X-Entries-Revision":revision});
   }
   return nativeResponse(url,revision==="1"?[first,second]:[second,fourth],{"X-Entries-Revision":revision,"X-Next-Offset":"2"});
  });
  try{
  await mount();await press("Entry from Monday, October 5, 2026");await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");
  await press("Load older encrypted journal entries");expect(entered).toBe(true);
  await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.onChangeText("matching"));
  expect(root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.value).toBe("matching");
  release();await flush();
  expect(root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.value).toBe("matching");
  expect(text()).toContain("Native matching fourth writing");
  }finally{release();await flush();await new Promise<void>(resolve=>setImmediate(resolve));await flush();}
 });
 it.each(["read","write"]as const)("a retired Native support-stamp %s cannot publish or suppress support in the replacement login",async stage=>{
  let current=row("entry-native-same-owner-crisis","Native earlier support writing"),entered=false,armed=true,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve),read=storage.getItem,write=storage.setItem;if(stage==="read")vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(armed&&key===accountStorageKey.uiState(USER)){armed=false;entered=true;await held;}return value;});else vi.spyOn(storage,"setItem").mockImplementation(async(key,value)=>{await write(key,value);if(armed&&key===accountStorageKey.uiState(USER)){armed=false;entered=true;await held;}});vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){const body=JSON.parse(init.body as string);current={...current,blob:body.blob,content_version:body.content_version};return nativeResponse(url,{});}return nativeResponse(url,[current],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("I want to kill myself"));await press("Save changes");expect(entered).toBe(true);await act(async()=>{root!.unmount();root=undefined;});const adoption=api.setSession("replacement Native support bearer",USER,"native-history");if(stage==="read")await adoption;(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();release();await flush();await adoption;vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.from(KEY)},USER);expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);if(stage==="read"){await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("I want to kill myself now"));(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Save changes");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls.some(call=>(call[2]as Array<{text:string}>|undefined)?.some(choice=>choice.text==="View support resources"))).toBe(true);}
 });
 it("a Native legacy page preserves a finite version-store outage until a numerical generation arrives",async()=>{
  const id="entry-native-legacy-mark-outage",legacy={...row(id,"Native unversioned earlier writing"),blob:encryptEntry({dataKey:KEY},USER,id,"Native unversioned earlier writing",DAY,null).blobB64,content_version:undefined},versioned=row(id,"Native numbered writing during storage outage",DAY,1);await storage.setItem(accountStorageKey.entryVersions(USER),encrypt(KEY,Buffer.from(JSON.stringify({[id]:2})),buildAad("entry-versions",USER)).toString("base64"));runTestControl(resetEntryVersionMirrors);let first=true,unavailable=true;const read=storage.getItem;vi.spyOn(storage,"getItem").mockImplementation(async key=>{if(key===accountStorageKey.entryVersions(USER)&&unavailable){unavailable=false;throw new Error("Native generation storage temporarily unavailable");}return read(key);});vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,[first?legacy:versioned],{"X-Entries-Revision":"1"}));await mount();expect(text()).toContain("Native unversioned earlier writing");first=false;await refresh();expect(text()).toContain("Native numbered writing during storage outage");
 });
 it("a Native nonvoice v3 entry preserves a finite radio refusal for its save",async()=>{
  const original=row("entry-native-typed-v3-network","Native nonvoice earlier words");original.blob=encrypt(KEY,Buffer.from(JSON.stringify({v:3,text:"Native nonvoice earlier words",created_at:DAY,input_mode:"typed",english_text:"Native retained English metadata",transcript_lang:"en",sentiment:null})),buildAad("entry",USER,original.client_entry_id,"1")).toString("base64");let unavailable=false;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(unavailable){unavailable=false;return nativeResponse(url,{detail:"Native radio temporarily unavailable"},{},503);}return nativeResponse(url,init.method==="PUT"?{}:[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native nonvoice later words"));unavailable=true;(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Save changes");expect(root!.root.findAllByType(TextInput).some(node=>node.props.accessibilityLabel==="Edit entry")).toBe(true);expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls.length).toBeGreaterThan(0);
 });
 it("Native snapshot restart hides its old mood badge until the fresh physical mood read completes",async()=>{
  const original=row("entry-native-reset-mood-state","Native restarted badge writing");await recordMood(KEY,USER,DAY,-1);let first=true,armed=false,entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve),read=storage.getItem;vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(armed&&key===accountStorageKey.moodLog(USER)){armed=false;entered=true;await held;}return value;});vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).searchParams.get("offset")==="1"){armed=true;return nativeResponse(url,{detail:"changed",code:"entries_revision_conflict"},{},409);}const headers={"X-Entries-Revision":first?"1":"2",...(first?{"X-Next-Offset":"1"}:{})};first=false;return nativeResponse(url,[original],headers);});await mount();expect(root!.root.findAll(node=>node.props.accessibilityLabel==="Mood: Heavy").length).toBeGreaterThan(0);await recordMood(KEY,USER,DAY,1);await press("Load older encrypted journal entries");expect(entered).toBe(true);expect(root!.root.findAll(node=>node.props.accessibilityLabel==="Mood: Heavy")).toEqual([]);release();await flush();expect(root!.root.findAll(node=>node.props.accessibilityLabel==="Mood: Light").length).toBeGreaterThan(0);
 });
 it("Native journal scrolling retains the measured long middle writing inside its visible window",async()=>{
  transport([row("entry-native-scroll-first","Native short first writing"),row("entry-native-scroll-middle","Native measured middle writing "+"more writing ".repeat(30),"2026-10-04"),row("entry-native-scroll-third","Native short third writing","2026-10-03")]);await mount();const list=root!.root.findByType(FlatList).props;const visible=nativeWritingAtScrollOffset<{text:string}>(list.data,list.keyExtractor,[40,120,40],140);expect(visible?.text).toContain("Native measured middle writing");
 });
 it.each(["accepted edit","kept conflict"]as const)("the Native %s persists its authenticated generation through a cold process restart",async flow=>{
  const id="entry-native-cold-edit-mark",original=row(id,"Native earlier cold writing"),theirs=row(id,"Native newer cold writing",DAY,3),older=row(id,"Native replay after cold restart",DAY,1);let first=true,cold=false;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){if(flow==="kept conflict"&&first){first=false;return nativeResponse(url,{detail:"changed",code:"version_conflict"},{},409);}return nativeResponse(url,{});}return nativeResponse(url,new URL(url).pathname.endsWith(`/entries/${id}`)?theirs:[cold?older:original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native accepted newer cold writing"));await press("Save changes");if(flow==="kept conflict")await chooseAlert("Keep theirs");await act(async()=>{root!.unmount();root=undefined;});runTestControl(resetEntryVersionMirrors);cold=true;await mount();expect(text()).not.toContain("Native replay after cold restart");expect(text()).toContain("Sign out");
 });
 it("a Native typed edit preserves a finite network refusal for its save instead of starting an unused translation",async()=>{
  const original=row("entry-native-typed-network-budget","Native earlier typed words");let unavailable=false;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(unavailable){unavailable=false;return nativeResponse(url,{detail:"Native radio temporarily unavailable"},{},503);}return nativeResponse(url,init.method==="PUT"?{}:[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native later typed words"));unavailable=true;(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Save changes");expect(root!.root.findAllByType(TextInput).some(node=>node.props.accessibilityLabel==="Edit entry")).toBe(true);expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls.length).toBeGreaterThan(0);
 });
 it("a Native same-text conflict retries its valid next generation without asking for an unnecessary choice",async()=>{
  const original=row("entry-native-same-text-conflict","Native earlier shared words"),theirs=row("entry-native-same-text-conflict","Native matching proposed words",DAY,2);let first=true;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){if(first){first=false;return nativeResponse(url,{detail:"changed",code:"version_conflict"},{},409);}return nativeResponse(url,{});}return nativeResponse(url,new URL(url).pathname.endsWith("/entries/entry-native-same-text-conflict")?theirs:[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native matching proposed words"));(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Save changes");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);expect(text()).toContain("Native matching proposed words");expect(root!.root.findAllByType(TextInput).some(node=>node.props.accessibilityLabel==="Edit entry")).toBe(false);
 });
 it("a Native competing legacy replay cannot expose an unauthenticated conflict-choice preview",async()=>{
  const original=row("entry-native-conflict-legacy","Native earlier bound writing"),theirs={...row("entry-native-conflict-legacy","Native legacy replay preview",DAY,2),blob:encryptEntry({dataKey:KEY},USER,"entry-native-conflict-legacy","Native legacy replay preview",DAY,null).blobB64};vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>init.method==="PUT"?nativeResponse(url,{detail:"changed",code:"version_conflict"},{},409):nativeResponse(url,new URL(url).pathname.endsWith("/entries/entry-native-conflict-legacy")?theirs:[original],{"X-Entries-Revision":"1"}));await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native proposed conflict words"));(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Save changes");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls.some(call=>(call[2]as Array<{text:string}>|undefined)?.some(choice=>choice.text==="Keep theirs"))).toBe(false);expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls.some(call=>String(call[1]).includes("Native legacy replay preview"))).toBe(false);
 });
 it("a Native damaged credential read retains the account-owner failure copy before local permit admission",async()=>{
  transport([row("entry-native-owner-mismatch-copy","Native owner mismatch writing")]);await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native owner mismatch edited words"));await secureStore.setItem("@mindpattern/user_id","d".repeat(32));const restoredCell=await storage.getItem("@mindpattern/user_id");await secureStore.setItem("@mindpattern/user_id",USER);const read=storage.getItem;let damaged=true;vi.spyOn(storage,"getItem").mockImplementation(async key=>{if(damaged&&key==="@mindpattern/user_id"){damaged=false;return restoredCell;}return read(key);});(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Save changes");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).toBe("Session damaged");
 });
 it("a Native month version-store completion retired by reload cannot replace the fresh visible journal",async()=>{
  const current=row("entry-native-month-final-current","Current Native final month writing"),older=row("entry-native-month-final-old","Retired Native final month writing","2026-09-03"),write=storage.setItem;let armed=false,entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.spyOn(storage,"setItem").mockImplementation(async(key,value)=>{await write(key,value);if(armed&&key===accountStorageKey.entryVersions(USER)){armed=false;entered=true;await held;}});vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,new URL(url).searchParams.has("since")?[older]:[current],{"X-Entries-Revision":"1"}));await mount();armed=true;await press("Previous month");expect(entered).toBe(true);await refresh();expect(text()).toContain("Current Native final month writing");release();await flush();expect(text()).toContain("Current Native final month writing");expect(text()).not.toContain("Retired Native final month writing");
 });
 it("a Native list refocus after leaving detail keeps hardware back with its navigator",async()=>{
  transport([row("entry-native-list-refocus","Native list refocus writing")]);const nav=navigation();await mount(nav);await press("Entry from Monday, October 5, 2026");await press("Back to history");await nav.focus();expect(emitBackPress()).toBe(false);await nav.blur();await nav.focus();expect(emitBackPress()).toBe(false);
 });
 it("a Native conflict choice retained after route unmount cannot overwrite the other device's saved writing",async()=>{
  const original=row("entry-native-route-conflict","Our Native earlier words"),theirs=row("entry-native-route-conflict","Their Native accepted words",DAY,2);let first=true,stored="Their Native accepted words";vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){if(first){first=false;return nativeResponse(url,{detail:"changed",code:"version_conflict"},{},409);}const body=JSON.parse(init.body as string);stored=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,body.content_version).text;return nativeResponse(url,{});}return nativeResponse(url,new URL(url).pathname.endsWith("/entries/entry-native-route-conflict")?theirs:[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Our Native pending conflict words"));await press("Save changes");const choices=(Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[2]as Array<{text:string;onPress?:()=>void}>,retained=choices.find(choice=>choice.text==="Overwrite with mine")!.onPress!;await act(async()=>{root!.unmount();root=undefined;});await flush();await act(async()=>retained());await flush();expect(stored).toBe("Their Native accepted words");
 });
 it("a Native route can blur then unmount its detail without a removed back subscription error",async()=>{
  transport([row("entry-native-blur-unmount","Native focused detail writing")]);const nav=navigation();await mount(nav);await press("Entry from Monday, October 5, 2026");await nav.blur();expect(emitBackPress()).toBe(false);await act(async()=>{root!.unmount();root=undefined;});expect(emitBackPress()).toBe(false);expect(nativeAsyncErrors).toEqual([]);
 });
 it("a Native empty page preserves a finite version-store outage for the next authenticated page",async()=>{
  const id="entry-native-finite-mark-read",old=row(id,"Native writing during first storage outage",DAY,1);await storage.setItem(accountStorageKey.entryVersions(USER),encrypt(KEY,Buffer.from(JSON.stringify({[id]:2})),buildAad("entry-versions",USER)).toString("base64"));runTestControl(resetEntryVersionMirrors);let empty=true,unavailable=true;const read=storage.getItem;vi.spyOn(storage,"getItem").mockImplementation(async key=>{if(key===accountStorageKey.entryVersions(USER)&&unavailable){unavailable=false;throw new Error("Native version storage temporarily unavailable");}return read(key);});vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,empty?[]:[old],{"X-Entries-Revision":"1"}));await mount();expect(text()).toContain("No entries yet.");empty=false;await refresh();expect(text()).toContain("Native writing during first storage outage");
 });
 it("a Native malformed date is normalized in the accepted edit rather than copied as a nonstring date",async()=>{
  const original={...row("entry-native-malformed-row-date","Native malformed date writing"),entry_date:42};original.blob=encrypt(KEY,Buffer.from(JSON.stringify({v:2,text:"Native malformed date writing",created_at:55,sentiment:null})),buildAad("entry",USER,original.client_entry_id,"1")).toString("base64");let saved:Record<string,unknown>|undefined;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){const body=JSON.parse(init.body as string);saved=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,body.content_version)as unknown as Record<string,unknown>;return nativeResponse(url,{});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();const entry=root!.root.findAllByType(TouchableOpacity).find(node=>String(node.props.accessibilityLabel??"").startsWith("Entry from "))!;await act(async()=>entry.props.onPress());await flush();await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native normalized malformed date"));await press("Save changes");expect(saved?.created_at).toBe("");
 });
 it("Native complete-history search omits a continuation qualifier and deletion clears a remaining same-day mood badge",async()=>{
  await recordMood(KEY,USER,DAY,-1);const first=row("entry-native-same-day-first","Native same-day first writing"),second=row("entry-native-same-day-second","Native same-day second writing");let rows=[first,second];vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="DELETE"){rows=rows.filter(item=>!new URL(url).pathname.endsWith(item.client_entry_id));return nativeResponse(url,{});}return nativeResponse(url,rows,{"X-Entries-Revision":"1"});});await mount();await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.onChangeText("Native same-day"));expect(text()).toContain("2 entries match");expect(text()).not.toContain("loaded history only");expect(filterSummaryText()).toBe("2 entries match · search");const entry=root!.root.findAllByType(TouchableOpacity).find(node=>node.props.accessibilityLabel==="Entry from Monday, October 5, 2026")!;await act(async()=>entry.props.onPress());await flush();await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");expect(text()).toContain("Native same-day second writing");expect(root!.root.findAll(node=>node.props.accessibilityLabel==="Mood: Heavy")).toEqual([]);
 });
 it("an old Native failed deletion cannot show its failure alert after replacement login",async()=>{
  const original=row("entry-native-delete-failure-retired","Native old failed deletion");let entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="DELETE"){entered=true;await held;throw new TypeError("Old Native delete radio failure");}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");expect(entered).toBe(true);await act(async()=>{root!.unmount();root=undefined;});await api.setSession("replacement Native failed-delete bearer",USER,"native-history");vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.from(KEY)},USER);(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();release();await flush();expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);
 });
 it("Native row reconciliation removes exactly the deleted first row and retains each remaining writing once",async()=>{
  let records=[row("entry-native-key-first","Native first stable writing"),row("entry-native-key-second","Native second stable writing","2026-10-04"),row("entry-native-key-third","Native third stable writing","2026-10-03")];vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="DELETE"){records=records.filter(record=>!new URL(url).pathname.endsWith(record.client_entry_id));return nativeResponse(url,{});}return nativeResponse(url,records,{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");expect(text()).not.toContain("Native first stable writing");expect(text().match(/Native second stable writing/g)).toHaveLength(1);expect(text().match(/Native third stable writing/g)).toHaveLength(1);records.reverse();await refresh();expect(text()).not.toContain("Native first stable writing");expect(text().match(/Native second stable writing/g)).toHaveLength(1);expect(text().match(/Native third stable writing/g)).toHaveLength(1);
  // A still-visible native confirmation belongs to the session that opened it.
  // Replace that session for the SAME owner: the key remains available, but
  // the old dialog must not ask for a new destructive confirmation.
  await press("Entry from Sunday, October 4, 2026");
  await press("Delete this entry");
  expect((vi.mocked(Alert.alert).mock.lastCall?.[2] as Array<{text:string}> | undefined)?.map(choice=>choice.text)).toEqual(["Cancel","Delete"]);
  try {
    await api.setSession("replacement same-owner Native confirmation bearer",USER,"native-history");
    await chooseAlert("Delete");
    expect((vi.mocked(Alert.alert).mock.lastCall?.[2] as Array<{text:string}> | undefined)?.some(choice=>choice.text==="Delete permanently"),"A retired Native delete confirmation must not open a final confirmation").toBe(false);
    expect(text()).toContain("Native second stable writing");
  } finally {
    const visibleChoices=vi.mocked(Alert.alert).mock.lastCall?.[2] as Array<{text:string}> | undefined;
    if(visibleChoices?.some(choice=>choice.text==="Cancel"))await chooseAlert("Cancel");
    await flush();
  }

  // Completion of the accepted server delete does not authorize a retired
  // screen to start a fresh native credential read for local hygiene.
  const originalDelete=api.deleteEntry,physicalRead=storage.getItem;
  const deleteObservers:Promise<void>[]=[],nativeReads:Promise<string|null>[]=[];
  let committedDelete=false,retiredAfterDelete=false,retiredIdentityReads=0;
  const nativeRead=vi.spyOn(storage,"getItem").mockImplementation(slot=>{
    if(retiredAfterDelete&&slot==="@mindpattern/user_id")retiredIdentityReads++;
    const original=physicalRead(slot);nativeReads.push(original);return original;
  });
  const deleteCompletion=vi.spyOn(api,"deleteEntry").mockImplementation(id=>{
    const original=originalDelete(id);
    const observer=original.then(()=>{
      committedDelete=true;
      // A synchronous public renderer unmount closes its actual passive
      // cleanups before this original client Promise resumes runDelete.
      act(()=>{root!.unmount();root=undefined;});
      retiredAfterDelete=true;
    });
    deleteObservers.push(observer);void observer.catch(()=>{});return original;
  });
  try{
    await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");
    await vi.waitFor(()=>expect(committedDelete).toBe(true));
    const observed=await Promise.allSettled(deleteObservers);
    const observerFault=observed.find(result=>result.status==="rejected");
    if(observerFault?.status==="rejected")throw observerFault.reason;
    let drained=0;
    await act(async()=>{
      while(drained<nativeReads.length){
        const pending=nativeReads.slice(drained);drained=nativeReads.length;
        const settled=await Promise.allSettled(pending),fault=settled.find(result=>result.status==="rejected");
        if(fault?.status==="rejected")throw fault.reason;
      }
    });
    await flush();
    expect(retiredIdentityReads,"a retired committed DELETE must not admit a new native account-identity read").toBe(0);
    nativeRead.mockRestore();
    expect(vault.ownerUserId()).toBe(USER);expect(vault.isUnlocked()).toBe(true);
    expect(await api.getUserId()).toBe(USER);
  }finally{
    try{if(root)await act(async()=>{root!.unmount();root=undefined;});}
    finally{
      await Promise.allSettled(deleteObservers);
      let drained=0;
      while(drained<nativeReads.length){const pending=nativeReads.slice(drained);drained=nativeReads.length;await Promise.allSettled(pending);}
      await flush();deleteCompletion.mockRestore();nativeRead.mockRestore();
    }
  }


  // A mounted exported History may retain its current detail while locked.
  // Successful server deletion must survive an unreadable hygiene owner.
  await act(async()=>{root?.unmount();root=undefined;});
  const lockedWriting="Native already-locked deleted writing";
  const lockedRow=row("entry-native-already-locked-delete",lockedWriting);
  let deleted=false,ownerReadFault=false;
  const readLockedOwner=storage.getItem;
  const lockedOwnerRead=vi.spyOn(storage,"getItem").mockImplementation(async key=>{
   if(ownerReadFault&&key==="@mindpattern/user_id"){
    ownerReadFault=false;
    throw new Error("Native account-id storage temporarily unavailable");
   }
   return readLockedOwner(key);
  });
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{
   if(init.method==="DELETE"){
    deleted=true;ownerReadFault=true;
    return nativeResponse(url,{});
   }
   return nativeResponse(url,deleted?[]:[lockedRow],{"X-Entries-Revision":"1"});
  });
  try{
   await mount();await press("Entry from Monday, October 5, 2026");
   await act(async()=>vault.lock());await flush();
   vi.mocked(Alert.alert).mockClear();
   await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");
   expect(deleted).toBe(true);
   expect(text()).not.toContain(lockedWriting);
  }finally{
   await flush();lockedOwnerRead.mockRestore();
  }
 });
 it("a retired Native voice translation preserves a finite crypto refusal for the replacement edit",async()=>{
  const original=row("entry-native-encryption-admission","Native earlier voice words");original.blob=encrypt(KEY,Buffer.from(JSON.stringify({v:3,text:"Native earlier voice words",created_at:DAY,input_mode:"voice",transcript_lang:"en",english_text:"Native earlier English"})),buildAad("entry",USER,original.client_entry_id,"1")).toString("base64");let entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(new URL(url).pathname.endsWith("/audio/translations")){const result=nativeResponse(url,{english_text:"Native replacement English"}),read=result.json.bind(result);result.json=async()=>{const body=await read();entered=true;await held;return body;};return result;}if(init.method==="PUT")return nativeResponse(url,{});return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native retired voice words"));await press("Save changes");expect(entered).toBe(true);await act(async()=>{root!.unmount();root=undefined;});await api.setSession("replacement Native crypto bearer",USER,"native-history");vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.from(KEY)},USER);await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native replacement edited words"));const cipher=engine.createCipheriv.bind(engine);let refusal=true;vi.spyOn(engine,"createCipheriv").mockImplementation((...args)=>{if(refusal){refusal=false;throw new Error("Native encryption provider temporarily unavailable");}return cipher(...args);});release();await flush();(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Save changes");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).toContain("Native encryption provider temporarily unavailable");expect(root!.root.findAllByType(TextInput).some(node=>node.props.accessibilityLabel==="Edit entry")).toBe(true);
 });
 it("Native whitespace search preserves the older-page action and leaves the empty filter summary hidden",async()=>{
  vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,[row("entry-native-blank-search","Native blank search writing")],{"X-Entries-Revision":"1","X-Next-Offset":"1"}));await mount();await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.onChangeText(" \t\n "));expect(root!.root.findAllByType(TouchableOpacity).some(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")).toBe(true);expect(text()).not.toContain("entry match");expect(text()).not.toContain(" · search");await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText(" \tNative blank search writing\n "));(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Cancel");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);expect(text()).toContain("Native blank search writing");
 });
 it("a Native older-page refusal preserves loaded writing and uses its honest failure dialog",async()=>{
  const original=row("entry-native-older-refused","Native retained older writing");vi.stubGlobal("fetch",async(url:string)=>new URL(url).searchParams.get("offset")==="1"?nativeResponse(url,{detail:"Native account policy refuses this older page"},{},403):nativeResponse(url,[original],{"X-Entries-Revision":"1","X-Next-Offset":"1"}));await mount();(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Load older encrypted journal entries");expect(text()).toContain("Native retained older writing");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[0]).toBe("Could not load older entries");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).toBe("The server refused that request.");
 });
 it("a Native missing edit credential keeps the account-damaged dialog title",async()=>{
  transport([row("entry-native-edit-missing-owner","Native missing edit credential")]);await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native edited credential words"));const read=storage.getItem;let missing=true;vi.spyOn(storage,"getItem").mockImplementation(async key=>{if(missing&&key==="@mindpattern/user_id"){missing=false;return null;}return read(key);});(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Save changes");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[0]).toBe("Session damaged");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).toContain("Account id missing");
 });
 it("a retired Native deletion credential read cannot erase the replacement login's authenticated version mark",async()=>{
  const id="entry-native-retired-delete-mark",original=row(id,"Old Native deleted writing"),fresh=row(id,"Fresh Native replacement writing",DAY,2),rollback=row(id,"Replayed Native replacement writing",DAY,1);let phase=0,armed=false,entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve),read=storage.getItem;vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(armed&&key==="@mindpattern/user_id"){armed=false;entered=true;await held;}return value;});vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="DELETE"){armed=true;return nativeResponse(url,{});}return nativeResponse(url,[phase===0?original:phase===1?fresh:rollback],{"X-Entries-Revision":String(phase+1)});});await mount();await press("Entry from Monday, October 5, 2026");await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");expect(entered).toBe(true);await act(async()=>{root!.unmount();root=undefined;});await api.setSession("replacement Native version bearer",USER,"native-history");vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.from(KEY)},USER);phase=1;await mount();expect(text()).toContain("Fresh Native replacement writing");release();await flush();phase=2;await refresh();expect(text()).not.toContain("Replayed Native replacement writing");expect(text()).toContain("Sign out");
 });
 it("the Native calendar crosses January year0100 into December0099 without requesting a different century",async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date("0100-01-01T12:00:00Z"));const current=row("entry-native-century-boundary","Native year0100 writing","0100-01-01");vi.stubGlobal("fetch",async(url:string)=>{const query=new URL(url).searchParams;if(query.has("since")){if(query.get("since")!=="0099-12-01"||query.get("until")!=="0100-01-01")return nativeResponse(url,{detail:"Native date window is outside the selected calendar month"},{},400);return nativeResponse(url,[],{"X-Entries-Revision":"1"});}return nativeResponse(url,[current],{"X-Entries-Revision":"1"});});await mount();await press("Previous month");expect(text()).toContain("December 99");expect(text()).toContain("No entries in that month.");expect(text()).not.toContain("Could not load that month");
 });
 it.each(["initial reload","older page","calendar window"]as const)("a retired Native %s credential read preserves a finite radio failure for the next live operation",async producer=>{
  const current=row("entry-native-head-reservation","Fresh Native reserved writing");let initial=true,outage=false;vi.stubGlobal("fetch",async(url:string)=>{if(outage){outage=false;throw new TypeError("Native radio temporarily unavailable");}const query=new URL(url).searchParams;if(query.has("since"))return nativeResponse(url,[row("entry-native-reserved-month","Reserved Native month writing","2026-09-03")],{"X-Entries-Revision":"1"});const headers={"X-Entries-Revision":"1",...(initial&&producer==="older page"?{"X-Next-Offset":"1"}:{})};initial=false;return nativeResponse(url,[current],headers);});await mount();const read=storage.getItem;let armed=true,entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(armed&&key==="@mindpattern/user_id"){armed=false;entered=true;await held;}return value;});if(producer==="initial reload")await refresh();else if(producer==="older page")await press("Load older encrypted journal entries");else await press("Previous month");expect(entered).toBe(true);await refresh();expect(text()).toContain("Fresh Native reserved writing");outage=true;release();await flush();if(producer==="calendar window"){await press("Previous month");expect(text()).toContain("Could not load that month — check your connection and try again.");}else{await refresh();expect(text()).not.toContain("Fresh Native reserved writing");}
 });
 it("a missing Native playback credential preserves a finite attachment failure for the next valid tap",async()=>{
  const original=Object.assign(row("entry-native-missing-playback-owner","Native playback credential writing"),{audio:{attachment_id:"att-native-owner",expires_at:"2027-10-29T00:00:00Z"}}),players:Array<{playing:boolean;uri:string}>=[];vi.mocked(createAudioPlayer).mockImplementation(((source:{uri:string})=>{const state={playing:false,uri:source.uri};players.push(state);return{play(){state.playing=true;},release(){state.playing=false;}};})as unknown as typeof createAudioPlayer);let unavailable=true;vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).pathname.includes("/audio/attachments/")){if(unavailable){unavailable=false;return nativeResponse(url,{detail:"Native attachment temporarily unavailable"},{},503);}return nativeResponse(url,{blob:encryptAudio({dataKey:KEY},USER,original.client_entry_id,Buffer.from("Native credential recording")).blobB64,mime_type:"audio/m4a",duration_seconds:4});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();const read=storage.getItem;let missing=true;vi.spyOn(storage,"getItem").mockImplementation(async key=>{if(missing&&key==="@mindpattern/user_id"){missing=false;return null;}return read(key);});await press("Play recording");await press("Play recording");expect(players.some(player=>player.playing)).toBe(false);await press("Play recording");expect(players.some(player=>player.playing)).toBe(true);expect(files.__hasFile(players.find(player=>player.playing)!.uri)).toBe(true);
 });
 it("the first Native history commit exposes no older-page action before its page receipt",async()=>{
  transport([row("entry-native-first-page-action","Native page receipt writing")]);let first:string[]|undefined;function NativeCommit(){React.useLayoutEffect(()=>{first=root!.root.findAllByType(TouchableOpacity).map(node=>node.props.accessibilityLabel);},[]);return <HistoryScreen navigation={{navigate:()=>undefined}}/>;}await act(async()=>{root=ReactTestRenderer.create(<NativeCommit/>);});expect(first).toBeDefined();expect(first).not.toContain("Load older encrypted journal entries");await flush();
 });
 it("a Native accepted nonvoice conflict updates one row and preserves its nonvoice schema on the next edit",async()=>{
  const original=row("entry-native-kept-text","Our Native text"),companion=row("entry-native-companion","Untouched Native companion","2026-10-04"),theirs=row("entry-native-kept-text","Their Native text",DAY,3);let first=true,saved:Record<string,unknown>|undefined;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){if(first){first=false;return nativeResponse(url,{detail:"changed",code:"version_conflict"},{},409);}const body=JSON.parse(init.body as string);saved=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,body.content_version)as unknown as Record<string,unknown>;return nativeResponse(url,{});}return nativeResponse(url,new URL(url).pathname.endsWith("/entries/entry-native-kept-text")?theirs:[original,companion],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Our first Native attempt"));await press("Save changes");await chooseAlert("Keep theirs");await press("Back to history");expect(root!.root.findByType(FlatList).props.data.map((entry:{text:string})=>entry.text)).toEqual(["Their Native text","Untouched Native companion"]);await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Our later Native words"));await press("Save changes");expect(saved?.text).toBe("Our later Native words");expect(saved).not.toHaveProperty("input_mode");
 });
 it("Native no-match guidance retains readable muted centered text",async()=>{
  transport([row("entry-native-empty-style","Native filtered styling writing")]);await mount();await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.onChangeText("absent"));const guidance=root!.root.findAllByType(Text).find(node=>node.props.children==="Nothing matches that search.")!;expect(guidance.props.style).toMatchObject({fontSize:13,textAlign:"center"});expect(guidance.props.style.color).toMatch(/^#[0-9a-f]{6}$/i);
 });
 it("a Native edit's retired credential read cannot publish its old outer failure alert",async()=>{
  transport([row("entry-native-retired-edit-owner","Native retained edit writing")]);await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native retired edit words"));const read=storage.getItem;let armed=true,entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(armed&&key==="@mindpattern/user_id"){armed=false;entered=true;await held;}return value;});await press("Save changes");expect(entered).toBe(true);await act(async()=>{root!.unmount();root=undefined;});const other="d".repeat(32);await api.setSession("replacement Native edit owner",other,"replacement-owner");vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.alloc(32,11)},other);(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();release();await flush();expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);
 });
 it.each(["initial reload","older page"]as const)("a retired Native %s failure cannot erase fresh history or show its old alert",async producer=>{
  const current=row("entry-native-retired-http","Fresh Native HTTP writing");let initial=true,armed=false,entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.stubGlobal("fetch",async(url:string)=>{const old=armed&&new URL(url).searchParams.get("offset")===(producer==="older page"?"1":"0");if(old){armed=false;entered=true;await held;throw new TypeError("Retired Native radio unavailable");}const headers={"X-Entries-Revision":"1",...(initial&&producer==="older page"?{"X-Next-Offset":"1"}:{})};initial=false;return nativeResponse(url,[current],headers);});await mount();armed=true;if(producer==="initial reload")await refresh();else await press("Load older encrypted journal entries");expect(entered).toBe(true);await refresh();expect(text()).toContain("Fresh Native HTTP writing");(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();release();await flush();expect(text()).toContain("Fresh Native HTTP writing");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);
 });
 it.each(["successful old read","failed old read"]as const)("a retired Native mood completion keeps the replacement badge after %s",async outcome=>{
  await recordMood(KEY,USER,DAY,-1);transport([row("entry-native-retired-mood-badge","Native mood badge writing")]);await mount();expect(root!.root.findAll(node=>node.props.accessibilityLabel==="Mood: Heavy").length).toBeGreaterThan(0);await recordMood(KEY,USER,DAY,1);const read=storage.getItem;let reads=0,entered=false,currentEntered=false,release!:()=>void,releaseCurrent!:()=>void;const held=new Promise<void>(resolve=>release=resolve),currentHeld=new Promise<void>(resolve=>releaseCurrent=resolve);vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(key===accountStorageKey.moodLog(USER)){const n=++reads;if(n===1){entered=true;await held;if(outcome==="failed old read")throw new TypeError("Retired Native mood storage unavailable");}else if(n===2){currentEntered=true;await currentHeld;}}return value;});await refresh();expect(entered).toBe(true);await refresh();release();await flush();expect(currentEntered).toBe(true);expect(root!.root.findAll(node=>node.props.accessibilityLabel==="Mood: Heavy").length).toBeGreaterThan(0);expect(root!.root.findAll(node=>node.props.accessibilityLabel==="Mood: Light")).toEqual([]);releaseCurrent();await flush();expect(root!.root.findAll(node=>node.props.accessibilityLabel==="Mood: Light").length).toBeGreaterThan(0);
 });
 it("Native snapshot conflict hides the obsolete unreadable count while page one is pending",async()=>{
  const valid=row("entry-native-reset-unreadable","Native current reset writing"),bad={...row("entry-native-reset-bad","Native unreadable reset writing"),blob:"Native invalid ciphertext"};let calls=0,entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).searchParams.get("offset")==="2")return nativeResponse(url,{detail:"changed",code:"entries_revision_conflict"},{},409);if(++calls===1)return nativeResponse(url,[valid,bad],{"X-Entries-Revision":"1","X-Next-Offset":"2"});entered=true;await held;return nativeResponse(url,[valid],{"X-Entries-Revision":"2"});});await mount();expect(text()).toContain("1 entry couldn't be read on this device.");await press("Load older encrypted journal entries");expect(entered).toBe(true);expect(text()).not.toContain("1 entry couldn't be read on this device.");release();await flush();expect(text()).toContain("Native current reset writing");
 });
 it.each(["initial reload","older page","calendar window"]as const)("a retired Native %s cannot advance the replacement snapshot's durable version mark",async producer=>{
  const id="entry-native-snapshot-mark",current=row(id,"Current Native snapshot writing",DAY,2),retired=row(id,"Retired Native higher generation",DAY,3);let initial=true,armed=false,entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.stubGlobal("fetch",async(url:string)=>{const query=new URL(url).searchParams,old=armed&&((producer==="initial reload"&&!query.has("since")&&query.get("offset")==="0")||(producer==="older page"&&query.get("offset")==="1")||(producer==="calendar window"&&query.has("since")));if(old){armed=false;const result=nativeResponse(url,[retired],{"X-Entries-Revision":"1"}),read=result.json.bind(result);result.json=async()=>{const body=await read();entered=true;await held;return body;};return result;}const headers={"X-Entries-Revision":"1",...(initial&&producer==="older page"?{"X-Next-Offset":"1"}:{})};initial=false;return nativeResponse(url,[current],headers);});await mount();armed=true;if(producer==="initial reload")await refresh();else if(producer==="older page")await press("Load older encrypted journal entries");else await press("Previous month");expect(entered).toBe(true);await refresh();expect(text()).toContain("Current Native snapshot writing");release();await flush();await refresh();expect(text()).toContain("Current Native snapshot writing");expect(text()).not.toContain("Retired Native higher generation");expect(text()).not.toContain("Sign out and sign back in");
 });
 it("an old Native deletion mood read cannot erase a replacement key's physical mood day",async()=>{
  const original=row("entry-native-retired-mood-read","Native deleted mood writing"),remove=storage.removeItem,read=storage.getItem;let armed=false,entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.spyOn(storage,"removeItem").mockImplementation(async key=>{await remove(key);if(key===accountStorageKey.entryVersions(USER))armed=true;});vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(armed&&key==="@mindpattern/user_id"){armed=false;entered=true;await held;}return value;});vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>nativeResponse(url,init.method==="DELETE"?{}:[original],{"X-Entries-Revision":"1"}));await mount();await press("Entry from Monday, October 5, 2026");await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");expect(entered).toBe(true);await act(async()=>{root!.unmount();root=undefined;});const replacement=Buffer.alloc(32,11);await api.setSession("replacement same-account Native bearer",USER,"native-history");vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.from(replacement)},USER);await recordMood(replacement,USER,DAY,0.75);release();await flush();expect(await recentMoods(replacement,USER,30)).toContainEqual({date:DAY,value:0.75});
 });
 it("a Native conflict lookup retired by account replacement cannot publish an old edit alert",async()=>{
  const original=row("entry-native-retired-conflict","Old Native conflict writing"),theirs=row("entry-native-retired-conflict","Their old Native writing",DAY,2);let entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT")return nativeResponse(url,{detail:"changed",code:"version_conflict"},{},409);if(new URL(url).pathname.endsWith("/entries/entry-native-retired-conflict")){const result=nativeResponse(url,theirs),read=result.json.bind(result);result.json=async()=>{const body=await read();entered=true;await held;return body;};return result;}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Our old Native writing"));await press("Save changes");expect(entered).toBe(true);await act(async()=>{root!.unmount();root=undefined;});const other="d".repeat(32);await api.setSession("replacement Native conflict bearer",other,"replacement-conflict");vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.alloc(32,11)},other);(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();release();await flush();expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);expect(vault.ownerUserId()).toBe(other);
 });
 it("Native search and calendar selections reset a previously expanded visible journal window",async()=>{
  transport(Array.from({length:100},(_,index)=>row(`entry-native-window-${index}`,`Native window writing ${index}`)));await mount();expect(root!.root.findByType(FlatList).props.data).toHaveLength(50);await press("Show older entries (50 more)");expect(root!.root.findByType(FlatList).props.data).toHaveLength(100);
  await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.onChangeText("Native window"));expect(root!.root.findByType(FlatList).props.data).toHaveLength(50);await press("Show older entries (50 more)");expect(root!.root.findByType(FlatList).props.data).toHaveLength(100);await press("October 5, 2026, journaled");expect(root!.root.findByType(FlatList).props.data).toHaveLength(50);
 });
 it.each(["pending reload","revision conflict"]as const)("Native no-match guidance stays hidden during %s",async outcome=>{
  let initial=true,release!:()=>void,entered=false;const held=new Promise<void>(resolve=>release=resolve);vi.stubGlobal("fetch",async(url:string)=>{if(initial){initial=false;return nativeResponse(url,[row("entry-native-filter-error","Native filter error writing")],{"X-Entries-Revision":"1"});}entered=true;if(outcome==="pending reload"){await held;return nativeResponse(url,[row("entry-native-filter-error","Native filter error writing")],{"X-Entries-Revision":"2"});}return nativeResponse(url,{detail:"Native collection changed",code:"entries_revision_conflict"},{},409);});await mount();await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.onChangeText("absent"));expect(text()).toContain("Nothing matches that search.");await refresh();expect(entered).toBe(true);expect(text()).not.toContain("Nothing matches that search.");if(outcome==="revision conflict")expect(text()).toContain("Your journal changed while it was loading.");else{release();await flush();}
 });
 it("Native filter summary keeps search and loaded-history qualifiers only when they apply",async()=>{
  vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,[row("entry-native-summary-qualifiers","Native summary qualifiers")],{"X-Entries-Revision":"1","X-Next-Offset":"1"}));await mount();await press("October 5, 2026, journaled");expect(text()).toContain(" · loaded history only");expect(text()).not.toContain(" · search");expect(filterSummaryText()).toBe("1 entry match · Monday, October 5, 2026 · loaded history only");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.onChangeText("   "));expect(text()).not.toContain(" · search");expect(root!.root.findAllByType(TouchableOpacity).some(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")).toBe(false);
 });
 it("Native unchanged edits compare both values after trimming and skip the discard dialog",async()=>{
  transport([row("entry-native-trim-discard","  Native trim writing  ")]);await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Native trim writing"));(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();await press("Cancel");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);expect(text()).toContain("  Native trim writing  ");
 });
 it("Native dirty-edit dismissal preserves explicit cancel and destructive choices",async()=>{
  transport([row("entry-native-discard-styles","Native saved writing")]);await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Unsaved Native writing"));await press("Cancel");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[2]).toEqual(expect.arrayContaining([expect.objectContaining({text:"Keep editing",style:"cancel"}),expect.objectContaining({text:"Discard changes",style:"destructive"})]));await chooseAlert("Keep editing");expect(root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.value).toBe("Unsaved Native writing");
 });
 it("Native older mixed rows accumulate unreadable guidance without discarding readable rows",async()=>{
  const bad=(id:string)=>({...row(id,"Bad ciphertext writing"),blob:"Native invalid ciphertext"});vi.stubGlobal("fetch",async(url:string)=>new URL(url).searchParams.get("offset")==="2"?nativeResponse(url,[row("entry-native-later-readable","Later readable writing","2026-10-04"),bad("entry-native-later-bad")],{"X-Entries-Revision":"1"}):nativeResponse(url,[row("entry-native-first-readable","First readable writing"),bad("entry-native-first-bad")],{"X-Entries-Revision":"1","X-Next-Offset":"2"}));await mount();expect(text()).toContain("1 entry couldn't be read on this device.");await press("Load older encrypted journal entries");expect(text()).toContain("2 entries couldn't be read on this device.");expect(text()).toContain("First readable writing");expect(text()).toContain("Later readable writing");
 });
 it("Native older rows order primarily by journal day before same-day server arrival",async()=>{
  const initial=row("entry-native-sort-initial","Native initial sorted writing","2026-10-05"),older=row("entry-native-sort-older","Native older sorted writing","2026-10-04"),newer=row("entry-native-sort-newer","Native newer sorted writing","2026-10-06");older.received_at="2026-10-20T12:00:00Z";newer.received_at="2026-10-01T12:00:00Z";vi.stubGlobal("fetch",async(url:string)=>new URL(url).searchParams.get("offset")==="1"?nativeResponse(url,[older,newer],{"X-Entries-Revision":"1"}):nativeResponse(url,[initial],{"X-Entries-Revision":"1","X-Next-Offset":"1"}));await mount();await press("Load older encrypted journal entries");expect(root!.root.findByType(FlatList).props.data.map((entry:{text:string})=>entry.text)).toEqual(["Native newer sorted writing","Native initial sorted writing","Native older sorted writing"]);
 });
 it("Native malformed authenticated creation metadata is normalized before a supported edit receiver",async()=>{
  const original=row("entry-native-created-at","Native creation metadata writing");original.blob=encrypt(KEY,Buffer.from(JSON.stringify({v:1,text:"Native creation metadata writing",created_at:42,sentiment:null})),buildAad("entry",USER,original.client_entry_id,"1")).toString("base64");let saved:Record<string,unknown>|undefined;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){const body=JSON.parse(init.body as string);saved=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,body.content_version)as unknown as Record<string,unknown>;return nativeResponse(url,{});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Corrected native metadata writing"));await press("Save changes");expect(saved?.created_at).toBe(DAY);
 });
 for(const defect of ["non-text plaintext","non-number generation"]as const)it(`the Native conflict receiver refuses ${defect} with honest readable guidance`,async()=>{
  const original=row("entry-native-bad-conflict","Native current writing"),theirs={...row("entry-native-bad-conflict","Their unsupported writing",DAY,3),content_version:defect==="non-number generation"?"3":3};if(defect==="non-text plaintext")theirs.blob=encrypt(KEY,Buffer.from(JSON.stringify({v:1,text:42,created_at:DAY,sentiment:null})),buildAad("entry",USER,original.client_entry_id,"3")).toString("base64");vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>init.method==="PUT"?nativeResponse(url,{detail:"changed",code:"version_conflict"},{},409):nativeResponse(url,new URL(url).pathname.endsWith("/entries/entry-native-bad-conflict")?theirs:[original],{"X-Entries-Revision":"1"}));await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Our retained native writing"));await press("Save changes");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[0]).toBe("Could not update");if(defect==="non-text plaintext")expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).toContain("The saved version could not be verified");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).not.toContain("Their saved version:\n");expect(root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.value).toBe("Our retained native writing");
 });
 it("a Native older-page read with a temporarily missing credential keeps honest sign-in guidance",async()=>{
  let missing=false;const read=storage.getItem;vi.spyOn(storage,"getItem").mockImplementation(async key=>{if(missing&&key==="@mindpattern/user_id"){missing=false;return null;}return read(key);});vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,[row("entry-native-credential","Native credential writing")],{"X-Entries-Revision":"1","X-Next-Offset":"1"}));await mount();missing=true;await press("Load older encrypted journal entries");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).toBe("account id missing — sign in again");expect(text()).toContain("Native credential writing");
 });
 it("a retired Native month credential read cannot append to a newer initial snapshot",async()=>{
  let armed=false,entered=false,release!:()=>void,first=true;const held=new Promise<void>(resolve=>release=resolve),read=storage.getItem;vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(armed&&key==="@mindpattern/user_id"){armed=false;entered=true;await held;}return value;});vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).searchParams.has("since"))return nativeResponse(url,[row("entry-native-retired-month","Retired native month writing","2026-09-03")]);const words=first?"Original native month writing":"Fresh native month writing";first=false;return nativeResponse(url,[row("entry-native-fresh-month",words)],{"X-Entries-Revision":"1"});});await mount();armed=true;await press("Previous month");expect(entered).toBe(true);await refresh();expect(text()).toContain("Fresh native month writing");release();await flush();expect(text()).not.toContain("Retired native month writing");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);
 });
 for(const turns of Array.from({length:12},(_,i)=>i+1))it(`Native scratch completion phase ${turns} cannot restart a recording after vault lock`,async()=>{
  const original=Object.assign(row("entry-native-scratch-gap","Native scratch gap writing"),{audio:{attachment_id:"att-scratch-gap",expires_at:"2027-10-29T00:00:00Z"}}),audio=Buffer.from("Native gap recording"),players:Array<{playing:boolean;uri:string}>=[],scratch:string[]=[],write=files.writeAsStringAsync.getMockImplementation()! as (uri:string,content:string,options?:import("expo-file-system/legacy").WritingOptions)=>Promise<void>;let delivered=false;const deliver=(steps:number)=>{if(steps===0){delivered=true;vault.lock();}else queueMicrotask(()=>deliver(steps-1));};vi.spyOn(files,"writeAsStringAsync").mockImplementation(async(uri:string,content:string,options?:import("expo-file-system/legacy").WritingOptions)=>{scratch.push(uri);await write(uri,content,options);deliver(turns);});vi.mocked(createAudioPlayer).mockImplementation(((source:{uri:string})=>{const state={playing:false,uri:source.uri};players.push(state);return {play(){state.playing=true;},release(){state.playing=false;}};})as unknown as typeof createAudioPlayer);vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,new URL(url).pathname.includes("/audio/attachments/")?{blob:encryptAudio({dataKey:KEY},USER,original.client_entry_id,audio).blobB64,mime_type:"audio/m4a",duration_seconds:4}:[original],{"X-Entries-Revision":"1"}));await mount();await press("Play recording");expect(delivered).toBe(true);expect(players.some(player=>player.playing)).toBe(false);expect(scratch.every(uri=>!files.__hasFile(uri))).toBe(true);
 });
 it("Native same-account reauthentication keeps an active physical recording and its scratch file",async()=>{
  const original=Object.assign(row("entry-native-auth-refresh","Native auth refresh writing"),{audio:{attachment_id:"att-auth-refresh",expires_at:"2027-10-29T00:00:00Z"}}),audio=Buffer.from("Native auth refresh recording"),players:Array<{playing:boolean;uri:string}>=[];vi.mocked(createAudioPlayer).mockImplementation(((source:{uri:string})=>{const state={playing:false,uri:source.uri};players.push(state);return {play(){state.playing=true;},release(){state.playing=false;}};})as unknown as typeof createAudioPlayer);vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,new URL(url).pathname.includes("/audio/attachments/")?{blob:encryptAudio({dataKey:KEY},USER,original.client_entry_id,audio).blobB64,mime_type:"audio/m4a",duration_seconds:4}:[original],{"X-Entries-Revision":"1"}));await mount();await press("Play recording");expect(players[0]!.playing).toBe(true);await act(async()=>vault.adoptAuthKey(Buffer.alloc(32,4)));await flush();expect(players[0]!.playing).toBe(true);expect(files.__hasFile(players[0]!.uri)).toBe(true);
 });
 for(const status of [200,404]as const)it(`a Native ${status} journal deletion removes the physical mood day and returns hardware back to the navigator`,async()=>{
  const original=row("entry-native-delete","Native deleted writing");await recordMood(KEY,USER,DAY,0.75);vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>init.method==="DELETE"?nativeResponse(url,status===404?{detail:"gone"}:{},{},status):nativeResponse(url,[original],{"X-Entries-Revision":"1"}));await mount();await press("Entry from Monday, October 5, 2026");await press("Delete this entry");expect(((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[2]as Array<{text:string;style?:string}>).map(choice=>({text:choice.text,style:choice.style}))).toEqual([{text:"Cancel",style:"cancel"},{text:"Delete",style:"destructive"}]);await chooseAlert("Delete");expect(((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[2]as Array<{text:string;style?:string}>).map(choice=>({text:choice.text,style:choice.style}))).toEqual([{text:"Cancel",style:"cancel"},{text:"Delete permanently",style:"destructive"}]);await chooseAlert("Delete permanently");expect(text()).not.toContain("Native deleted writing");expect(text()).toContain("Entry deleted");await flush();expect(await recentMoods(KEY,USER,30)).not.toContainEqual({date:DAY,value:0.75});expect(emitBackPress()).toBe(false);
 });
 it("Native detail back restores a list that leaves hardware back to its navigator",async()=>{transport([row("entry-native-detail-back","Native retained list writing")]);await mount();await press("Entry from Monday, October 5, 2026");await press("Back to history");expect(text()).toContain("Native retained list writing");expect(emitBackPress()).toBe(false);});
 for(const size of [300,301]as const)it(`a Native conflict dialog flattens whitespace and bounds a ${size}-character preview with the raw count`,async()=>{
  const raw="  "+"B".repeat(150)+" \n\t  "+"C".repeat(size-151)+"  ",flat="B".repeat(150)+" "+"C".repeat(size-151),original=row("entry-preview","Our old words"),theirs=row("entry-preview",raw,DAY,3);
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>init.method==="PUT"?nativeResponse(url,{detail:"changed",code:"version_conflict"},{},409):nativeResponse(url,new URL(url).pathname.endsWith("/entries/entry-preview")?theirs:[original],{"X-Entries-Revision":"1"}));await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Our proposed words"));await press("Save changes");
  const preview=size===300?flat:flat.slice(0,300)+`… (${raw.length} characters total)`;expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).toBe(`Their saved version:\n${preview}\n\nYour version:\nOur proposed words\n\nOverwrite their version with yours?`);const choices=(Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[2]as Array<{text:string;style?:string}>;expect(choices.map(choice=>({text:choice.text,style:choice.style}))).toEqual([{text:"Keep theirs",style:"cancel"},{text:"Overwrite with mine",style:"destructive"}]);await chooseAlert("Keep theirs");expect(text()).toContain(raw);expect(text()).not.toContain("Their saved version");
 });
 it("a Native conflict kept from another device preserves every channel for the next accepted edit",async()=>{
  const original=row("entry-kept-voice","Our old words"),theirs=row("entry-kept-voice","Their voice writing",DAY,3);theirs.blob=encrypt(KEY,Buffer.from(JSON.stringify({v:3,text:"Their voice writing",created_at:"2026-10-03T08:00:00Z",tod:"morning",input_mode:"voice",transcript_lang:"es",english_text:"Their translated words",sentiment:0.75,energy:4,sleep:2,tags:["calm"],future_field:{retained:1}})),buildAad("entry",USER,original.client_entry_id,"3")).toString("base64");let first=true,saved:Record<string,unknown>|undefined;
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(new URL(url).pathname.endsWith("/audio/translations"))return nativeResponse(url,{english_text:"Updated English words"});if(init.method==="PUT"){if(first){first=false;return nativeResponse(url,{detail:"changed",code:"version_conflict"},{},409);}const body=JSON.parse(init.body as string);saved=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,body.content_version)as unknown as Record<string,unknown>;return nativeResponse(url,{});}return nativeResponse(url,new URL(url).pathname.endsWith("/entries/entry-kept-voice")?theirs:[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Our first attempt"));await press("Save changes");await chooseAlert("Keep theirs");expect(text()).toContain("Their voice writing");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Our later words"));await press("Save changes");expect(saved).toMatchObject({v:3,text:"Our later words",created_at:"2026-10-03T08:00:00Z",tod:"morning",input_mode:"voice",transcript_lang:"es",english_text:"Updated English words",sentiment:0.75,energy:4,sleep:2,tags:["calm"],future_field:{retained:1}});
 });
 it("a Native calendar request includes the first day at the oldest loaded boundary",async()=>{
  const original=row("entry-boundary","Oldest month writing","2026-09-01");vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).searchParams.has("since"))throw new TypeError("Native boundary month is unavailable");return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Previous month");expect(text()).toContain("Could not load that month — check your connection and try again.");expect(text()).toContain("Oldest month writing");
 });
 it("Native search and day summary copy states both filters and the loaded-history boundary",async()=>{
  vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,[row("entry-filter-one","Searchable writing"),row("entry-filter-two","Searchable second writing","2026-10-04")],{"X-Entries-Revision":"1","X-Next-Offset":"2"}));await mount();await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.onChangeText("  Searchable  "));await press("October 5, 2026, journaled");expect(text()).toContain("1 entry match");expect(text()).toContain(" · Monday, October 5, 2026");expect(text()).toContain(" · search");expect(text()).toContain(" · loaded history only");const summary=root!.root.findAllByType(Text).find(node=>String(node.props.children.flat?.(Infinity)??node.props.children).includes("entry match"))!;expect(summary).toBeDefined();expect(summary.props.style).toMatchObject({fontSize:12});
 });
 it("a Native short final fifth page removes the current paging control",async()=>{
  const records=Array.from({length:47},(_,i)=>row(`entry-short-${i}`,`Native final page writing ${i}`));
  vi.stubGlobal("fetch",async(url:string)=>{const offset=Number(new URL(url).searchParams.get("offset")??0),page=records.slice(offset,offset+10);return nativeResponse(url,page,{"X-Entries-Revision":"1",...(offset<40?{"X-Next-Offset":String(offset+page.length)}:{})});});
  await mount();for(let i=0;i<4;i++)await press("Load older encrypted journal entries");
  expect(text()).toContain("Native final page writing 46");
  expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);
  expect(root!.root.findAllByType(TouchableOpacity).some(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")).toBe(false);
 });
 it("a mounted Native final page ignores an already queued older-page tap",async()=>{
  const records=Array.from({length:47},(_,i)=>row(`entry-mounted-cap-${i}`,`Native mounted cap writing ${i}`));
  const offsets:number[]=[];
  vi.stubGlobal("fetch",async(url:string)=>{
   const offset=Number(new URL(url).searchParams.get("offset")??0),page=records.slice(offset,offset+10);
   offsets.push(offset);
   return nativeResponse(url,page,{"X-Entries-Revision":"1",...(offset<40?{"X-Next-Offset":String(offset+page.length)}:{})});
  });
  await mount();
  for(let i=0;i<3;i++)await press("Load older encrypted journal entries");
  const queued=root!.root.findAllByType(TouchableOpacity).find(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")!.props.onPress;
  await press("Load older encrypted journal entries");
  expect(offsets).toEqual([0,10,20,30,40]);
  expect(text()).toContain("Native mounted cap writing 46");
  expect(root!.root.findAllByType(TouchableOpacity).some(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")).toBe(false);
  await act(async()=>{void queued();});
  await flush();
  expect(offsets).toEqual([0,10,20,30,40]);
  expect(text()).toContain("Native mounted cap writing 46");
  expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);
 });
 it("native paging stops after five bounded pages and preserves the loaded journal",async()=>{
  const records=Array.from({length:600},(_,i)=>row(`entry-page-${String(i).padStart(3,"0")}`,`Native bounded writing ${i}`,`2026-10-${String(5-i%5).padStart(2,"0")}`));vi.stubGlobal("fetch",async(url:string)=>{const query=new URL(url).searchParams,offset=Number(query.get("offset")??0),limit=Number(query.get("limit")??100);if(limit>100)return nativeResponse(url,{detail:"Native page bound refused"},{},422);return nativeResponse(url,records.slice(offset,offset+limit),{"X-Entries-Revision":"1","X-Next-Offset":String(offset+limit)});});await mount();await press("Show older entries (50 more)");for(let i=0;i<4;i++)await press("Load older encrypted journal entries");expect(text()).toContain("The newest 500 entries are loaded.");expect(root!.root.findAllByType(TouchableOpacity).some(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")).toBe(false);expect(text()).not.toContain("Native bounded writing 500");expect(text()).toContain("The newest 500 entries are loaded.");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);
 });
 it("two retained Native older-page taps keep the pending continuation and its public spinner",async()=>{
  let release!:()=>void,reached=false,older=0;const held=new Promise<void>(resolve=>release=resolve);vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).searchParams.get("offset")==="1"){if(++older>1)return nativeResponse(url,{detail:"Native second continuation refused"},{},503);reached=true;await held;return nativeResponse(url,[row("entry-older-held","Accepted older native writing","2026-10-04")],{"X-Entries-Revision":"1"});}return nativeResponse(url,[row("entry-one","Initial page native writing")],{"X-Entries-Revision":"1","X-Next-Offset":"1"});});await mount();const queued=root!.root.findAllByType(TouchableOpacity).find(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")!.props.onPress;await act(async()=>{queued();queued();});await flush();expect(reached).toBe(true);const pending=root!.root.findAllByType(TouchableOpacity).find(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")!;expect(pending.props.disabled).toBe(true);expect(pending.findAllByType(Text).map(node=>node.props.children).join(" ")).toContain("Loading older entries…");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);release();await flush();expect(text()).toContain("Accepted older native writing");
 });
 it("a new Native page-one request hides the previous paging control",async()=>{
  let pageOne=0,release!:()=>void,reached=false;const held=new Promise<void>(resolve=>release=resolve);
  vi.stubGlobal("fetch",async(url:string)=>{if(++pageOne>1){reached=true;await held;}return nativeResponse(url,[row("entry-current-page",pageOne===1?"Initial page writing":"Fresh page writing")],{"X-Entries-Revision":"1","X-Next-Offset":"1"});});
  await mount();await refresh();expect(reached).toBe(true);
  expect(root!.root.findAllByType(TouchableOpacity).some(node=>node.props.accessibilityLabel==="Load older encrypted journal entries")).toBe(false);
  release();await flush();expect(text()).toContain("Fresh page writing");
 });
 it("a current Native continuation conflict clears filters entered while its request was pending",async()=>{
  let pageOne=0,releaseConflict!:()=>void,releaseRestart!:()=>void,continuationReached=false,restartReached=false;
  const conflictGate=new Promise<void>(resolve=>releaseConflict=resolve),restartGate=new Promise<void>(resolve=>releaseRestart=resolve);
  vi.stubGlobal("fetch",async(url:string)=>{
   if(new URL(url).searchParams.get("offset")==="2"){continuationReached=true;await conflictGate;return nativeResponse(url,{detail:"Native collection changed",code:"collection_changed"},{},409);}
   if(++pageOne>1){restartReached=true;await restartGate;return nativeResponse(url,[row("entry-new-snapshot","Fresh unfiltered native writing","2026-10-04")],{"X-Entries-Revision":"2"});}
   return nativeResponse(url,[row("entry-old-snapshot","Old filtered native writing"),row("entry-bad-old","Bad old native writing","2026-10-03")],{"X-Entries-Revision":"1","X-Next-Offset":"2"});
  });
  try{
  await mount();await press("Load older encrypted journal entries");expect(continuationReached).toBe(true);
  await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.onChangeText("Old filtered"));
  await press("October 5, 2026, journaled");releaseConflict();await flush();expect(restartReached).toBe(true);
  expect(text()).not.toContain("Old filtered native writing");expect(root!.root.findAllByType(ActivityIndicator).length).toBeGreaterThan(0);
  releaseRestart();await flush();expect(text()).toContain("Fresh unfiltered native writing");
  expect(root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Search your entries")!.props.value).toBe("");
  }finally{releaseConflict();releaseRestart();await flush();await new Promise<void>(resolve=>setImmediate(resolve));await flush();}
 });
 it("actual Native malformed version metadata is normalized before the next accepted edit",async()=>{
  const original={...row("entry-wire-version","Legacy native writing"),content_version:"1",blob:encryptEntry({dataKey:KEY},USER,"entry-wire-version","Legacy native writing",DAY,null).blobB64};let accepted:Record<string,unknown>|undefined;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){const body=JSON.parse(init.body as string);expect(body.content_version).toBe(1);accepted=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,1)as unknown as Record<string,unknown>;return nativeResponse(url,{});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Normalized wire generation writing"));await press("Save changes");expect(accepted?.text).toBe("Normalized wire generation writing");
 });
 it("a Native monthly window retains the authenticated existing row and reports partial damage honestly",async()=>{
  const current=row("entry-month-existing","Current verified writing"),same={...row("entry-month-existing","Duplicate stale writing"),entry_date:"2026-09-04"},older={...row("entry-month-older","Older month writing","2026-09-03"),received_at:"2026-10-07T12:00:00Z"},newer={...row("entry-month-newer","Newer month writing","2026-09-04"),received_at:"2026-09-04T12:00:00Z"},damaged={...row("entry-month-bad","Never disclosed damaged writing","2026-09-02"),blob:"AAA="};vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,new URL(url).searchParams.has("since")?[same,older,newer,damaged]:[current],{"X-Entries-Revision":"1"}));await mount();await press("Previous month");expect(text()).toContain("Current verified writing");expect(text()).not.toContain("Duplicate stale writing");expect(text()).toContain("1 entry couldn't be read on this device.");expect(text().indexOf("Newer month writing")).toBeLessThan(text().indexOf("Older month writing"));
 });
 it("the actual Native month request excludes entries outside the selected calendar month",async()=>{
  const records=[row("entry-window-september","Selected September writing","2026-09-04"),row("entry-window-november","Unrequested November writing","2026-11-04")];vi.stubGlobal("fetch",async(url:string)=>{const query=new URL(url).searchParams,since=query.get("since"),until=query.get("until");return nativeResponse(url,since?records.filter(record=>record.entry_date>=since&&record.entry_date<until!):[row("entry-window-october","Current October writing")],{"X-Entries-Revision":"1"});});await mount();await press("Previous month");expect(text()).toContain("Selected September writing");expect(text()).not.toContain("Unrequested November writing");
 });
 it("the actual Native December window ends at January of the next year",async()=>{
  const december=row("entry-window-december","Earlier December writing","2025-12-04");vi.stubGlobal("fetch",async(url:string)=>{const query=new URL(url).searchParams,since=query.get("since"),until=query.get("until");return nativeResponse(url,since?[december].filter(record=>record.entry_date>=since&&record.entry_date<until!):[row("entry-window-october","Current October writing")],{"X-Entries-Revision":"1"});});await mount();for(let i=0;i<10;i++)await press("Previous month");expect(text()).toContain("Earlier December writing");expect(text()).toContain("December 2025");
 });
 it("a Native saved support disclosure retains actionable choices and routes the safety-plan receiver",async()=>{
  const original=row("entry-support","Original native writing");let route="History";vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>init.method==="PUT"?nativeResponse(url,{}):nativeResponse(url,[original],{"X-Entries-Revision":"1"}));await mount({navigate:(next:string)=>{route=next;}});await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText("I want to kill myself"));await press("Save changes");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[2]).toEqual(expect.arrayContaining([expect.objectContaining({text:"Make a safety plan"}),expect.objectContaining({text:"Not now",style:"cancel"})]));await chooseAlert("Make a safety plan");expect(route).toBe("SafetyPlan");
 });
 it("a replaced native playback attempt cannot collide with the old attempt after a stop",async()=>{
  const original=Object.assign(row("entry-play-collision","Playback ownership writing"),{audio:{attachment_id:"att-collision",expires_at:"2027-10-29T00:00:00Z"}});let first=true,reached=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve),players:Array<{uri:string;playing:boolean}>=[];
  vi.mocked(createAudioPlayer).mockImplementation(((source:{uri:string})=>{const state={uri:source.uri,playing:false};players.push(state);return{play(){state.playing=true;},release(){state.playing=false;}};}) as unknown as typeof createAudioPlayer);
  vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).pathname.includes("/audio/attachments/")){if(first){first=false;reached=true;await held;}return nativeResponse(url,{blob:encryptAudio({dataKey:KEY},USER,original.client_entry_id,Buffer.from("owned recording")).blobB64,mime_type:"audio/m4a",duration_seconds:4});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Play recording");expect(reached).toBe(true);await press("Play recording");await press("Play recording");expect(players.filter(player=>player.playing)).toHaveLength(1);const current=players.find(player=>player.playing)!;release();await flush();expect(players.filter(player=>player.playing)).toEqual([current]);expect(files.__hasFile(current.uri)).toBe(true);await press("Stop playback");expect(players.some(player=>player.playing)).toBe(false);expect(files.__hasFile(current.uri)).toBe(false);
 });
 it("an old native playback finally cannot clear a newer pending preparation",async()=>{
  const original=Object.assign(row("entry-play-finally","Playback preparation writing"),{audio:{attachment_id:"att-finally",expires_at:"2027-10-29T00:00:00Z"}});let requests=0,releaseOld!:()=>void,releaseCurrent!:()=>void;const old=new Promise<void>(resolve=>releaseOld=resolve),current=new Promise<void>(resolve=>releaseCurrent=resolve),players:Array<{uri:string;playing:boolean}>=[];
  vi.mocked(createAudioPlayer).mockImplementation(((source:{uri:string})=>{const state={uri:source.uri,playing:false};players.push(state);return{play(){state.playing=true;},release(){state.playing=false;}};}) as unknown as typeof createAudioPlayer);
  vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).pathname.includes("/audio/attachments/")){const n=++requests;if(n===1)await old;else if(n===2)await current;return nativeResponse(url,{blob:encryptAudio({dataKey:KEY},USER,original.client_entry_id,Buffer.from("prepared recording")).blobB64,mime_type:"audio/m4a",duration_seconds:4});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Play recording");await press("Play recording");await press("Play recording");releaseOld();await flush();await press("Play recording");releaseCurrent();await flush();expect(players.some(player=>player.playing)).toBe(false);expect(players.some(player=>files.__hasFile(player.uri))).toBe(false);
 });
 it("a native calendar request retired by reload cannot collide with a newer month request",async()=>{
  let release!:()=>void,reached=false,september=0;const held=new Promise<void>(resolve=>release=resolve);
  vi.stubGlobal("fetch",async(url:string)=>{const since=new URL(url).searchParams.get("since");if(since==="2026-09-01"){if(++september===1){reached=true;await held;return nativeResponse(url,[row("entry-retired-september","Retired September writing","2026-09-03")],{"X-Entries-Revision":"1"});}return nativeResponse(url,[row("entry-current-september","Current September writing","2026-09-04")],{"X-Entries-Revision":"1"});}return nativeResponse(url,[row("entry-current-october","Current October writing")],{"X-Entries-Revision":"1"});});await mount();await press("Previous month");expect(reached).toBe(true);await refresh();await press("Previous month");expect(text()).toContain("Current September writing");release();await flush();expect(text()).toContain("Current September writing");expect(text()).not.toContain("Retired September writing");
 });
 it("a retired Native month failure cannot erase the successful replacement month's loaded marker",async()=>{
  let release!:()=>void,reached=false,september=0;const held=new Promise<void>(resolve=>release=resolve);
  vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).searchParams.get("since")==="2026-09-01"){const n=++september;if(n===1){reached=true;await held;throw new TypeError("Retired Native radio failure");}if(n>2)throw new TypeError("Native monthly radio temporarily unavailable");return nativeResponse(url,[row("entry-current-month","Current month writing","2026-09-04")],{"X-Entries-Revision":"1"});}return nativeResponse(url,[row("entry-current-october","Current October writing")],{"X-Entries-Revision":"1"});});await mount();await press("Previous month");expect(reached).toBe(true);await refresh();await press("Previous month");expect(text()).toContain("Current month writing");release();await flush();await press("Next month");await press("Previous month");expect(text()).toContain("Current month writing");expect(text()).not.toContain("Could not load that month");
 });
 for(const selected of ["playing","other"]as const)it(`native recording deletion preserves physical playback custody when deleting ${selected}`,async()=>{
  const first=Object.assign(row("entry-first-audio","First recorded writing"),{audio:{attachment_id:"att-first",expires_at:"2027-10-29T00:00:00Z"}}),second=Object.assign(row("entry-second-audio","Second recorded writing","2026-10-04"),{audio:{attachment_id:"att-second",expires_at:"2027-10-29T00:00:00Z"}}),records=[first,second],attachments=new Set(["att-first","att-second"]),players:Array<{uri:string;playing:boolean}>=[];
  vi.mocked(createAudioPlayer).mockImplementation(((source:{uri:string})=>{const state={uri:source.uri,playing:false};players.push(state);return{play(){state.playing=true;},release(){state.playing=false;}};}) as unknown as typeof createAudioPlayer);
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{const path=new URL(url).pathname;if(path.includes("/audio/attachments/")){const id=path.split("/").at(-1)!;if(init.method==="DELETE"){attachments.delete(id);return nativeResponse(url,{});}if(!attachments.has(id))return nativeResponse(url,{detail:"deleted"},{},404);const entry=id==="att-first"?first:second;return nativeResponse(url,{blob:encryptAudio({dataKey:KEY},USER,entry.client_entry_id,Buffer.from(id)).blobB64,mime_type:"audio/m4a",duration_seconds:4});}return nativeResponse(url,records,{"X-Entries-Revision":"1"});});await mount();
  const rowButton=(day:string,label:string)=>root!.root.findAllByType(TouchableOpacity).find(node=>node.props.accessibilityLabel===day)!.findAllByType(TouchableOpacity).find(node=>node.props.accessibilityLabel===label)!;
  const firstLabel="Entry from Monday, October 5, 2026",secondLabel="Entry from Sunday, October 4, 2026";
  await act(async()=>{void rowButton(firstLabel,"Play recording").props.onPress();});await flush();const playing=players[0]!;expect(playing.playing).toBe(true);expect(files.__hasFile(playing.uri)).toBe(true);
  await act(async()=>{void rowButton(selected==="playing"?firstLabel:secondLabel,"Delete recording").props.onPress();});await flush();expect(attachments.has(selected==="playing"?"att-first":"att-second")).toBe(false);expect(playing.playing).toBe(selected!=="playing");expect(files.__hasFile(playing.uri)).toBe(selected!=="playing");
  expect(root!.root.findAllByType(TouchableOpacity).find(node=>node.props.accessibilityLabel===(selected==="playing"?firstLabel:secondLabel))!.findAllByType(TouchableOpacity).some(node=>node.props.accessibilityLabel==="Delete recording")).toBe(false);
  if(selected==="other"){await act(async()=>{void rowButton(firstLabel,"Stop playback").props.onPress();});await flush();await act(async()=>{void rowButton(firstLabel,"Play recording").props.onPress();});await flush();expect(players.at(-1)?.playing).toBe(true);}
 });
 it("a native mixed history response retains honest rows while excluding an authenticated rollback",async()=>{
  const id="entry-mixed-replay";let phase=0;vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,phase===0?[row(id,"Latest mixed writing",DAY,2)]:[row(id,"Rejected mixed replay",DAY,1),row("entry-mixed-valid","Honest mixed writing","2026-10-04")],{"X-Entries-Revision":String(phase+1)}));await mount();expect(text()).toContain("Latest mixed writing");phase=1;await refresh();expect(text()).toContain("Honest mixed writing");expect(text()).not.toContain("Rejected mixed replay");expect(text()).toContain("1 entry couldn't be read on this device.");
 });
 it("a native translation failure remains absent from the next accepted voice edit",async()=>{
  const original=row("entry-translation-retry","Texto anterior");original.blob=encrypt(KEY,Buffer.from(JSON.stringify({v:3,text:"Texto anterior",created_at:DAY,input_mode:"voice",transcript_lang:"es",english_text:"Old English",sentiment:null})),buildAad("entry",USER,original.client_entry_id,"1")).toString("base64");let unavailable=true,accepted:Record<string,unknown>|undefined;
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(new URL(url).pathname.endsWith("/audio/translations")){if(unavailable){unavailable=false;throw new TypeError("Native translation radio unavailable");}return nativeResponse(url,{english_text:"A later service translation"});}if(init.method==="PUT"){const body=JSON.parse(init.body as string);accepted=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,body.content_version) as unknown as Record<string,unknown>;return nativeResponse(url,{});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");
  for(const words of ["Primer cambio","Segundo cambio"]){await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(node=>node.props.accessibilityLabel==="Edit entry")!.props.onChangeText(words));await press("Save changes");expect(accepted).toMatchObject({text:words,english_text:null});}
 });
 it("actual Native key allocations owned by playback are erased after completion",async()=>{
  const original=Object.assign(row("entry-key-custody","Native custody writing"),{audio:{attachment_id:"att-custody",expires_at:"2027-10-29T00:00:00Z"}}),audio=Buffer.from("native custody bytes");
  vi.stubGlobal("fetch",async(url:string)=>new URL(url).pathname.includes("/audio/attachments/")?nativeResponse(url,{blob:encryptAudio({dataKey:KEY},USER,original.client_entry_id,audio).blobB64,mime_type:"audio/m4a",duration_seconds:4}):nativeResponse(url,[original],{"X-Entries-Revision":"1"}));await mount();
  const shared=vault.get().dataKey,copies:Buffer[]=[],allocate=Buffer.from;
  vi.spyOn(Buffer,"from").mockImplementation(((input:unknown,...args:unknown[])=>{const output=Reflect.apply(allocate,Buffer,[input,...args]) as Buffer;if(input===shared||copies.includes(input as Buffer))copies.push(output);return output;}) as typeof Buffer.from);
  await press("Play recording");expect(copies.length).toBeGreaterThan(0);expect(copies.every(copy=>copy.every(byte=>byte===0))).toBe(true);expect(shared).toEqual(KEY);
 });
 for(const end of ["second tap","unmount","vault lock","vault replacement"]as const)it(`a held Native recording delivery is cancelled by ${end}`,async()=>{
  const original=Object.assign(row("entry-held-play","Held recording writing"),{audio:{attachment_id:"att-held",expires_at:"2027-10-29T00:00:00Z"}}),audio=Buffer.from("held native recording");let reached=false,release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve),players:Array<{uri:string;playing:boolean}>=[],scratch:string[]=[],write=files.writeAsStringAsync.getMockImplementation()!;
  vi.spyOn(files,"writeAsStringAsync").mockImplementation(async(uri,content)=>{scratch.push(uri);await write(uri,content);});
  vi.mocked(createAudioPlayer).mockImplementation(((source:{uri:string})=>{const state={uri:source.uri,playing:false};players.push(state);return{play(){state.playing=true;},release(){state.playing=false;}};}) as unknown as typeof createAudioPlayer);
  vi.stubGlobal("fetch",async(url:string)=>{if(new URL(url).pathname.includes("/audio/attachments/")){reached=true;await gate;return nativeResponse(url,{blob:encryptAudio({dataKey:KEY},USER,original.client_entry_id,audio).blobB64,mime_type:"audio/m4a",duration_seconds:4});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Play recording");expect(reached).toBe(true);
  if(end==="second tap")await press("Play recording");else if(end==="unmount")await act(async()=>{root!.unmount();root=undefined;});else if(end==="vault lock")await act(async()=>vault.lock());else await act(async()=>vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.from(KEY)},USER));release();await flush();expect(players.some(player=>player.playing)).toBe(false);expect(scratch.some(uri=>files.__hasFile(uri))).toBe(false);
 });
 it("does not dispatch a recording deletion retired while its native player releases the file",async()=>{
  const original={...row("entry-delete-held-recording","Recording with a held cleanup"),audio:{attachment_id:"held-removal",expires_at:"2027-10-29T00:00:00Z"}};
  const deletes:string[]=[];
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{
   if(new URL(url).pathname.includes("/audio/attachments/")){
    if(init.method==="DELETE"){deletes.push(url);return nativeResponse(url,{});}
    return nativeResponse(url,{blob:encryptAudio({dataKey:KEY},USER,original.client_entry_id,Buffer.from("Current recording")).blobB64,mime_type:"audio/m4a",duration_seconds:4});
   }
   return nativeResponse(url,[original],{"X-Entries-Revision":"1"});
  });
  await mount();
  await press("Play recording");
  const source=vi.mocked(createAudioPlayer).mock.lastCall?.[0] as {uri:string}|undefined;
  expect(source?.uri).toBeDefined();
  expect(files.__hasFile(source!.uri)).toBe(true);
  const remove=files.deleteAsync.getMockImplementation()!;
  let entered=false,release!:()=>void;
  const scratchCleanup=new Promise<void>(resolve=>{release=resolve;});
  vi.mocked(files.deleteAsync).mockImplementation(async(uri,options)=>{
   if(uri===source!.uri){entered=true;await scratchCleanup;}
   return remove(uri,options);
  });
  try{
   await press("Delete recording");
   expect(entered).toBe(true);
   await act(async()=>{await api.setSession("a new native history bearer",USER,"native-history");});
   release();
   await flush();
   expect(deletes).toEqual([]);
   expect(files.__hasFile(source!.uri)).toBe(false);
  }finally{
   release();await flush();vi.mocked(files.deleteAsync).mockImplementation(remove);
  }
 });

 it("does not fetch a recording after the pending owner read loses its vault", async () => {
  const original = { ...row("entry-held-owner", "Recording whose account read is pending"), audio: { attachment_id: "held-owner", expires_at: "2027-10-29T00:00:00Z" } };
  let audioRequests = 0;
  vi.stubGlobal("fetch", async (url: string) => {
   if (new URL(url).pathname.includes("/audio/attachments/")) {
    audioRequests++;
    return nativeResponse(url, { blob: encryptAudio({ dataKey: KEY }, USER, original.client_entry_id, Buffer.from("Owned recording")).blobB64, mime_type: "audio/m4a", duration_seconds: 4 });
   }
   return nativeResponse(url, [original], { "X-Entries-Revision": "1" });
  });
  await mount();
  const read = storage.getItem;
  let entered = false, release!: () => void;
  const ownerRead = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(storage, "getItem").mockImplementation(async key => {
   const value = await read(key);
   if (key === "@mindpattern/user_id" && !entered) { entered = true; await ownerRead; }
   return value;
  });
  try {
   await press("Play recording");
   expect(entered).toBe(true);
   await act(async () => vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(KEY) }, USER));
   release();
   await flush();
   expect(audioRequests).toBe(0);
  } finally {
   release();
   await flush();
  }
 });

 it("keeps a still-mounted recording control harmless after the vault locks", async () => {
  const entry = { ...row("entry-locked-control", "Visible writing before lock"), audio: { attachment_id: "locked-control", expires_at: "2027-10-29T00:00:00Z" } };
  let attachmentReads = 0;
  vi.stubGlobal("fetch", async (url: string) => {
   if (new URL(url).pathname.includes("/audio/attachments/")) attachmentReads++;
   return nativeResponse(url, [entry], { "X-Entries-Revision": "1" });
  });
  await mount();
  await act(async () => vault.lock());
  await press("Play recording");
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(attachmentReads).toBe(0);
  expect(nativeAsyncErrors).toEqual([]);
 });

 it("does not publish a retired recording deletion into a freshly loaded vault view", async () => {
  const original = { ...row("entry-held-receipt", "Freshly loaded audio still available"), audio: { attachment_id: "held-receipt", expires_at: "2027-10-29T00:00:00Z" } };
  let started = false, release!: () => void;
  const receipt = new Promise<void>(resolve => { release = resolve; });
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
   if (options.method === "DELETE") { started = true; await receipt; return nativeResponse(url, {}); }
   return nativeResponse(url, [original], { "X-Entries-Revision": "1" });
  });
  const recordingControl = () => root!.root.findAllByType(TouchableOpacity).filter(node => node.props.accessibilityLabel === "Play recording");
  await mount();
  try {
   await press("Delete recording");
   expect(started).toBe(true);
   await act(async () => vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(KEY) }, USER));
   await refresh();
   expect(recordingControl()).toHaveLength(1);
   release();
   await flush();
   expect(recordingControl()).toHaveLength(1);
   expect(text()).toContain("Freshly loaded audio still available");
  } finally {
   release();
   await flush();
  }
 });

 it("releases the native vault and local account listeners when history unmounts", async () => {
  const live = new Set<string>();
  const watchVault = vault.subscribe, watchScope = localWriteScope.subscribeLocalWriteScope;
  const observe = (name: string, subscribe: (listener: () => void) => () => void) => (listener: () => void) => {
   live.add(name);
   const unsubscribe = subscribe(listener);
   return () => { live.delete(name); unsubscribe(); };
  };
  vi.spyOn(vault, "subscribe").mockImplementation(observe("vault", watchVault));
  vi.spyOn(localWriteScope, "subscribeLocalWriteScope").mockImplementation(observe("account", watchScope));
  transport([row("history-listener", "A live history subscription")]);
  await mount();
  expect(live).toEqual(new Set(["vault", "account"]));
  await act(async () => { root!.unmount(); root = undefined; });
  expect(live).toEqual(new Set());
 });

 it("opens entry details and hardware Back without a navigation listener host", async () => {
  transport([row("history-no-host", "History writing with no navigation subscription")]);
  await act(async () => { root = ReactTestRenderer.create(<ErrorBoundary><HistoryScreen navigation={undefined} /></ErrorBoundary>); });
  await flush();
  await press("Entry from Monday, October 5, 2026");
  expect(text()).toContain("History writing with no navigation subscription");
  expect(root!.root.findAllByType(TouchableOpacity).some(node => node.props.accessibilityLabel === "Back to history")).toBe(true);
  await act(async () => { expect(emitBackPress()).toBe(true); });
  expect(root!.root.findAllByType(TouchableOpacity).some(node => node.props.accessibilityLabel === "Entry from Monday, October 5, 2026")).toBe(true);
 });

 it.each([true,false])("publishes the first journal page and its authenticated continuation when next page is %s", async hasNext => {
  const requests: Array<{offset:string|null;revision:string|null}> = [];
  vi.stubGlobal("fetch", async (url: string) => {
   const query = new URL(url).searchParams;
   const offset = query.get("offset");
   requests.push({ offset, revision: query.get("expected_revision") });
   const headers: Record<string,string> = { "X-Entries-Revision": "4" };
   if (hasNext && offset === "0") headers["X-Next-Offset"] = "1";
   return nativeResponse(url, offset === "0" ? [row("first-visible-journal", "First journal writing")] : [row("next-visible-journal", "Second journal writing", "2026-10-04")], headers);
  });
  const more = () => root!.root.findAllByType(TouchableOpacity).filter(node => node.props.accessibilityLabel === "Load older encrypted journal entries");
  await mount();
  expect(text()).toContain("First journal writing");
  expect(more()).toHaveLength(hasNext ? 1 : 0);
  if (hasNext) {
   await press("Load older encrypted journal entries");
   expect(requests).toEqual([{ offset:"0", revision:null },{ offset:"1", revision:"4" }]);
   expect(text()).toContain("Second journal writing");
   expect(more()).toHaveLength(0);
  }
 });

 it("opens an explicit confirmation before removing journal writing", async () => {
  transport([row("delete-confirmation-visible", "This writing still exists before confirmation")]);
  await mount();
  await press("Entry from Monday, October 5, 2026");
  await press("Delete this entry");
  const alert = (Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall;
  expect(alert?.[2]?.map(button => button.text)).toContain("Delete");
  expect(text()).toContain("This writing still exists before confirmation");
 });

 it("keeps a record readable when a reload already removed its recording before the deletion receipt", async () => {
  const entry = row("entry-reload-deleted-recording", "The writing stays after recording cleanup");
  const withRecording = { ...entry, audio: { attachment_id: "deleted-during-reload", expires_at: "2027-10-29T00:00:00Z" } };
  let recordingVisible = true, deleting = false, release!: () => void;
  const receipt = new Promise<void>(resolve => { release = resolve; });
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
   if (options.method === "DELETE") { deleting = true; await receipt; return nativeResponse(url, {}); }
   return nativeResponse(url, [recordingVisible ? withRecording : entry], { "X-Entries-Revision": "1" });
  });
  await act(async () => { root = ReactTestRenderer.create(<ErrorBoundary><HistoryScreen navigation={navigation()} /></ErrorBoundary>); });
  await flush();
  try {
   await press("Delete recording");
   expect(deleting).toBe(true);
   recordingVisible = false;
   await refresh();
   await act(async () => release());
   await flush();
   expect(text()).toContain("The writing stays after recording cleanup");
   expect(root!.root.findAllByType(TouchableOpacity).filter(node => node.props.accessibilityLabel === "Play recording")).toHaveLength(0);
  } finally {
   release();
   await flush();
  }
 });

 it("changes only the chosen journal row when the service repeats a recording descriptor", async () => {
  const audio = { attachment_id: "repeated-audio-descriptor", expires_at: "2027-10-29T00:00:00Z" };
  const rows = [
   { ...row("chosen-recording-row", "Chosen recording row"), audio },
   { ...row("unrelated-recording-row", "Unrelated recording row", "2026-10-04"), audio: { ...audio } },
  ];
  let removals = 0;
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
   if (options.method === "DELETE") { removals++; return nativeResponse(url, {}); }
   return nativeResponse(url, rows, { "X-Entries-Revision": "1" });
  });
  await mount();
  const entry = (label: string) => root!.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === label);
  const chosen = "Entry from Monday, October 5, 2026", unrelated = "Entry from Sunday, October 4, 2026";
  const remove = entry(chosen)?.findAllByType(TouchableOpacity).find(button => button.props.accessibilityLabel === "Delete recording");
  expect(remove).toBeDefined();
  await act(async () => { remove?.props.onPress(); });
  await flush();
  expect(removals).toBe(1);
  const hasRecording = (label: string) => entry(label)?.findAllByType(TouchableOpacity).some(button => button.props.accessibilityLabel === "Play recording");
  expect(hasRecording(chosen)).toBe(false);
  expect(hasRecording(unrelated)).toBe(true);
 });

 for(const choice of ["Keep theirs","Overwrite with mine","dismiss"]as const)it(`native conflict receiver preserves honesty for ${choice}`,async()=>{
  const original=row("entry-conflict","Our old words"),theirs=row("entry-conflict","Their concurrent words",DAY,3);let writes=0,accepted:typeof theirs|undefined;
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{const path=new URL(url).pathname;if(init.method==="PUT"){const body=JSON.parse(init.body as string);if(++writes===1)return nativeResponse(url,{detail:"changed",code:"version_conflict"}, {},409);accepted={...original,blob:body.blob,content_version:body.content_version};return nativeResponse(url,{});}if(path.endsWith("/entries/entry-conflict"))return nativeResponse(url,theirs);return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});
  await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Our proposed words"));await press("Save changes");
  expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).toContain("Their concurrent words");expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[1]).toContain("Our proposed words");
  if(choice==="dismiss"){const options=(Alert.alert as MockedFunction<typeof Alert.alert>).mock.lastCall?.[3] as {cancelable?:boolean;onDismiss?:()=>void};expect(options.cancelable).toBe(true);await act(async()=>options.onDismiss?.());await flush();expect(accepted).toBeUndefined();expect(text()).toContain("Save changes");}
  else{await chooseAlert(choice);if(choice==="Keep theirs"){expect(accepted).toBeUndefined();expect(text()).toContain("Their concurrent words");await press("Back to history");expect(text()).toContain("Their concurrent words");}else{expect(accepted?.content_version).toBe(4);expect(decryptEntry({dataKey:KEY},USER,original.client_entry_id,accepted!.blob,4).text).toBe("Our proposed words");expect(text()).toContain("Our proposed words");}}
 });
 for(const outcome of ["translated","translation offline","untranslated"]as const)it(`native voice edit retains payload and opaque channels when ${outcome}`,async()=>{
  const original=row("entry-voice-edit","Texto anterior");original.blob=encrypt(KEY,Buffer.from(JSON.stringify({v:3,text:"Texto anterior",created_at:DAY,tod:"evening",input_mode:"voice",transcript_lang:"es",english_text:outcome==="untranslated"?null:"Old English",sentiment:0.5,energy:0.2,sleep:3,tags:["work"],future_field:{valid:1}})),buildAad("entry",USER,original.client_entry_id,"1")).toString("base64");let accepted:Record<string,unknown>|undefined;
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(new URL(url).pathname.endsWith("/audio/translations")){if(outcome==="untranslated")throw new Error("unexpected translation consumed a protected provider request");if(outcome==="translation offline")throw new TypeError("Native radio unavailable");const request=JSON.parse(init.body as string);expect(request).toEqual({text:"Texto actualizado",source_lang:"es"});return nativeResponse(url,{english_text:"Updated English"});}if(init.method==="PUT"){const body=JSON.parse(init.body as string);accepted=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,body.content_version) as unknown as Record<string,unknown>;return nativeResponse(url,{});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});
  await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Texto actualizado"));await press("Save changes");expect(accepted).toMatchObject({v:3,text:"Texto actualizado",created_at:DAY,tod:"evening",input_mode:"voice",transcript_lang:"es",english_text:outcome==="translated"?"Updated English":null,sentiment:0.5,energy:0.2,sleep:3,tags:["work"],future_field:{valid:1}});
 });
 it("native authenticated generations reject a replayed row and a legacy-binding downgrade",async()=>{
  let phase=0;const id="entry-rollback",latest=row(id,"Authenticated newest writing",DAY,2),older=row(id,"Replayed older writing",DAY,1),legacy={...row(id,"Legacy binding replay",DAY,3),blob:encryptEntry({dataKey:KEY},USER,id,"Legacy binding replay",DAY,null).blobB64};
  vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,[phase===0?latest:phase===1?older:legacy],{"X-Entries-Revision":String(phase+1)}));
  await mount();expect(text()).toContain("Authenticated newest writing");phase=1;await refresh();expect(text()).not.toContain("Replayed older writing");expect(text()).toContain("Sign out");phase=2;await refresh();expect(text()).not.toContain("Legacy binding replay");expect(text()).toContain("Sign out");
 });
 it("native malformed voice channels are normalized before the accepted edit ciphertext",async()=>{
  const original=row("entry-malformed-channels","Malformed channel writing");original.blob=encrypt(KEY,Buffer.from(JSON.stringify({v:3,text:"Malformed channel writing",created_at:55,tod:3,input_mode:"voice",transcript_lang:42,english_text:77,sentiment:null})),buildAad("entry",USER,original.client_entry_id,"1")).toString("base64");let saved:Record<string,unknown>|undefined;
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){const body=JSON.parse(init.body as string);saved=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,body.content_version) as unknown as Record<string,unknown>;return nativeResponse(url,{});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});
  await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Normalized channel writing"));await press("Save changes");expect(saved).toMatchObject({v:3,text:"Normalized channel writing",created_at:DAY,input_mode:"voice",english_text:null});expect(saved).not.toHaveProperty("tod");expect(saved).not.toHaveProperty("transcript_lang");
 });
 it("native downloaded search and calendar filters show distinct empty results and reset on refresh",async()=>{
  let rows=[row("entry-october","October native writing"),row("entry-september","September native writing","2026-09-30")];vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="DELETE"){rows=rows.filter(item=>!new URL(url).pathname.endsWith(item.client_entry_id));return nativeResponse(url,{});}return nativeResponse(url,rows,{"X-Entries-Revision":"1"});});await mount();
  const search=()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Search your entries")!;
  await act(async()=>search().props.onChangeText("absent writing"));expect(text()).toContain("Nothing matches that search.");expect(text()).not.toContain("October native writing");
  await act(async()=>search().props.onChangeText("   "));await press("October 5, 2026, journaled");expect(text()).toContain("October native writing");expect(text()).not.toContain("September native writing");expect(text()).toContain("Monday, October 5, 2026");await press("Entry from Monday, October 5, 2026");await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");expect(text()).toContain("Nothing matches that day.");await refresh();expect(text()).toContain("September native writing");expect(search().props.value).toBe("");expect(search().props.spellCheck).toBe(false);
 });
 it("a retired native edit cannot publish a support alert in the replacement session",async()=>{
  const original=row("entry-retired-edit","Original native writing");let reached=false,release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve),read=storage.getItem;
  vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(key===accountStorageKey.uiState(USER)){reached=true;await gate;}return value;});
  vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>init.method==="PUT"?nativeResponse(url,{}):nativeResponse(url,[original],{"X-Entries-Revision":"1"}));
  await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Edit entry")!.props.onChangeText("I want to kill myself"));await press("Save changes");expect(reached).toBe(true);
  await act(async()=>{root!.unmount();root=undefined;});const other="d".repeat(32);await api.setSession("replacement-native-edit-bearer",other,"replacement-edit");vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.alloc(32,11)},other);(Alert.alert as MockedFunction<typeof Alert.alert>).mockClear();release();await flush();expect((Alert.alert as MockedFunction<typeof Alert.alert>).mock.calls).toEqual([]);
 });
 it("the first native commit shows progress before the initial read begins",async()=>{
  transport([row("entry-first-commit","Initial native writing")]);
  let first:{progress:number;text:string}|undefined;
  function FirstCommit(){React.useLayoutEffect(()=>{first={progress:root!.root.findAllByType(ActivityIndicator).length,text:text()};},[]);return <HistoryScreen navigation={{navigate:()=>undefined}}/>;}
  await act(async()=>{root=ReactTestRenderer.create(<FirstCommit/>);});
  expect(first?.progress).toBe(1);expect(first?.text).not.toContain("Your past entries");expect(first?.text).not.toContain("connection");
  await flush();expect(text()).toContain("Initial native writing");
 });
 it("native hardware back passes through the list and respects focused dirty-edit ownership",async()=>{
  transport([row("entry-back","Native back writing")]);const nav=navigation();await mount(nav);
  expect(emitBackPress()).toBe(false);await press("Entry from Monday, October 5, 2026");
  await act(async()=>{expect(emitBackPress()).toBe(true);});expect(emitBackPress()).toBe(false);
  await press("Entry from Monday, October 5, 2026");await press("Edit this entry");
  await act(async()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Unsaved native changes"));
  await nav.blur();expect(emitBackPress()).toBe(false);await nav.focus();
  await act(async()=>{expect(emitBackPress()).toBe(true);});expect(text()).toContain("Save changes");
  await chooseAlert("Discard changes");expect(emitBackPress()).toBe(false);expect(text()).toContain("Native back writing");
 });
 for(const end of ["stop","unmount","vault lock","vault replacement","native play failure","auth key refresh then Stop"]as const)it(`native recording and its physical scratch custody end on ${end}`,async()=>{
  const original=Object.assign(row("entry-play","Native recording writing"),{audio:{attachment_id:"att-native",expires_at:"2027-10-29T00:00:00Z"}}),audio=Buffer.from("native recording bytes");
  const players:Array<{uri:string;playing:boolean;released:boolean}>=[];
  vi.mocked(createAudioPlayer).mockImplementation(((source:{uri:string})=>{const state={uri:source.uri,playing:false,released:false};players.push(state);return {play(){if(end==="native play failure")throw new Error("native player unavailable");state.playing=true;},release(){state.playing=false;state.released=true;}};}) as unknown as typeof createAudioPlayer);
  vi.stubGlobal("fetch",async(url:string)=>new URL(url).pathname.includes("/audio/attachments/")?nativeResponse(url,{blob:encryptAudio({dataKey:KEY},USER,original.client_entry_id,audio).blobB64,mime_type:"audio/m4a",duration_seconds:4}):nativeResponse(url,[original],{"X-Entries-Revision":"1"}));
  await mount();await press("Play recording");expect(players.length).toBe(1);const player=players[0]!;
  if(end!=="native play failure"){expect(player.playing).toBe(true);expect(Buffer.from(await files.readAsStringAsync(player.uri),"base64")).toEqual(audio);}
  if(end==="auth key refresh then Stop"){
   await act(async()=>vault.adoptAuthKey(Buffer.alloc(32,12)));
   expect(player.playing).toBe(true);
   expect(files.__hasFile(player.uri)).toBe(true);
   await press("Stop playback");
  }
  if(end==="stop")await press("Stop playback");else if(end==="unmount")await act(async()=>{root!.unmount();root=undefined;});else if(end==="vault lock")await act(async()=>vault.lock());else if(end==="vault replacement")await act(async()=>vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.from(KEY)},USER));
  await flush();expect(player.playing).toBe(false);expect(player.released).toBe(true);expect(files.__hasFile(player.uri)).toBe(false);
 });
 it("a retired native deletion cannot erase the replacement account's mood day",async()=>{const original=row("entry-deleted","Old account writing");let armed=false,reached=false,release!:()=>void;const gate=new Promise<void>(r=>release=r),read=storage.getItem;vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(armed&&key===accountStorageKey.entryVersions(USER)){armed=false;reached=true;await gate;}return value;});vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="DELETE"){armed=true;return nativeResponse(url,{});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Delete this entry");await chooseAlert("Delete");await chooseAlert("Delete permanently");expect(reached).toBe(true);await act(async()=>{root!.unmount();root=undefined;});const other="d".repeat(32),otherKey=Buffer.alloc(32,11);await api.setSession("replacement-native-history-bearer",other,"replacement-history");vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,2),dataKey:Buffer.from(otherKey)},other);await recordMood(otherKey,other,DAY,0.75);release();await flush();expect(await recentMoods(otherKey,other,30)).toContainEqual({date:DAY,value:0.75});});
 for(const [fields,expected]of [[`"sentiment":true,"energy":"2","sleep":"1","tags":["  ","ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"]`,{sentiment:null,tags:["abcdefghijklmnopqrstuvwx"]}],[`"sentiment":0,"energy":1,"sleep":1,"tags":[]`,{sentiment:0,energy:1,sleep:1}],[`"sentiment":0,"energy":5,"sleep":5,"tags":[]`,{sentiment:0,energy:5,sleep:5}],[`"sentiment":1e400,"energy":1e400,"sleep":1e400,"tags":[]`,{sentiment:null}],[`"sentiment":2,"energy":6,"sleep":6,"tags":["  A  ","A","B","C","D","E","F","G","H","I"]`,{sentiment:1,energy:5,tags:["a","b","c","d","e","f","g","h"]}],[`"sentiment":-2,"energy":-2,"sleep":0,"tags":[42,"Work"]`,{sentiment:-1,energy:-1,tags:["work"]}]]as const)it(`native encrypted field sanitation survives an atomic edit: ${fields}`,async()=>{const original=row("entry-fields","Encoded native writing");original.blob=encrypt(KEY,Buffer.from(`{"v":2,"text":"Encoded native writing","created_at":"${DAY}",${fields}}`),buildAad("entry",USER,original.client_entry_id,"1")).toString("base64");let saved:Record<string,unknown>|undefined;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){const body=JSON.parse(init.body as string);saved=decryptEntry({dataKey:KEY},USER,original.client_entry_id,body.blob,body.content_version) as unknown as Record<string,unknown>;return nativeResponse(url,{});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Edited native writing"));await press("Save changes");expect(saved).toMatchObject({text:"Edited native writing",...expected});if(fields.includes("1e400"))expect(saved).not.toHaveProperty("energy");if(fields.includes("1e400")||fields.includes("\"sleep\":0")||fields.includes("\"sleep\":6")||fields.includes("\"sleep\":\"1\""))expect(saved).not.toHaveProperty("sleep");});
 for(const surface of ["list touch","detail touch","edit text","search","calendar day","calendar month","show older"]as const)it(`real session inactivity is extended by public history ${surface}`,async()=>{const rows=surface==="show older"?Array.from({length:100},(_,i)=>row(`entry-${i}`,`Native writing ${i}`)):[row("entry-native","Native writing")];transport(rows);vi.useFakeTimers();await mount(undefined,true);await act(async()=>vault.unlock({masterKey:Buffer.alloc(32),authKey:Buffer.alloc(32,3),dataKey:Buffer.from(KEY)},USER));if(surface==="detail touch"||surface==="edit text"){await press("Entry from Monday, October 5, 2026");if(surface==="edit text")await press("Edit this entry");}await act((async()=>vi.advanceTimersByTimeAsync(240000)) as ()=>void);if(surface==="list touch")await act(async()=>root!.root.findByType(FlatList).props.onTouchStart());else if(surface==="detail touch")await act(async()=>root!.root.findByType(ScrollView).props.onTouchStart());else if(surface==="edit text")await act(async()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Edit entry")!.props.onChangeText("More private writing"));else if(surface==="search")await act(async()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Search your entries")!.props.onChangeText("Native"));else if(surface==="calendar day")await press("October 5, 2026, journaled");else if(surface==="calendar month")await press("Previous month");else await press("Show older entries (50 more)");await act((async()=>vi.advanceTimersByTimeAsync(60001)) as ()=>void);expect(vault.isUnlocked()).toBe(true);await act((async()=>vi.advanceTimersByTimeAsync(240000)) as ()=>void);expect(vault.isUnlocked()).toBe(false);});
 it("a held native version lookup cannot replace a newer initial reload",async()=>{let first=true,reached=false,release!:()=>void;const held=new Promise<void>(r=>release=r),read=storage.getItem;vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(first&&key===accountStorageKey.entryV2Bound(USER)){first=false;reached=true;await held;}return value;});let pages=0;vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,[++pages===1?row("entry-old","Retired native writing"):row("entry-new","Current native writing")],{"X-Entries-Revision":String(pages)}));await mount();expect(reached).toBe(true);await refresh();expect(text()).toContain("Current native writing");release();await flush();expect(text()).toContain("Current native writing");expect(text()).not.toContain("Retired native writing");});
 it("a held older-page version lookup cannot append into a newer initial snapshot",async()=>{let reached=false,release!:()=>void,armed=false;const held=new Promise<void>(r=>release=r),read=storage.getItem;vi.spyOn(storage,"getItem").mockImplementation(async key=>{const value=await read(key);if(armed&&key===accountStorageKey.entryV2Bound(USER)){armed=false;reached=true;await held;}return value;});let first=0;vi.stubGlobal("fetch",async(url:string)=>{const offset=new URL(url).searchParams.get("offset");if(offset==="1")return nativeResponse(url,[row("entry-older","Retired older-page writing")],{"X-Entries-Revision":"1"});const initial=++first===1;return nativeResponse(url,[row(initial?"entry-first":"entry-new",initial?"First snapshot writing":"Fresh reload writing")],{"X-Entries-Revision":initial?"1":"2",...(initial?{"X-Next-Offset":"1"}:{})});});await mount();armed=true;await press("Load older encrypted journal entries");expect(reached).toBe(true);await refresh();expect(text()).toContain("Fresh reload writing");release();await flush();expect(text()).toContain("Fresh reload writing");expect(text()).not.toContain("Retired older-page writing");});
 it("reads native authenticated history and decrypts an accepted atomic edit at the public server receiver",async()=>{const original=row("entry-edit","Original native writing");let receipt:ReturnType<typeof row>|undefined;vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{if(init.method==="PUT"){const body=JSON.parse(init.body as string);receipt={...original,blob:body.blob,content_version:body.content_version};return nativeResponse(url,{...receipt,content_version:body.content_version});}return nativeResponse(url,[original],{"X-Entries-Revision":"1"});});await mount();await press("Entry from Monday, October 5, 2026");await press("Edit this entry");await act(async()=>root!.root.findAllByType(TextInput).find(n=>n.props.accessibilityLabel==="Edit entry")!.props.onChangeText("Updated native writing"));await press("Save changes");expect(receipt).toBeDefined();expect(decryptEntry({dataKey:KEY},USER,receipt!.client_entry_id,receipt!.blob,receipt!.content_version).text).toBe("Updated native writing");expect(text()).toContain("Updated native writing");});
 it("the native focus producer skips its first event and reloads on return",async()=>{const nav=navigation();let pages=0;vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,[row("entry-native",++pages===1?"First focus writing":"Return focus writing")],{"X-Entries-Revision":String(pages)}));await mount(nav);await nav.focus();expect(text()).toContain("First focus writing");await nav.focus();expect(text()).toContain("Return focus writing");
  const replacement=navigation();let currentWriting="Native rebound receiver writing";
  vi.stubGlobal("fetch",async(url:string)=>nativeResponse(url,[row("entry-native",currentWriting)],{"X-Entries-Revision":"3"}));
  await act(async()=>root!.update(<HistoryScreen navigation={replacement}/>));await flush();
  currentWriting="Native retired receiver writing";await nav.focus();
  expect(text()).not.toContain("Native retired receiver writing");
  currentWriting="Native replacement return writing";await replacement.focus();
  expect(text()).not.toContain("Native replacement return writing");
  await replacement.focus();expect(text()).toContain("Native replacement return writing");
 });

 it("a validated hundred-row page resets its visible window after a genuine focus return",async()=>{
  transport(Array.from({length:100},(_,index)=>row(`entry-native-bounded-reset-${index}`,`Native bounded reset writing ${index}`)));
  const nav=navigation();await mount(nav);await nav.focus();
  expect(root!.root.findByType(FlatList).props.data).toHaveLength(50);
  await press("Show older entries (50 more)");
  expect(root!.root.findByType(FlatList).props.data).toHaveLength(100);
  await nav.blur();await nav.focus();
  expect(root!.root.findByType(FlatList).props.data).toHaveLength(50);
  const current=root!.root.findAllByType(TouchableOpacity).filter(node=>node.props.accessibilityLabel==="Show older entries (50 more)");
  expect(current).toHaveLength(1);expect(current[0]!.props.disabled).not.toBe(true);
 });

});
