import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HTML_PATH = join(__dirname, "dashboard.html");

export function renderDashboardHtml() {
  return readFileSync(HTML_PATH, "utf8");
}
