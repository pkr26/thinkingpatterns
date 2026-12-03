import { createRoot } from "react-dom/client";
import { AppFrame } from "../../src/ui";
import { applyLanguagePref, loadFullCatalogs } from "../../src/strings";
import { Onboarding } from "../../src/views/Onboarding";
import { SettingsView } from "../../src/views/Settings";
import { setSession } from "../../src/api/client";
import { vault } from "../../src/vault";

async function show(route: string) {
  await loadFullCatalogs("en");
  applyLanguagePref("en");
  if (route === "access-log") {
    const owner = "f7bcb005-e1e4-4090-b3ef-6bf4b5601185";
    vault.unlock(
      {
        authKey: crypto.getRandomValues(new Uint8Array(32)),
        dataKey: crypto.getRandomValues(new Uint8Array(32)),
      },
      owner,
    );
    setSession("synthetic-visual-session", owner, "visual-patient");
    const original = window.fetch.bind(window);
    window.fetch = async (resource, options) => {
      const url = new URL(
        resource instanceof Request ? resource.url : resource.toString(),
        location.href,
      );
      if (
        url.origin !== location.origin ||
        !url.pathname.startsWith("/api/v1/")
      )
        return original(resource, options);
      if (url.pathname.endsWith("/account/access-log"))
        return Response.json([
          { at: "2026-12-02T09:31:14Z", action: "read", actor: "self" },
        ]);
      return new Response(null, { status: 503 });
    };
  }
  createRoot(document.getElementById("root")!).render(
    <AppFrame title="Fathom" onCrisis={() => undefined}>
      {route === "access-log" ? (
        <SettingsView onLockdown={() => undefined} />
      ) : (
        <Onboarding onDone={() => undefined} />
      )}
    </AppFrame>,
  );
}
const route = new URL(location.href).searchParams.get("route") || "";
if (route === "first-run" || route === "access-log") void show(route);
else void import("./responsive-contexts");
