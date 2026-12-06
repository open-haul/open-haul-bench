// Test helper (not a test): runs the Argentic entry once, in its own process, against the fake engine, with the published client 0.12.0 vendored in test/fixtures. A test kills this process to prove a run resumes.
//   node test/resume-driver.mjs '<json options for runArgentic>'
import { runArgentic } from "../adapters/argentic.mjs";
import * as clientModule from "./fixtures/argentic-client-0.12.0.mjs";
const o = JSON.parse(process.argv[2]);
await runArgentic({ apiKey: "test-key", modelKey: "test-model-key", quiet: true, clientModule: { ...clientModule, version: "0.12.0" }, providerWaitMs: 50, ...o });
process.exit(process.exitCode ?? 0);
