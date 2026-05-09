import { loadConfig } from "../config.js";
import { CodexRunner } from "../codex/runner.js";

const config = loadConfig();
const runner = new CodexRunner(config.codex);
const prompt =
  process.argv.slice(2).join(" ") ||
  "请用一句中文回复：qq-codex-bridge 的 Codex 后端调用正常。";

const result = await runner.run(prompt);
if (result.exitCode !== 0) {
  console.error(result.stderr);
  process.exitCode = result.exitCode;
}

console.log(result.text);
