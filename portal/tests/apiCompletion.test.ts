import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {api,auth,normalizeApiBaseUrl,clearSession,setSession,setUnauthorizedHandler} from "../src/api";
beforeEach(()=>{clearSession();setSession("bounded-consumer","https://clinic.example.com");vi.useFakeTimers();});
afterEach(()=>{setUnauthorizedHandler(null);clearSession();vi.unstubAllGlobals();vi.useRealTimers();});
it("delivers complete native JSON bodies before displaying a successful server result",async()=>{
 const body=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new TextEncoder().encode('{"complete":'));controller.enqueue(new TextEncoder().encode('true}'));controller.close();}});
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(body,{headers:{"Content-Type":"application/json"}})));
 const outcome:{settled:boolean,value?:unknown,error?:unknown}={settled:false};void api.me().then(value=>{outcome.settled=true;outcome.value=value;},error=>{outcome.settled=true;outcome.error=error;});
 for(let step=0;step<200;step++)await Promise.resolve();
 expect(outcome.settled).toBe(true);expect(outcome.error).toBeUndefined();expect(outcome.value).toEqual({complete:true});expect(vi.getTimerCount()).toBe(0);
});
it("delivers a native server-body fault promptly instead of leaving its consumer pending",async()=>{
 const fault=new Error("server body broke");
 const body=new ReadableStream<Uint8Array>({start(controller){controller.error(fault);}});
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(body)));
 const outcome:{settled:boolean,error?:unknown}={settled:false};void api.me().then(()=>{outcome.settled=true;},error=>{outcome.settled=true;outcome.error=error;});
 for(let step=0;step<200;step++)await Promise.resolve();expect(outcome.settled).toBe(true);expect(outcome.error).toBe(fault);expect(vi.getTimerCount()).toBe(0);
});

it("rejects a single native chunk beyond the response budget before a consumer can accept it",async()=>{
 const limit=16*1024*1024;const cancelled:unknown[]=[];
 const body=new ReadableStream<Uint8Array>({start(controller){const chunk=new Uint8Array(limit+1).fill(32);chunk[0]=123;chunk[1]=125;controller.enqueue(chunk);controller.close();},cancel(reason){cancelled.push(reason);}});
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(body)));
 const outcome:{settled:boolean,value?:unknown,error?:unknown}={settled:false};void api.me().then(value=>{outcome.settled=true;outcome.value=value;},error=>{outcome.settled=true;outcome.error=error;});
 for(let step=0;step<300;step++)await Promise.resolve();expect(outcome.settled).toBe(true);expect(outcome.value).toBeUndefined();expect(outcome.error).toMatchObject({name:"ApiError",status:0,message:"Server response exceeded this client's safe size limit."});expect(vi.getTimerCount()).toBe(0);
});

it("normalizes copied HTTPS paths after WHATWG URL parsing",()=>{
 expect(normalizeApiBaseUrl(String.raw`https:\\clinic.example.com/path/child///`)).toBe("https://clinic.example.com/path/child");
 expect(normalizeApiBaseUrl("https://clinic.example.com/path///")).toBe("https://clinic.example.com/path");
 expect(normalizeApiBaseUrl(" \t\n ")).toBe("");
});

it.each(["signin", "retired bearer"])("reports a body deadline to an unauthenticated %s consumer",async mode=>{
 clearSession();const body=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new TextEncoder().encode('{"partial":'));}});
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(body)));const outcome:{settled:boolean,value?:unknown,error?:unknown}={settled:false};const promise=mode==="signin"?auth.saltFor("https://clinic.example.com","clinician"):auth.logoutBearer("https://clinic.example.com","retired-token");
 void promise.then(value=>{outcome.settled=true;outcome.value=value;},error=>{outcome.settled=true;outcome.error=error;});for(let step=0;step<80;step++)await Promise.resolve();expect(outcome.settled).toBe(false);vi.advanceTimersByTime(15_000);for(let step=0;step<200;step++)await Promise.resolve();expect(outcome.settled).toBe(true);expect(outcome.value).toBeUndefined();expect(outcome.error).toMatchObject({name:"ApiError",status:0});expect(vi.getTimerCount()).toBe(0);
});

it("never reads the alternate body of a response that arrives after the header deadline",async()=>{
  let finishFetch!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { finishFetch = resolve; })));
  const outcome: { value?: unknown; error?: unknown } = {};
  void api.me().then(value => { outcome.value = value; }, error => { outcome.error = error; });
  const json = vi.fn(async () => ({ late: true }));
  const cancel = vi.fn(async () => {});
  try {
    await vi.advanceTimersByTimeAsync(15_000);
  } finally {
    finishFetch({ status: 200, ok: true, url: "https://clinic.example.com/api/v1/me", headers: new Headers(), body: { cancel }, json } as unknown as Response);
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(outcome.value).toBeUndefined();
  expect(outcome.error).toMatchObject({ name: "ApiError", status: 0, message: "request timed out after 15s" });
  expect(json).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["salt","logout"])("preserves the typed origin rejection before parsing an unauthenticated %s response",async mode=>{
 vi.stubGlobal("fetch",vi.fn(async()=>({status:200,ok:true,url:"https://another-origin.example/api/v1/auth",headers:new Headers(),json:async()=>({salt:"sealed"})} as unknown as Response)));
 const request=mode==="salt"?auth.saltFor("https://clinic.example.com","clinician"):api.logout();await expect(request).rejects.toMatchObject({name:"ApiError",status:0,message:"server redirected the request to a different origin"});
});

