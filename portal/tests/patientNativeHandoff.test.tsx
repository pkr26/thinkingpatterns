// @vitest-environment jsdom
import {act,useLayoutEffect} from "react";
import {createRoot,type Root} from "react-dom/client";
import {afterEach,expect,it,vi} from "vitest";
vi.mock("../src/api",async importOriginal=>{const actual=await importOriginal<typeof import("../src/api")>();return {...actual,api:{...actual.api,checkPatientSharing:vi.fn(async():Promise<boolean|null>=>true),patientInsights:vi.fn(async()=>({phase:"insight",blob:"authenticated",state_seq:7,active_days:45,streak:3,days_remaining:0})),notes:vi.fn(async()=>({notes:[],nextOffset:null})),patientMeasures:vi.fn(async()=>({measures:[],nextOffset:null})),patientEntries:vi.fn(async()=>({entries:[],nextOffset:null}))}};});
vi.mock("../src/crypto",async importOriginal=>{const actual=await importOriginal<typeof import("../src/crypto")>();return {...actual,unwrapPatientDataKey:vi.fn(async(_key:CryptoKey,_ephemeral:string,_wrapped:string)=>new Uint8Array(32)),decryptEntry:vi.fn(async()=>({text:"work evidence",sentiment:0.7})),decryptInsights:vi.fn(async()=>({state_seq:7,stats:{patterns:[{kind:"temporal",label:"work",occurrences:4,confidence:0.8,detail:{pattern_pid:"temporal:work",evidence_dates:["2026-09-01"]}}]}}))};});
const {PatientView}=await import("../src/views/PatientView"),{api,ApiError}=await import("../src/api");
const {unwrapPatientDataKey}=await import("../src/crypto");
const {ViewBoundary}=await import("../src/ErrorBoundary");
const session={userId:"native-handoff-therapist",username:"doctor",noteKey:new Uint8Array(32),noteKeyV2:new Uint8Array(32),privateKey:{} as CryptoKey,publicKeyB64:"public"};
const patient={user_id:"native-handoff-patient",username:"patient",status:"active",granted_at:"2026-09-01",revoked_at:null,ephemeral_pub:"public",wrapped_key:"sealed"};
let root:Root|undefined;
afterEach(async()=>{await act(async()=>root?.unmount());root=undefined;document.body.replaceChildren();vi.clearAllMocks();});
/** App.followHistory can replace the same keyed patient's row after a genuine
 * popstate access-list fetch. Observe that public DOM commit before passive
 * load effects: a still-present native evidence control must not audit a read
 * against a now-keyless grant, even during this browser event handoff. */
