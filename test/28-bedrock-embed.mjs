// Free, offline: the shared Cohere Embed v4 client sends the request the Argentic engine sends, and fails loudly on a wrong answer.
import http from "node:http";
import { bedrockEmbedder, COHERE_V4 } from "../tools/bedrock-embed.mjs";
import { check, done } from "./kit.mjs";

const seen = []; let failNext = 0;
const server = http.createServer(async (req, res) => {
  let b = ""; for await (const c of req) b += c; const j = JSON.parse(b); seen.push({ url: req.url, auth: req.headers.authorization ?? null, body: j });
  if (failNext > 0) { failNext--; res.writeHead(429, { "content-type": "application/json" }); return res.end("{}"); }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ embeddings: { float: j.texts.map((t, i) => Array.from({ length: j.output_dimension }, (_, k) => (k === i % j.output_dimension ? 3 : 4))) } }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const emb = bedrockEmbedder({ endpoint, token: "tok", sleep: async () => {} });

const v = await emb.embed(["a", "b"], "query");
check("the model is Cohere Embed v4 at 1024 floats", emb.model === "cohere.embed-v4:0@1024:float" && COHERE_V4 === "cohere.embed-v4:0");
check("the request is InvokeModel on that model with the Argentic engine's body", seen[0].url === "/model/cohere.embed-v4%3A0/invoke" && seen[0].auth === "Bearer tok" && seen[0].body.input_type === "search_query" && seen[0].body.output_dimension === 1024 && seen[0].body.truncate === "RIGHT" && seen[0].body.embedding_types[0] === "float");
check("vectors come back unit length", v.length === 2 && Math.abs(Math.hypot(...v[0]) - 1) < 1e-5);
await emb.embed(["x"], "doc"); check("stored text uses search_document", seen.at(-1).body.input_type === "search_document");
await emb.embed(Array.from({ length: 200 }, (_, i) => `t${i}`)); check("200 texts go in batches of at most 96", seen.slice(-3).map((s) => s.body.texts.length).join() === "96,96,8");
failNext = 2; const n0 = seen.length; await emb.embed(["r"]); check("a 429 is retried and counted", seen.length - n0 === 3 && emb.usage().retries === 2);
const d = emb.describe(); check("describe() names the model, region and usage for run.json", d.model_id === COHERE_V4 && d.region === "us-east-1" && d.dimension === 1024 && d.usage.calls >= 5 && d.usage.est_usd > 0);
let bad = null; try { bedrockEmbedder({ dim: 384 }); } catch (e) { bad = e; } check("a dimension the model lacks is refused", !!bad);
let leak = null; try { bedrockEmbedder({ endpoint: "https://evil.example.com", token: "t" }); } catch (e) { leak = e; } check("the key is never sent to a host other than Bedrock or loopback", /refusing to send/.test(String(leak?.message)));
let wrong = null; const shortSrv = http.createServer((q, r) => { r.writeHead(200); r.end(JSON.stringify({ embeddings: { float: [[1, 2]] } })); }); await new Promise((r) => shortSrv.listen(0, "127.0.0.1", r));
try { await bedrockEmbedder({ endpoint: `http://127.0.0.1:${shortSrv.address().port}`, token: "t" }).embed(["a"]); } catch (e) { wrong = e; } check("a wrong-shaped answer is an error, never a silent bad vector", /wrong shape/.test(String(wrong?.message)));
server.close(); shortSrv.close(); done();
