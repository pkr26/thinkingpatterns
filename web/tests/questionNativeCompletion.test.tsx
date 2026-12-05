import { act } from "react";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { QuestionView } from "../src/views/Question";
import { api } from "../src/api/client";
import { buildAad } from "../src/crypto/aad";
import { decrypt,encrypt,fromBase64,toBase64 } from "../src/crypto/core";
import { buildFeedbackBlob,recordFeedbackTap } from "../src/questionFeedback";
import { setKvBackendForTests,writeGenerationKey } from "../src/kvstore";
import { vault } from "../src/vault";
import { t } from "../src/strings";
import { jsonResponse,installSession,resetTestState,stubFetch } from "./helpers/api";
import { buttonByLabel,isDisabled,press,render,settle,textOf,textOfNode } from "./helpers/rtr";
const USER="a".repeat(32),KEY=new Uint8Array(32).fill(6),DATE="2026-10-07";
beforeEach(()=>{resetTestState();installSession(USER);vault.unlock({authKey:new Uint8Array(32).fill(6),dataKey:new Uint8Array(KEY)},USER);});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
async function question(text="Native question",pid:string|undefined="topic:native"){const blob=await encrypt(KEY,new TextEncoder().encode(JSON.stringify({for_date:DATE,question:text,...(pid?{pattern_pid:pid}:{})})),buildAad("question",USER,DATE));return {for_date:DATE,blob:toBase64(blob)};}
function routes(first:unknown,recompute:unknown={phase:"insight"},latest?:unknown){let questions=0;return stubFetch(url=>{if(url.endsWith("/questions/today"))return jsonResponse(++questions===1?first:latest??first);if(url.endsWith("/processing/sessions"))return jsonResponse({session_token:"native-processing",expires_in:300});if(url.endsWith("/insights/recompute"))return jsonResponse(recompute);if(url.endsWith("/insights"))return jsonResponse({phase:"baseline",active_days:1,streak:1,days_remaining:29,blob:null});if(url.includes("/entries?"))return jsonResponse([],{headers:{"X-Entries-Revision":"1"}});return jsonResponse({code:"not_found"},{status:404});});}
async function ready(_first:unknown,onRefreshed=(message:string)=>{void message;}){const root=await render(<QuestionView onRefreshed={onRefreshed}/>);await settle(30,5);return root;}
describe("native reflection completion",()=>{
 it("keeps feedback available for retry when the device refuses the first save", async () => {
   const first = await question();
   routes(first);
   const root = await ready(first);
   const records = new Map<string, string>();
   let refusing = true;
   setKvBackendForTests({
     async getItem(key) { return records.get(key) ?? null; },
     async setItem(key, value) {
       if (refusing) throw new DOMException("device storage is full", "QuotaExceededError");
       records.set(key, value);
     },
     async removeItem(key) { records.delete(key); },
   });
   try {
     await press(root, t("question.resonated"));
     await vi.waitFor(() => expect(textOf(root)).toContain(t("question.feedbackSaveFailed")));
     expect(textOf(root)).not.toContain(t("question.noted"));
     expect(isDisabled(root, t("question.resonated"))).toBe(false);

     refusing = false;
     await press(root, t("question.resonated"));
     await vi.waitFor(() => expect(textOf(root)).toContain(t("question.noted")));
     expect(root.root.findAllByProps({ role: "alert" })).toHaveLength(0);
     expect(await buildFeedbackBlob(KEY, USER)).not.toBeNull();
   } finally {
     setKvBackendForTests(null);
     await act(async () => root.unmount());
   }
 });

 it.each([false, true])("keeps a pending answer attached to its original question (write fails: %s)", async refusing => {
   const first = await question("Earlier encrypted question", "topic:earlier");
   const next = await question("New encrypted question", "topic:later");
   routes(first, { phase: "insight" }, next);
   const root = await ready(first);
   const records = new Map<string, string>();
   let waiting = false;
   let release!: () => void;
   const hold = new Promise<void>(resolve => { release = resolve; });
   setKvBackendForTests({
     async getItem(key) { return records.get(key) ?? null; },
     async setItem(key, value) {
       waiting = true;
       await hold;
       if (refusing) throw new Error("device storage unavailable");
       records.set(key, value);
     },
     async removeItem(key) { records.delete(key); },
   });
   try {
     await press(root, t("question.resonated"));
     await vi.waitFor(() => expect(waiting).toBe(true));
     expect(isDisabled(root, t("question.resonated"))).toBe(true);
     expect(isDisabled(root, t("question.notMe"))).toBe(true);
     expect(textOf(root)).not.toContain(t("question.noted"));

     await press(root, t("question.refreshPatterns"));
     await vi.waitFor(() => expect(textOf(root)).toContain("New encrypted question"));
     await act(async () => { release(); });
     await vi.waitFor(() => expect(isDisabled(root, t("question.notMe"))).toBe(false));
     expect(textOf(root)).not.toContain(t("question.noted"));
     expect(root.root.findAllByProps({ role: "alert" })).toHaveLength(0);
     const feedback = await buildFeedbackBlob(KEY, USER);
     if (refusing) expect(feedback).toBeNull();
     else expect(feedback).not.toBeNull();
   } finally {
     release();
     setKvBackendForTests(null);
     await act(async () => root.unmount());
   }
 });

 it("saves only one answer when both actions arrive before the next render", async () => {
   const first = await question();
   routes(first);
   const root = await ready(first);
   try {
     const buttons = root.root.findAllByType("button");
     const yes = buttons.find(button => textOfNode(button) === t("question.resonated"));
     const no = buttons.find(button => textOfNode(button) === t("question.notMe"));
     await act(async () => {
       yes!.props.onClick();
       no!.props.onClick();
     });
     await vi.waitFor(() => expect(textOf(root)).toContain(t("question.noted")));
     await recordFeedbackTap(KEY, USER, "topic:next", true);
     const blob = await buildFeedbackBlob(KEY, USER);
     const aad = buildAad("feedback", USER, new Date().toISOString().slice(0, 10));
     const plaintext = await decrypt(KEY, fromBase64(blob!), aad);
     expect(JSON.parse(new TextDecoder().decode(plaintext)).feedback).toEqual([
       { pid: "topic:native", resonated: true },
       { pid: "topic:next", resonated: true },
     ]);
   } finally {
     await act(async () => root.unmount());
   }
 });

 it("does not re-enable a retired question when its pending answer finishes", async () => {
   const first = await question();
   routes(first);
   const root = await ready(first);
   let waiting = false;
   let release!: () => void;
   const hold = new Promise<void>(resolve => { release = resolve; });
   setKvBackendForTests({
     async getItem() { return null; },
     async setItem() { waiting = true; await hold; },
     async removeItem() {},
   });
   try {
     await press(root, t("question.resonated"));
     await vi.waitFor(() => expect(waiting).toBe(true));
     expect(isDisabled(root, t("question.resonated"))).toBe(true);
     installSession("replacement-question-owner");
     vault.unlock({ authKey: new Uint8Array(32), dataKey: new Uint8Array(32) }, "replacement-question-owner");
     await act(async () => { release(); });
     expect(isDisabled(root, t("question.resonated"))).toBe(true);
     expect(textOf(root)).not.toContain(t("question.noted"));
   } finally {
     release();
     setKvBackendForTests(null);
     await act(async () => root.unmount());
   }
 });

 it.each([false, true])("clears an earlier prompt after a completed request fails (local prompt: %s)", async local => {
   const first = await question("An earlier prompt");
   if (local) stubFetch(() => jsonResponse({ code: "not_found" }, { status: 404 }));
   else routes(first);
   const root = await ready(first);
   const earlierPrompt = local ? t("question.captionBaseline") : "An earlier prompt";
   expect(textOf(root)).toContain(earlierPrompt);
   stubFetch(url => {
     if (url.endsWith("/questions/today")) return jsonResponse({}, { status: 503 });
     if (url.endsWith("/processing/sessions")) return jsonResponse({session_token:"test",expires_in:300});
     if (url.endsWith("/insights/recompute")) return jsonResponse({phase:"baseline"});
     return jsonResponse({phase:"baseline",active_days:1,blob:null});
   });
   await press(root, "Refresh patterns");
   await settle(25, 5);
   expect(textOf(root)).toContain(t("errors.serverError"));
   expect(textOf(root)).not.toContain(earlierPrompt);
   expect(textOf(root)).not.toContain(t("common.loading"));
 });

 it("announces a pending question request as loading", async () => {
   const first = await question();
   let finish!: (response: Response) => void;
   const response = new Promise<Response>(resolve => { finish = resolve; });
   stubFetch(() => response);
   const root = await render(<QuestionView onRefreshed={() => undefined} />);
   try {
     expect(textOf(root)).toContain(t("common.loading"));
   } finally {
     await act(async () => { finish(jsonResponse(first)); await response; });
     await act(async () => root.unmount());
   }
 });

 it("offers both feedback choices and announces a held refresh through its disabled action", async () => {
   const content = await question();
   routes(content);
   const root = await ready(content);
   const session = { session_token: "held-processing", expires_in: 300 };
   let finish!: (value: typeof session) => void;
   const held = new Promise<typeof session>(resolve => { finish = resolve; });
   vi.spyOn(api, "openProcessingSession").mockReturnValue(held);
   try {
     const buttons = () => root.root.findAllByType("button");
     expect(buttons().map(textOfNode)).toEqual(expect.arrayContaining([t("question.resonated"), t("question.notMe")]));
     await press(root, t("question.refreshPatterns"));
     const refreshing = buttons().filter(button => textOfNode(button) === t("question.refreshing"));
     expect(refreshing).toHaveLength(1);
     expect(refreshing[0]!.props.disabled).toBe(true);
   } finally {
     await act(async () => { finish(session); });
     await act(async () => root.unmount());
   }
 });
 it("does not publish a retired refresh failure or release its busy state into a replacement view", async () => {
   const first = await question();
   routes(first);
   const root = await ready(first);
   let fail!: (reason: Error) => void;
   const response = new Promise<never>((_resolve, reject) => { fail = reject; });
   const network = vi.spyOn(api, "openProcessingSession").mockReturnValue(response);
   try {
     await press(root, "Refresh patterns");
     await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
     installSession("new-question-owner");
     vault.unlock({ authKey: new Uint8Array(32).fill(17), dataKey: new Uint8Array(32).fill(18) }, "new-question-owner");
     const current = textOf(root);
     await act(async () => { fail(new Error("Retired question transport failed")); await response.catch(() => undefined); });
     expect(textOf(root)).toBe(current);
     expect(textOf(root)).not.toContain("Retired question transport failed");
   } finally {
     fail(new Error("Retired fixture"));
     network.mockRestore();
     await act(async () => root.unmount());
   }
 });
 it("ignores a feedback tap when the question's session has locked", async () => {
   const first = await question();
   routes(first);
   const root = await ready(first);
   try {
     vault.lock();
     const previous = textOf(root);
     await press(root, t("question.resonated"));
     expect(textOf(root)).toBe(previous);
     expect(isDisabled(root, t("question.resonated"))).toBe(false);
     expect(await buildFeedbackBlob(KEY, USER)).toBeNull();
   } finally {
     await act(async () => root.unmount());
   }
 });
 it("retired initial HTTP work cannot consume the next native cipher failure reserved for the current question",async()=>{const old=await question("Retired prior question"),latest=await question("Current encrypted question");let releaseOld!:()=>void,releaseLatest!:()=>void;const oldGate=new Promise<void>(r=>releaseOld=r),latestGate=new Promise<void>(r=>releaseLatest=r);let reads=0;stubFetch(async url=>{if(url.endsWith("/questions/today")){if(++reads===1){await oldGate;return jsonResponse(old);}await latestGate;return jsonResponse(latest);}if(url.endsWith("/processing/sessions"))return jsonResponse({session_token:"native-processing",expires_in:300});if(url.endsWith("/insights/recompute"))return jsonResponse({phase:"insight"});if(url.endsWith("/insights"))return jsonResponse({phase:"baseline",active_days:1,streak:1,days_remaining:29,blob:null});return jsonResponse({}, {status:404});});const native=crypto.subtle.decrypt.bind(crypto.subtle);let refused=false;vi.spyOn(crypto.subtle,"decrypt").mockImplementation(async(...args)=>{if(!refused){refused=true;throw new DOMException("native cipher provider unavailable","OperationError");}return native(...args);});const root=await render(<QuestionView onRefreshed={()=>undefined}/>);try{await press(root,"Refresh patterns");await settle(25,6);expect(reads).toBe(2);releaseOld();await settle(25,4);releaseLatest();await settle(25,6);expect(textOf(root)).not.toContain("Current encrypted question");expect(textOf(root)).not.toContain("Retired prior question");expect(root.root.findAll(n=>n.props.role==="alert")).toHaveLength(1);}finally{releaseOld();releaseLatest();await settle(25,4);}});
 it("refreshing without a submitted queue does not wait for an acknowledgement-only native read",async()=>{const value=await question();const map=new Map<string,string>();let reads=0,release!:()=>void;const gate=new Promise<void>(r=>release=r);setKvBackendForTests({async getItem(k){if(k===`mindpattern.feedback.${USER}`&&++reads===2)await gate;return map.get(k)??null;},async setItem(k,v){map.set(k,v);},async removeItem(k){map.delete(k);}});routes(value);const messages:string[]=[],root=await ready(value,m=>messages.push(m));try{await press(root,"Refresh patterns");await settle(25,8);expect(messages).toEqual(["Patterns refreshed."]);expect(buttonByLabel(root,"Refresh patterns")).toBe(true);expect(isDisabled(root,"Refresh patterns")).toBe(false);}finally{release();await settle(25,4);}});
 it("navigation during the native processing response promptly erases the retired operation's owned key",async()=>{const value=await question();const map=new Map<string,string>();let releaseResponse!:()=>void,releaseRead!:()=>void,reached=false,holdFeedback=false;const responseGate=new Promise<void>(r=>releaseResponse=r),readGate=new Promise<void>(r=>releaseRead=r);setKvBackendForTests({async getItem(k){if(holdFeedback&&k===`mindpattern.feedback.${USER}`){holdFeedback=false;await readGate;}return map.get(k)??null;},async setItem(k,v){map.set(k,v);},async removeItem(k){map.delete(k);}});stubFetch(async url=>{if(url.endsWith("/questions/today"))return jsonResponse(value);if(url.endsWith("/processing/sessions")){reached=true;await responseGate;return jsonResponse({session_token:"native-processing",expires_in:300});}return jsonResponse({phase:"insight"});});const root=await ready(value);await recordFeedbackTap(KEY,USER,"topic:retained",true);const Native=Uint8Array,owned=new Set<Uint8Array>(),nativeSet=Native.prototype.set;vi.stubGlobal("Uint8Array",new Proxy(Native,{construct(target,args){const bytes=Reflect.construct(target,args)as Uint8Array;if(bytes.length===32&&bytes.every(x=>x===6))owned.add(bytes);return bytes;}}));vi.spyOn(Native.prototype,"set").mockImplementation(function(this:Uint8Array,values,offset){nativeSet.call(this,values,offset);if(this.length===32&&this.every(x=>x===6))owned.add(this);});try{await press(root,"Refresh patterns");await settle(25,4);expect(reached).toBe(true);await act(async()=>root.unmount());holdFeedback=true;releaseResponse();await settle(25,6);expect(owned.size).toBeGreaterThan(0);expect([...owned].every(bytes=>bytes.every(x=>x===0))).toBe(true);releaseRead();expect(await buildFeedbackBlob(KEY,USER)).not.toBeNull();}finally{releaseResponse();releaseRead();await settle(25,4);}});
 it("navigation while native recompute is held preserves the original queue instead of acknowledging from a retired screen",async()=>{const value=await question();routes(value);const root=await ready(value);await recordFeedbackTap(KEY,USER,"topic:retained",true);let release!:()=>void,reached=false;const gate=new Promise<void>(r=>release=r);stubFetch(async url=>{if(url.endsWith("/processing/sessions"))return jsonResponse({session_token:"native-processing",expires_in:300});if(url.endsWith("/insights/recompute")){reached=true;await gate;return jsonResponse({phase:"insight"});}return jsonResponse(value);});await press(root,"Refresh patterns");await settle(25,4);expect(reached).toBe(true);await act(async()=>root.unmount());release();await settle(25,6);const blob=await buildFeedbackBlob(KEY,USER);expect(blob).not.toBeNull();const plaintext=await decrypt(KEY,fromBase64(blob!),buildAad("feedback",USER,new Date().toISOString().slice(0,10)));expect(JSON.parse(new TextDecoder().decode(plaintext)).feedback).toEqual([{pid:"topic:retained",resonated:true}]);});
 it("navigation during native acknowledgement cannot start a later protected insights request",async()=>{const value=await question();const map=new Map<string,string>();let release!:()=>void,reached=false,insights=0;const gate=new Promise<void>(r=>release=r);setKvBackendForTests({async getItem(k){return map.get(k)??null;},async setItem(k,v){map.set(k,v);},async removeItem(k){if(k===`mindpattern.feedback.${USER}`){reached=true;await gate;}map.delete(k);}});stubFetch(url=>{if(url.endsWith("/questions/today"))return jsonResponse(value);if(url.endsWith("/processing/sessions"))return jsonResponse({session_token:"native-processing",expires_in:300});if(url.endsWith("/insights/recompute"))return jsonResponse({phase:"insight"});if(url.endsWith("/insights")){insights++;return jsonResponse({phase:"baseline",active_days:1,streak:1,days_remaining:29,blob:null});}return jsonResponse({}, {status:404});});const root=await ready(value);await recordFeedbackTap(KEY,USER,"topic:delivered",true);await press(root,"Refresh patterns");await settle(25,6);expect(reached).toBe(true);await act(async()=>root.unmount());release();await settle(25,6);expect(insights).toBe(0);});
 it("a native lock before the next refresh keeps the session-locked public outcome",async()=>{const value=await question();routes(value);const root=await ready(value);vault.lock();await press(root,"Refresh patterns");await settle(25,4);expect(textOf(root)).toContain("Your session locked");expect(textOf(root)).not.toContain("Refreshing…");});
 it("an unknown native recompute failure retains the explicit refresh fallback",async()=>{const value=await question();stubFetch(url=>url.endsWith("/questions/today")?jsonResponse(value):url.endsWith("/processing/sessions")?jsonResponse({session_token:"native-processing",expires_in:300}):jsonResponse({code:"unknown",detail:"private"},{status:400}));const root=await ready(value);await press(root,"Refresh patterns");await settle(25,8);expect(textOf(root)).toContain("Could not refresh patterns.");expect(textOf(root)).not.toContain("private");});
 it("a refreshed public action uses its latest notification consumer",async()=>{const value=await question();routes(value);const old:string[]=[],current:string[]=[];const root=await ready(value,m=>old.push(m));await act(async()=>root.update(<QuestionView onRefreshed={m=>current.push(m)}/>));await press(root,"Refresh patterns");await settle(25,8);expect(old).toEqual([]);expect(current).toEqual(["Patterns refreshed."]);});
 for(const resonated of [true,false])it(`saves the public ${resonated?"resonated":"not me"} choice in an independently decryptable feedback receipt`,async()=>{const value=await question();routes(value);const root=await ready(value);expect(isDisabled(root,"This resonated")).toBe(false);expect(isDisabled(root,"Not me")).toBe(false);await press(root,resonated?"This resonated":"Not me");await settle(25,4);expect(textOf(root)).toContain("Noted — it shapes future questions, privately.");expect(isDisabled(root,"This resonated")).toBe(true);expect(isDisabled(root,"Not me")).toBe(true);const buttons=root.root.findAllByType("button");expect(buttons.find(n=>textOfNode(n)==="This resonated")?.props["aria-pressed"]).toBe(resonated);expect(buttons.find(n=>textOfNode(n)==="Not me")?.props["aria-pressed"]).toBe(!resonated);const blob=await buildFeedbackBlob(KEY,USER);expect(blob).not.toBeNull();const plain=await decrypt(KEY,fromBase64(blob!),buildAad("feedback",USER,new Date().toISOString().slice(0,10)));expect(JSON.parse(new TextDecoder().decode(plain)).feedback).toEqual([{pid:"topic:native",resonated}]);});
 it("a newly refreshed encrypted question accepts its own feedback",async()=>{const first=await question("First question","topic:first"),second=await question("Second question","topic:second");routes(first,{phase:"insight"},second);const root=await ready(first);await press(root,"This resonated");await settle(25,4);await press(root,"Refresh patterns");await settle(30,10);expect(textOf(root)).toContain("Second question");expect(isDisabled(root,"Not me")).toBe(false);expect(textOf(root)).not.toContain("Noted — it shapes");await press(root,"Not me");await settle(25,4);const blob=await buildFeedbackBlob(KEY,USER);const plain=await decrypt(KEY,fromBase64(blob!),buildAad("feedback",USER,new Date().toISOString().slice(0,10)));expect(JSON.parse(new TextDecoder().decode(plain)).feedback).toEqual([{pid:"topic:second",resonated:false}]);});
 for(const [result,message]of [[{phase:"baseline"},"There is no new pattern analysis yet."],[{phase:"baseline",days_remaining:1},"There is no new pattern analysis yet."],[{phase:"baseline",days_remaining:7},"There is no new pattern analysis yet."],[{phase:"insight"},"Patterns refreshed."]]as const){it(`publishes exact native refresh outcome for ${JSON.stringify(result)}`,async()=>{const first=await question("Native question","");routes(first,result);const messages:string[]=[];const root=await ready(first,m=>messages.push(m));await press(root,"Refresh patterns");await settle(30,10);expect(messages).toEqual([message]);expect(isDisabled(root,"Refresh patterns")).toBe(false);expect(textOf(root)).not.toContain("Refreshing…");});}
 it("a question without pid provides the honest no-answer caption",async()=>{const first=await question("Private rhythm question","");routes(first);const root=await ready(first);expect(textOf(root)).toContain("Private rhythm question");expect(textOf(root)).toContain("no answer is required");expect(root.root.findAllByType("button").some(n=>String(n.props.className).includes("chip"))).toBe(false);});
 for(const [status,caption]of [[404,"small built-in set"],[0,"Can't reach the server"],[500,"The server hit a problem"]]as const){it(`shows the actual native ${status} load outcome`,async()=>{stubFetch(()=>{if(status===0)throw new TypeError("native transport unavailable");return jsonResponse({code:"server_error",detail:"private-native-detail"},{status});});const root=await ready(null);expect(textOf(root)).toContain(caption);expect(textOf(root)).not.toContain("private-native-detail");});}
 it("an unknown native HTTP error uses the client fallback",async()=>{stubFetch(()=>jsonResponse({code:"unknown_contract",detail:"private remote detail"},{status:400}));const root=await ready(null);expect(textOf(root)).toContain("Could not load today's question.");expect(textOf(root)).not.toContain("private remote detail");});
 it("actual recompute HTTP failure erases the owned processing-key allocation and re-enables the button",async()=>{const value=await question();routes(value);let keyOwned:Uint8Array|undefined;const native=crypto.subtle.importKey.bind(crypto.subtle);vi.spyOn(crypto.subtle,"importKey").mockImplementation(async(...args)=>{if(args[0]==="raw"&&args[2]==="AES-GCM")keyOwned=args[1]as Uint8Array;return native(...args);});stubFetch(url=>url.endsWith("/questions/today")?jsonResponse(value):url.endsWith("/processing/sessions")?jsonResponse({session_token:"native-processing",expires_in:300}):jsonResponse({code:"server_error",detail:"private"},{status:500}));const root=await ready(value);await recordFeedbackTap(KEY,USER,"topic:prior",true);await press(root,"Refresh patterns");await settle(30,8);expect(textOf(root)).toContain("The server hit a problem");expect(isDisabled(root,"Refresh patterns")).toBe(false);expect(keyOwned).toBeDefined();expect(keyOwned!.every(x=>x===0)).toBe(true);expect(await buildFeedbackBlob(KEY,USER)).not.toBeNull();});
 it("a held native refresh advertises progress and refuses a second click",async()=>{const value=await question();let release!:()=>void;const gate=new Promise<void>(r=>release=r);let reached=false;stubFetch(async url=>{if(url.endsWith("/questions/today"))return jsonResponse(value);if(url.endsWith("/processing/sessions")){reached=true;await gate;return jsonResponse({code:"server_error"},{status:500});}return jsonResponse({code:"not_found"},{status:404});});const root=await ready(value);await press(root,"Refresh patterns");await settle(25,4);expect(reached).toBe(true);expect(isDisabled(root,"Refreshing…")).toBe(true);expect(root.root.findAll((node) => node.props.role === "alert")).toHaveLength(0);await act(async()=>release());await settle(25,4);expect(isDisabled(root,"Refresh patterns")).toBe(false);});
 it("native crypto completion after vault replacement cannot publish retired content",async()=>{const value=await question("Retired secret");routes(value);const native=crypto.subtle.decrypt.bind(crypto.subtle);vi.spyOn(crypto.subtle,"decrypt").mockImplementation(async(...args)=>{const result=await native(...args);vault.unlock({authKey:new Uint8Array(32).fill(8),dataKey:new Uint8Array(32).fill(8)},USER);return result;});const root=await ready(value);expect(textOf(root)).not.toContain("Retired secret");expect(vault.get().dataKey).toEqual(new Uint8Array(32).fill(8));});
 for(const failed of [false,true])it(`a retired initial native HTTP ${failed?"failure":"success"} cannot replace a later refresh`,async()=>{const old=await question("Old initial question"),latest=await question("Latest question");let release!:()=>void;const gate=new Promise<void>(r=>release=r);let reads=0;stubFetch(async url=>{if(url.endsWith("/questions/today")){if(++reads===1){await gate;return failed?jsonResponse({code:"not_found"},{status:404}):jsonResponse(old);}return jsonResponse(latest);}if(url.endsWith("/processing/sessions"))return jsonResponse({session_token:"native-processing",expires_in:300});if(url.endsWith("/insights/recompute"))return jsonResponse({phase:"insight"});if(url.endsWith("/insights"))return jsonResponse({phase:"baseline",active_days:1,streak:1,days_remaining:29,blob:null});if(url.includes("/entries?"))return jsonResponse([],{headers:{"X-Entries-Revision":"1"}});return jsonResponse({}, {status:404});});const root=await render(<QuestionView onRefreshed={()=>undefined}/>);await press(root,"Refresh patterns");await settle(25,8);expect(textOf(root)).toContain("Latest question");await act(async()=>release());await settle(25,4);expect(textOf(root)).toContain("Latest question");expect(textOf(root)).not.toContain("Old initial question");expect(textOf(root)).not.toContain("small built-in set");});
 it("a retired native decrypt cannot overwrite a later refreshed question",async()=>{const old=await question("Old decrypted question"),latest=await question("Latest decrypted question");routes(old,{phase:"insight"},latest);const native=crypto.subtle.decrypt.bind(crypto.subtle);let release!:()=>void;const gate=new Promise<void>(r=>release=r);let reached=false;vi.spyOn(crypto.subtle,"decrypt").mockImplementation(async(...args)=>{const value=await native(...args);if(new TextDecoder().decode(value).includes("Old decrypted question")){reached=true;await gate;}return value;});const root=await render(<QuestionView onRefreshed={()=>undefined}/>);await settle(25,4);expect(reached).toBe(true);await press(root,"Refresh patterns");await settle(25,8);expect(textOf(root)).toContain("Latest decrypted question");await act(async()=>release());await settle(25,4);expect(textOf(root)).toContain("Latest decrypted question");expect(textOf(root)).not.toContain("Old decrypted question");});

 for(const changedPid of [false,true])it(`refresh feedback identity ${changedPid?"changes when only its pid changes":"retains the same answered question"}`,async()=>{const first=await question("Same words","topic:first"),second=await question("Same words",changedPid?"topic:second":"topic:first");routes(first,{phase:"insight"},second);const root=await ready(first);await press(root,"This resonated");await settle(25,4);await press(root,"Refresh patterns");await settle(25,8);expect(textOf(root)).toContain("Same words");expect(isDisabled(root,"Not me")).toBe(!changedPid);});
 for(const offline of [false,true])it(`a new native ${offline?"offline":"baseline"} question replaces the earlier encrypted question`,async()=>{const value=await question("Previous encrypted question");let reads=0;stubFetch(url=>{if(url.endsWith("/questions/today")){if(++reads===1)return jsonResponse(value);if(offline)throw new TypeError("native network unavailable");return jsonResponse({code:"not_found"},{status:404});}if(url.endsWith("/processing/sessions"))return jsonResponse({session_token:"native-processing",expires_in:300});if(url.endsWith("/insights/recompute"))return jsonResponse({phase:"insight"});if(url.endsWith("/insights"))return jsonResponse({phase:"baseline",active_days:1,streak:1,days_remaining:29,blob:null});if(url.includes("/entries?"))return jsonResponse([],{headers:{"X-Entries-Revision":"1"}});return jsonResponse({code:"not_found"},{status:404});});const root=await ready(value);await press(root,"Refresh patterns");await settle(25,8);expect(textOf(root)).not.toContain("Previous encrypted question");expect(textOf(root)).toContain(offline?"Can't reach the server":"small built-in set");});
 it("actual browser offline state refuses processing with an honest caption",async()=>{const value=await question();routes(value);const root=await ready(value);const descriptor=Object.getOwnPropertyDescriptor(navigator,"onLine");Object.defineProperty(navigator,"onLine",{configurable:true,value:false});try{await press(root,"Refresh patterns");expect(textOf(root)).toContain("Refreshing patterns needs a connection.");}finally{if(descriptor)Object.defineProperty(navigator,"onLine",descriptor);else delete(navigator as {onLine?:boolean}).onLine;}});
 it("successful refresh has no fabricated error banner",async()=>{const value=await question();routes(value);const root=await ready(value);await press(root,"Refresh patterns");await settle(25,8);expect(root.root.findAll((node) => node.props.role === "alert")).toHaveLength(0);});

 it("erases every owned native byte allocation from a refused refresh",async()=>{const value=await question();routes(value);const root=await ready(value);await recordFeedbackTap(KEY,USER,"topic:prior",true);stubFetch(url=>url.endsWith("/questions/today")?jsonResponse(value):url.endsWith("/processing/sessions")?jsonResponse({session_token:"native-processing",expires_in:300}):jsonResponse({code:"server_error"},{status:500}));const Native=Uint8Array,owned:Uint8Array[]=[];vi.stubGlobal("Uint8Array",new Proxy(Native,{construct(target,args){const bytes=Reflect.construct(target,args,target)as Uint8Array;if(bytes.byteLength===32)owned.push(bytes);return bytes;}}));await press(root,"Refresh patterns");await settle(25,8);expect(textOf(root)).toContain("The server hit a problem");expect(owned.length).toBeGreaterThan(0);expect(owned.every(bytes=>bytes.every(x=>x===0))).toBe(true);});
 for(const boundary of ["permit","feedback"]as const)it(`native ${boundary} completion cannot dispatch the retired encryption operation`,async()=>{const value=await question();const map=new Map<string,string>();let release!:()=>void,reached=false,armed=false;const gate=new Promise<void>(r=>release=r);setKvBackendForTests({async getItem(k){const value=map.get(k)??null;if(armed&&k===(boundary==="permit"?writeGenerationKey(USER):`mindpattern.feedback.${USER}`)){armed=false;reached=true;await gate;}return value;},async setItem(k,v){map.set(k,v);},async removeItem(k){map.delete(k);}});routes(value);const root=await ready(value);await recordFeedbackTap(KEY,USER,"topic:retired",true);let sessions=0,recomputes=0;stubFetch(url=>{if(url.endsWith("/processing/sessions")){sessions++;return jsonResponse({session_token:"native-processing",expires_in:300});}if(url.endsWith("/insights/recompute")){recomputes++;return jsonResponse({phase:"insight"});}return jsonResponse(value);});armed=true;await press(root,"Refresh patterns");await settle(25,4);expect(reached).toBe(true);vault.unlock({authKey:new Uint8Array(32).fill(8),dataKey:new Uint8Array(32).fill(8)},USER);await act(async()=>release());await settle(25,8);expect(sessions).toBe(boundary==="permit"?0:1);expect(recomputes).toBe(0);expect(vault.get().dataKey).toEqual(new Uint8Array(32).fill(8));});
 it("native reconcile lock release cannot announce a retired refresh",async()=>{const value=await question();routes(value);let release!:()=>void,reached=false;const gate=new Promise<void>(r=>release=r);vi.stubGlobal("navigator",{locks:{request:async(_name:string,callback:()=>Promise<unknown>)=>{const result=await callback();reached=true;await gate;return result;}}});const messages:string[]=[];const root=await ready(value,message=>messages.push(message));await press(root,"Refresh patterns");await settle(25,6);expect(reached).toBe(true);vault.unlock({authKey:new Uint8Array(32).fill(8),dataKey:new Uint8Array(32).fill(8)},USER);await act(async()=>release());await settle(25,4);expect(messages).toEqual([]);});

 for(const seeded of [false,true])it(`a native recompute ${seeded?"with earlier feedback":"without earlier feedback"} preserves a later public tap for the next refresh`,async()=>{const value=await question();routes(value);const root=await ready(value);if(seeded)await recordFeedbackTap(KEY,USER,"topic:earlier",true);let release!:()=>void,reached=false;const gate=new Promise<void>(r=>release=r);stubFetch(async url=>{if(url.endsWith("/questions/today"))return jsonResponse(value);if(url.endsWith("/processing/sessions"))return jsonResponse({session_token:"native-processing",expires_in:300});if(url.endsWith("/insights/recompute")){reached=true;await gate;return jsonResponse({phase:"insight"});}if(url.endsWith("/insights"))return jsonResponse({phase:"baseline",active_days:1,streak:1,days_remaining:29,blob:null});return jsonResponse({code:"not_found"},{status:404});});await press(root,"Refresh patterns");await settle(25,4);expect(reached).toBe(true);await press(root,"Not me");await settle(25,4);await act(async()=>release());await settle(25,8);const blob=await buildFeedbackBlob(KEY,USER);expect(blob).not.toBeNull();const plain=await decrypt(KEY,fromBase64(blob!),buildAad("feedback",USER,new Date().toISOString().slice(0,10)));expect(JSON.parse(new TextDecoder().decode(plain)).feedback).toEqual([{pid:"topic:native",resonated:false}]);});

});

it("keeps offline question copy separate from a successful baseline refresh", async () => {
  const value = await question();
  const refreshed = vi.fn();
  routes(value, { phase: "baseline", days_remaining: 1 });
  const root = await ready(value, refreshed);
  await press(root, "Refresh patterns");
  await settle(30, 5);
  expect(refreshed).toHaveBeenCalledWith("There is no new pattern analysis yet.");
  await act(async () => { root.unmount(); });

  stubFetch(() => { throw new TypeError("Offline"); });
  const offline = await ready(null);
  expect(textOf(offline)).toContain("Can't reach the server right now");
});