it.each(["ephemeral_pub","wrapped_key"] as const)("refuses an audited evidence read during native same-chart handoff without %s",async field=>{
 (globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const container=document.createElement("div");document.body.append(container);const auditedReads:string[]=[];vi.mocked(api.patientEntries).mockImplementation(async id=>{auditedReads.push(id);return {entries:[],nextOffset:null};});let admitted=0;const committedBeforePassive:string[]=[];
 function NativeChart({row,click}:{row:import("../src/api").Patient;click:boolean}){useLayoutEffect(()=>{if(!click)return;const button=[...container.querySelectorAll("button")].find(node=>node.textContent==="See the evidence");expect(button).toBeDefined();expect(button!.disabled).toBe(false);admitted++;button!.click();committedBeforePassive.push(container.textContent??"");},[row,click]);return <PatientView patient={row} session={session} onBack={()=>{}}/>;}
 root=createRoot(container);await act(async()=>root!.render(<NativeChart row={patient} click={false}/>));await vi.waitFor(()=>expect([...container.querySelectorAll("button")].some(node=>node.textContent==="See the evidence")).toBe(true));await act(async()=>root!.render(<NativeChart row={{...patient,[field]:null}} click={true}/>));expect(admitted).toBe(1);expect(auditedReads).toEqual([]);expect(committedBeforePassive).toHaveLength(1);expect(committedBeforePassive[0]).not.toContain("this consent carries no key material");expect(container.textContent).toContain("this consent carries no key material");expect([...container.querySelectorAll("button")].some(node=>node.textContent==="See the evidence")).toBe(false);
});

it.each(["ephemeral_pub", "wrapped_key"] as const)("does not submit incomplete key material when a recording survives into the same-chart %s handoff", async field => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const withVoice = { ...patient, share_voice: true };
  vi.mocked(api.patientEntries).mockResolvedValueOnce({
    entries: [{
      id: "native-handoff-entry", client_entry_id: "handoff-entry", entry_date: "2026-09-01",
      received_at: "2026-09-01", blob: "authenticated", audio: { attachment_id: "native-handoff-audio", expires_at: "2099-01-01" },
    }],
    nextOffset: null,
  });
  vi.mocked(unwrapPatientDataKey).mockImplementation(async (_privateKey, ephemeral, wrapped) => {
    if (!ephemeral || !wrapped) throw new Error("Missing consent key material");
    return new Uint8Array(32);
  });
  const control = (label: string) => [...container.querySelectorAll("button")].find(button => button.textContent === label);
  let clicked = false;
  function NativeChart({row, pressRecording}: { row: import("../src/api").Patient; pressRecording: boolean }) {
    useLayoutEffect(() => {
      if (!pressRecording) return;
      const playback = control("play recording");
      expect(playback?.disabled).toBe(false);
      playback?.click();
      clicked = true;
    }, [row, pressRecording]);
    return <PatientView patient={row} session={session} onBack={() => {}} />;
  }
  root = createRoot(container);
  await act(async () => root!.render(<NativeChart row={withVoice} pressRecording={false} />));
  await vi.waitFor(() => expect(control("See the evidence")).toBeDefined());
  await act(async () => control("See the evidence")!.click());
  await vi.waitFor(() => expect(control("play recording")).toBeDefined());
  vi.mocked(unwrapPatientDataKey).mockClear();
  await act(async () => root!.render(<NativeChart row={{ ...withVoice, [field]: null }} pressRecording />));
  expect(clicked).toBe(true);
  expect(unwrapPatientDataKey, "The newly committed chart cannot submit a partial consent key to crypto").not.toHaveBeenCalled();
  expect(container.querySelector("audio")).toBeNull();
});

it("renders initial chart loading without a stale diagnostic or Retry action", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  let firstCommit = "";
  let initialAlert: Element | null | undefined;
  function NativeChart() {
    useLayoutEffect(() => {
      firstCommit = container.textContent ?? "";
      initialAlert = container.querySelector("[role=alert]");
    }, []);
    return <PatientView patient={patient} session={session} onBack={() => {}} />;
  }
  root = createRoot(container);
  await act(async () => root!.render(<NativeChart />));
  expect(firstCommit).toContain("Loading decrypted patterns");
  expect(initialAlert).toBeNull();
  expect(firstCommit).not.toContain("Retry loading this patient");
});

it("opens a complete empty clinical record through the portal's chart boundary", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(
    <ViewBoundary resetKey={patient.user_id}>
      <PatientView patient={{ ...patient, status: "revoked" }} session={session} onBack={() => {}} />
    </ViewBoundary>,
  ));
  expect(container.textContent).toContain("This patient stopped sharing.");
  expect(container.textContent).toContain("No notes yet.");
  expect(container.querySelector("[role=alert]")).toBeNull();
});

it("honors confirmed sharing revocation even while an older chart commit still has controls", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const original = Object.getOwnPropertyDescriptor(document, "hidden");
  let hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  try {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let reject!: (error: unknown) => void;
    vi.mocked(api.checkPatientSharing).mockImplementationOnce(() => new Promise((_resolve, decline) => { reject = decline; }));
    root = createRoot(container);
    await act(async () => root!.render(<PatientView patient={patient} session={session} onBack={() => {}} />));
    const evidence = [...container.querySelectorAll("button")].find(button => button.textContent === "See the evidence");
    expect(evidence).toBeDefined();
    // A periodic sharing request leaves the committed controls usable while waiting for its reply.
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.checkPatientSharing).toHaveBeenCalledOnce();
    await act(async () => {
      reject(new ApiError(404, "Sharing ended"));
      await Promise.resolve();
      const committed = [...container.querySelectorAll("button")].find(button => button.textContent === "See the evidence");
      expect(committed?.disabled).toBe(false);
      committed?.click();
      hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(api.patientEntries).not.toHaveBeenCalled();
    expect(container.textContent).toContain("This patient stopped sharing.");
    expect(container.textContent).not.toContain("Checking whether this patient is still sharing.");
  } finally {
    await act(async () => root?.unmount());
    root = undefined;
    vi.useRealTimers();
    if (original) Object.defineProperty(document, "hidden", original);
    else Reflect.deleteProperty(document, "hidden");
  }
});
