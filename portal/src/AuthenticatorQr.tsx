import { lazy, Suspense } from "react";
import { Note } from "./ui";

const QrImage = lazy(() => import("./TotpQr").then(
  module => ({ default: module.TotpQr }),
  () => ({ default: () => <Note>QR code unavailable. Enter the setup secret in your authenticator app.</Note> }),
));

export function AuthenticatorQr({ uri }: { uri: string }): React.JSX.Element {
  return (
    <Suspense fallback={<Note role="status">Generating the authenticator QR code on this device…</Note>}>
      <QrImage uri={uri} />
    </Suspense>
  );
}