it("reports the native fetch deadline to an unauthenticated sign-in consumer",async()=>{
 clearSession();let release!:(response:Response)=>void;vi.stubGlobal("fetch",vi.fn((_url,init:RequestInit)=>new Promise<Response>((resolve,reject)=>{release=resolve;init.signal!.addEventListener("abort",()=>reject(new DOMException("The operation was aborted","AbortError")),{once:true});})));
 const outcome:{settled:boolean,error?:unknown}={settled:false};void auth.saltFor("https://clinic.example.com","clinician").then(()=>{outcome.settled=true;},error=>{outcome.settled=true;outcome.error=error;});
 try{vi.advanceTimersByTime(15_000);for(let step=0;step<100;step++)await Promise.resolve();expect(outcome.settled).toBe(true);expect(outcome.error).toMatchObject({name:"ApiError",status:0,message:"request timed out after 15s"});expect(vi.getTimerCount()).toBe(0);}finally{release(new Response('{}'));for(let step=0;step<20;step++)await Promise.resolve();}
});

function observeRequest<T>(pending: Promise<T>) {
  const outcome: { value?: T; error?: unknown } = {};
  void pending.then(value => { outcome.value = value; }, error => { outcome.error = error; });
  return outcome;
}

it("reports a fetch provider's rejection as a connection failure without waiting for the deadline", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("connection reset"); }));
  const outcome = observeRequest(api.me());
  await vi.advanceTimersByTimeAsync(0);

  expect(outcome.error).toMatchObject({ name: "ApiError", status: 0, message: "server unreachable — check your connection" });
  expect(outcome.value).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it("settles a retired request when the transport closes its session during dispatch", async () => {
  let releaseResponse!: (response: Response) => void;
  const pendingResponse = new Promise<Response>(resolve => { releaseResponse = resolve; });
  vi.stubGlobal("fetch", vi.fn((_url, init: RequestInit) => {
    clearSession();
    expect(init.signal?.aborted).toBe(true);
    return pendingResponse;
  }));
  const outcome = observeRequest(api.me());
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.error).toMatchObject({ name: "ApiError", status: 0, message: "session ended" });
    expect(outcome.value).toBeUndefined();
  } finally {
    releaseResponse(new Response('{}'));
    await vi.advanceTimersByTimeAsync(0);
  }
});

it("reports an unstable caseload after the service rejects two attempts", async () => {
  const calls: string[] = [];
  let releaseUnexpected!: (response: Response) => void;
  const unexpected = new Promise<Response>(resolve => { releaseUnexpected = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(url);
    if (calls.length > 2) return unexpected;
    return new Response('{"code":"collection_changed","detail":"The caseload has changed."}', { status: 409 });
  }));
  const outcome = observeRequest(api.patients());
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.map(url => new URL(url).searchParams.get("offset"))).toEqual(["0", "0"]);
    expect(outcome.error).toMatchObject({ name: "ApiError", status: 409, code: "collection_changed" });
    expect(outcome.value).toBeUndefined();
  } finally {
    releaseUnexpected(new Response('[]'));
    await vi.advanceTimersByTimeAsync(0);
  }
});

it("settles a sharing check using its response headers without starting a body reader", async () => {
  const consumed = vi.fn(async () => { throw new Error("A sharing check has only headers"); });
  vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => {
    expect(init.method).toBe("HEAD");
    return { status: 200, ok: true, headers: new Headers({ "X-Share-Voice": "false" }), json: consumed } as unknown as Response;
  }));
  const outcome = observeRequest(api.checkPatientSharing("patient"));
  await vi.advanceTimersByTimeAsync(0);

  expect(outcome).toEqual({ value: false });
  expect(consumed).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("reports session expiry when a sharing check's response locks the active session", async () => {
  setUnauthorizedHandler(clearSession);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
  const outcome = observeRequest(api.checkPatientSharing("patient"));
  await vi.advanceTimersByTimeAsync(0);

  expect(outcome.error).toMatchObject({ name: "ApiError", status: 0, message: "session ended" });
  expect(outcome.value).toBeUndefined();
});

it("retires a late native response with no body without an unhandled reader failure", async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const nativeThen = pending.then.bind(pending);
  const failedReactions: unknown[] = [];
  // The provider tracks delivery failures on its real response promise.
  // Observing each reaction keeps a broken consumer from escaping Vitest's normal assertions.
  pending.then = (onFulfilled, onRejected) => {
    const delivery = nativeThen(onFulfilled, onRejected);
    void delivery.catch(error => { failedReactions.push(error); });
    return delivery;
  };
  vi.stubGlobal("fetch", vi.fn(() => pending));
  const outcome = observeRequest(api.me());
  try {
    await vi.advanceTimersByTimeAsync(15_000);
    expect(outcome.error).toMatchObject({ name: "ApiError", status: 0, message: "request timed out after 15s" });
  } finally {
    release(new Response(null, { status: 204 }));
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(failedReactions).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("refuses to load a clinician profile with no active authenticated session", async () => {
  clearSession();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const outcome = observeRequest(api.me());
  await vi.advanceTimersByTimeAsync(0);

  expect(outcome.error).toMatchObject({ name: "ApiError", status: 0, message: "not signed in" });
  expect(fetch).not.toHaveBeenCalled();
});

it("sends the authenticated clinician profile request with its session bearer", async () => {
  const received: { authorization?: string | null; contentType?: string | null } = {};
  vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => {
    const headers = new Headers(init.headers);
    received.authorization = headers.get("Authorization");
    received.contentType = headers.get("Content-Type");
    return received.authorization === "Bearer bounded-consumer"
      ? Response.json({ username: "current-clinician" })
      : Response.json({ detail: "Sign-in required" }, { status: 401 });
  }));
  const outcome = observeRequest(api.me());
  await vi.advanceTimersByTimeAsync(0);

  expect(received).toEqual({ authorization: "Bearer bounded-consumer", contentType: "application/json" });
  expect(outcome).toEqual({ value: { username: "current-clinician" } });
});
