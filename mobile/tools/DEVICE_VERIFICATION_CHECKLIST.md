# On-device verification checklist

Run each applicable row on the signed release candidate installed through the
intended distribution channel. Use dedicated iOS and Android devices with
synthetic accounts, entries, and Health records. Use a staging HTTPS backend
and a second test origin for the offline queue check. Biometric re-enrollment
and reinstall require devices the operator can reset.

Record the identity of the installed build and resulting evidence for each
platform. Attach the output of `npm run verify:native-release` from `mobile/`
for the same source revision. Keep signing credentials in the release team's
approved store. If a check fails, record the observation and hold the candidate
until the corrected build passes it. Record the reason for any inapplicable row.

| Record | iOS | Android |
| --- | --- | --- |
| Commit, app version, and build number | | |
| Signed artifact SHA-256 or distribution build ID | | |
| Bundle or application ID and signing team or certificate fingerprint | | |
| Install channel, device model, and OS build | | |
| Staging API origin and synthetic account ID | | |
| Operator and date | | |

Exercise an Android 24 device and a device on the current Android API for the
supported security controls. Check Health authorization on iOS 18 or newer;
on a supported pre-18 device, check the unavailable-state behavior in row 7.

---

## 1. Biometry-current-set: the data-key wrap dies on biometry re-enrollment

The biometric data-key wrap (`src/biometricUnlock.ts`) requests
`BIOMETRY_CURRENT_SET` (Keychain access control / Keystore-bound
invalidation). Contract: re-enrolling ANY biometric on the device must
invalidate the wrap, and the app must fall back to the password unlock
path — never a crash, never a stale wrap that still opens.

**iOS (Face/Touch ID):**

1. Sign in, unlock once, then enable biometric unlock in Settings
   (password card → enable).
2. Kill the app, relaunch, reach the unlock gate, unlock with biometry —
   confirms the wrap works BEFORE invalidating it.
3. Go to iOS Settings → Face ID & Passcode → Reset Face ID (or enroll a
   different fingerprint under Touch ID), then relaunch MindPattern and
   reach the unlock gate.
4. Attempt the biometric unlock affordance.

Expected: the wrap is refused by the OS (prompt fails or the option
reports unavailable); the PASSWORD unlock path still opens the vault;
no crash; the Settings biometric toggle honestly reflects that the wrap
is gone (re-enabling it is possible after unlocking).

Actual result: ______________________________________________________

**Android (fingerprint/face):**

1. Sign in, unlock once, enable biometric unlock in Settings; relaunch
   and confirm biometric unlock works.
2. System Settings → Security → delete ALL enrolled fingerprints (or
   enroll a new one), relaunch MindPattern, reach the unlock gate.
3. Attempt biometric unlock.

Expected: Keystore invalidates the key bound to the old biometry set —
the prompt fails or the option reports unavailable; password unlock
still works; no crash.

Actual result: ______________________________________________________

Verified by: ____________________  Date: ____________________

## 2. Uninstall / reinstall — nothing survives that should not

1. Sign in, unlock, write one entry, enable the reminder and (if
   available) biometric unlock, and note the server URL shown at login.
2. Uninstall the app (do NOT delete the account). Reinstall, launch.
3. Attempt to sign in with the same username/password.

Expected: the app behaves as a FRESH install — the sign-in screen shows
the configured server URL (re-enter or re-select it as this build
requires), sign-in succeeds, and the journal written in step 1 decrypts
after unlock (it re-syncs from the server). The session device key, the
biometric wrap, the cached salt, the offline queue, the mood log and the
reminder preference do NOT carry over: no offline unlock offer, no
biometric unlock toggle left on, no reminder fires without re-enabling.
`allowBackup=false` (Android) and the `ThisDeviceOnly` Keychain class
(iOS) are exactly what this row exercises.

Actual result: ______________________________________________________

Verified by: ____________________  Date: ____________________

## 3. Daily reminder: exactly ONE notification survives N restarts

Pins the duplicate-reminder fix (2026-09-26 audit item 1): the reminder is
scheduled under a stable notification id with cancel-before-create, so
repeated session starts must converge to one schedule, not stack.

1. Begin a few minutes before an available preset. Enable the daily reminder
   in **Settings → Remind me** and choose that preset.
2. Force-quit and relaunch the app FIVE times (each start reconciles the
   schedule — `reminderSync.syncReminderSchedule`).
