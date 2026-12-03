import { runVisualChecks } from "../../tools/browser-visual-regressions.mjs";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url));
runVisualChecks(root, { update: process.argv.includes("--update") }).then(r => console.log(JSON.stringify(r))).catch(e => { console.error(e.stack); process.exitCode = 1; });
