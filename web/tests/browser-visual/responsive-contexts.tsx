import { createRoot } from "react-dom/client";
import { setSession } from "../../src/api/client";
import { buildAad } from "../../src/crypto/aad";
import { encrypt, toBase64 } from "../../src/crypto/core";
import { encryptEntry } from "../../src/crypto/patient";
import { applyLanguagePref, loadFullCatalogs, t } from "../../src/strings";
import {
  AppFrame,
  BottomNav,
  MoreMenu,
  NavTabs,
  type NavItem,
  type MoreMenuItem,
} from "../../src/ui";
import { vault } from "../../src/vault";
import { EntryView } from "../../src/views/Entry";
import { HistoryView } from "../../src/views/History";
import { LoginView } from "../../src/views/LoginView";
import { MeasuresView } from "../../src/views/Measures";

async function showViews() {
  const locale =
    new URL(location.href).searchParams.get("language") === "es" ? "es" : "en";
  applyLanguagePref(locale);
  await loadFullCatalogs(locale);
  const owner = "f7bcb005-e1e4-4090-b3ef-6bf4b5601185";
  const key = crypto.getRandomValues(new Uint8Array(32));
  vault.unlock(
    { authKey: crypto.getRandomValues(new Uint8Array(32)), dataKey: key },
    owner,
  );
  setSession("synthetic-visual-session", owner, "visual-patient");
  const year = new Date().getFullYear();
  const firstSunday = 1 + ((7 - new Date(year, 8, 1).getDay()) % 7);
  const entries = await Promise.all(
    [firstSunday, 30].map(async (number) => {
      const id = crypto.randomUUID(),
        day = year + "-09-" + String(number).padStart(2, "0");
      const { blobB64 } = await encryptEntry(
        key,
        owner,
        id,
        "This is an isolated visual fixture. ".repeat(10),
        day + "T10:00:00Z",
        1,
        undefined,
        1,
      );
      return {
        id,
        client_entry_id: id,
        entry_date: day,
        content_version: 1,
        blob: blobB64,
      };
    }),
  );
  const measures = await Promise.all(
    ["phq9", "phq9", "gad7", "phq2"].map(async (name, i) => {
      const id = crypto.randomUUID();
      const data = new TextEncoder().encode(
        JSON.stringify({ v: 1, measure: name, score: [1, 2, 8, 1][i] }),
      );
      const blob = await encrypt(key, data, buildAad("measure", owner, id));
      return {
        id,
        client_measure_id: id,
        measure_date: "2026-10-0" + Math.min(i + 1, 3),
        blob: toBase64(blob),
      };
    }),
  );
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = async (resource, options) => {
    const url = new URL(
      resource instanceof Request ? resource.url : resource.toString(),
      location.href,
    );
    if (url.origin === location.origin && url.pathname.startsWith("/api/v1/")) {
      const data = url.pathname.endsWith("/measures")
        ? measures
        : url.pathname.endsWith("/entries")
          ? entries
          : [];
      return Response.json(data);
    }
    return fetchOriginal(resource, options);
  };
  const noop = () => undefined;
  const primary: NavItem[] = [
    { id: "today", icon: "home", label: t("nav.today") },
    { id: "history", icon: "book", label: t("nav.history") },
    { id: "patterns", icon: "sparkles", label: t("nav.patterns") },
    { id: "question", icon: "help", label: t("nav.question") },
  ];
  const menu: MoreMenuItem[] = [
    { id: "measures", icon: "clipboard", label: t("nav.measures") },
    { id: "safetyplan", icon: "heart", label: t("nav.safetyPlan") },
    { id: "share", icon: "share", label: t("nav.share") },
    { id: "settings", icon: "sliders", label: t("nav.settings") },
    { id: "privacy", icon: "shield", label: t("nav.privacy") },
    { id: "signout", icon: "logout", label: t("nav.signOut"), danger: true },
  ];
  const route = new URL(location.href).searchParams.get("route") || "history";
  const more = (up = false) => (
    <MoreMenu
      label={t("nav.more")}
      items={menu}
      activeIds={[]}
      onSelect={noop}
      up={up}
    />
  );
  const view =
    route === "entry" ? (
      <EntryView onSaved={noop} />
    ) : route === "measures" ? (
      <MeasuresView onCrisis={noop} />
    ) : (
      <HistoryView />
    );
  // The shipping application keeps signed-in views in a flex column, and
  // its sign-in branch is separate from that navigation and bottom bar.
  createRoot(document.getElementById("root")!).render(
    <AppFrame title="Fathom" onCrisis={noop}>
      {route === "login" ? (
        <div className="view-enter" id="login">
          <LoginView onSuccess={noop} />
        </div>
      ) : (
        <>
          <div
            className="view-enter"
            id={route}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--space-4)",
            }}
          >
            <div className="nav-row row row--wrap row--between">
              <NavTabs items={primary} activeId={route} onSelect={noop} />
              {more()}
            </div>
            {view}
          </div>
          <BottomNav
            items={primary}
            activeId={route}
            onSelect={noop}
            more={more(true)}
          />
        </>
      )}
    </AppFrame>,
  );
}
void showViews().catch((error: unknown) => {
  document.body.dataset.fixtureError = String(error);
});