3. iOS: Settings → Notifications → MindPattern shows the pending style
   only; wait past the chosen time. Android: the notification drawer at
   the chosen time.
4. Also change the reminder time once and let it fire again.

Expected: exactly ONE reminder fires at the chosen time (not two, not
five — the pre-fix bug stacked one schedule per restart); after the time
change the reminder fires at the NEW time only. Toggling the reminder
off stops all future delivery.

Actual result: ______________________________________________________

Verified by: ____________________  Date: ____________________

## 4. Android screenshot and recents protection

`MainActivity` sets `FLAG_SECURE` across the app.

1. Open History, open any entry (decrypted journal content on screen).
2. Take a screenshot (power + volume-down).
3. Background the app and inspect the recents/app-switcher carousel.
4. Repeat 1–3 on the login screen (no decrypted content).

The OS blocks the screenshot. The recents thumbnail stays blank or shows the
system placeholder on both screens.

Actual result (Android): ____________________________________________

Verified by: ____________________  Date: ____________________

## 5. Offline queue flush on foreground

1. Sign in, unlock, then enable airplane mode.
2. Write and save TWO entries — each shows the quiet "saved offline"
   status; the offline queue now holds both (ciphertext only).
3. Keep the app foregrounded, disable airplane mode.
4. Background the app, wait 10 seconds, foreground it.

Expected: foregrounding triggers the reconnect flush
(`flushQueueOnReconnect`); both entries upload; the History screen
(after pull/load) shows them; the queue is empty afterwards. A second
foreground cycle uploads nothing new. With a wrong/changed server URL
selected in between, the queued rows must REFUSE to send (origin pin)
and stay queued rather than ride the new origin.

Actual result: ______________________________________________________

Verified by: ____________________  Date: ____________________

## 6. iOS app switcher, recording, and mirroring

1. Open an entry with synthetic text and enter the app switcher. Check the
   preview, then return and confirm the entry is visible and interactive again.
2. Start a system screen recording, return to the entry, and then switch away
   and back while recording. End recording and confirm the entry returns.
3. Inspect the saved recording for exposed text. Repeat the foreground
   transition while Screen Mirroring is active if a dedicated receiver is
   available.

The app switcher shows an opaque cover. While recording or mirroring, the cover
remains opaque through background and foreground transitions. Stopping capture
restores the foreground entry and leaves the app-switcher protection active.

Actual result: ______________________________________________________

Verified by: ____________________  Date: ____________________

## 7. iOS State of Mind write permission

1. Check Health before enabling **Mirror mood check-ins to the Health app**.
   Save an explicit check-in with mirroring off and confirm the Health sample
   count stays unchanged.
2. Enable mirroring and deny access at the OS prompt. Confirm the app explains
   the denial and keeps the preference. Save another explicit check-in and
   confirm the sample count stays unchanged.
3. Grant State of Mind write access in Health. Save one explicit check-in and
   confirm a single app-sourced sample at the expected time. Save a journal
   entry with a text-derived mood estimate and confirm the sample count stays
   unchanged. Confirm the app requested only State of Mind write access.
4. Revoke write access in Health. Save another explicit check-in and confirm it
   remains available in the app and the Health sample count stays unchanged.
   Regrant permission, switch mirroring off, and repeat. The prior sample
   remains in Health.
5. On iOS 16 or 17, verify the setting explains that State of Mind requires
   iOS 18 or later and local check-ins still work without a Health prompt.

Actual result: ______________________________________________________

Verified by: ____________________  Date: ____________________

## 8. Notification permission and check-in delivery

1. On iOS and Android 33 or later, sign in on a fresh install and confirm
   startup leaves notification access untouched. Enable a reminder, deny OS
   access, and confirm the app reports the denial and keeps the preference
   visible. On older Android, check blocked delivery using OS notification
   settings.
2. Grant notification access in OS settings and enable the check-in reminder
   on an account with no prior wellbeing questionnaire. Confirm the chosen
   cadence persists after reopening the app. At the next scheduled delivery,
   confirm exactly one check-in notification with generic text. Tap it and
   complete the check-in flow after unlocking.
3. Turn off the check-in reminder and confirm its future delivery stops. Repeat
   after sign-out or switching to a second test account and confirm the retired
   account's notifications are cleared.

Actual result: ______________________________________________________

Verified by: ____________________  Date: ____________________

---

Record a pass for every applicable row before approving distribution. Attach the
completed checklist and supporting results to the release record.
