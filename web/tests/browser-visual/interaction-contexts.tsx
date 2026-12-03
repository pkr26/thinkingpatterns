import { createRoot } from "react-dom/client";
import { applyLanguagePref, loadFullCatalogs, t } from "../../src/strings";
import { AppFrame, Card, PillNote } from "../../src/ui";
async function showGrantConfirmation() {
  await loadFullCatalogs();
  await applyLanguagePref("en");
  const name = "Ana Ruiz";
  createRoot(document.getElementById("root")!).render(
    <AppFrame title="Fathom" onCrisis={() => undefined}>
      <Card title={t("share.webGrantsTitle")}>
        <PillNote role="status" tone="ok" icon="check">
          {t("share.webGrantedStatus", { name })}
        </PillNote>
      </Card>
    </AppFrame>,
  );
}
if (new URL(location.href).searchParams.get("route") === "grant")
  void showGrantConfirmation();
else void import("./responsive-contexts");
