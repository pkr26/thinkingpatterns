import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const mobile = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = spawnSync(process.execPath, [join(mobile, "node_modules/vitest/vitest.mjs"), "run", "--coverage.enabled=false"], {
  cwd: mobile, stdio: "inherit", env: { ...process.env, MOBILE_UPDATE_PUBLIC_SURFACES: "1" },
});
if (result.status !== 0) process.exit(result.status ?? 1);
