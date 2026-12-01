// Shared Cohere Embed v4 client for Amazon Bedrock, so every system that needs embeddings in this benchmark calls the same model the same way.
// It is the request the Argentic engine makes (agent-lab hosted/src/embedder.ts, bedrock_embedder): InvokeModel on `cohere.embed-v4:0`, us-east-1, 1024-number float vectors,
// Cohere's two modes (`search_document` for stored text, `search_query` for a question), up to 96 texts a call, `truncate: RIGHT`, each vector made unit length here.
//   import { bedrockEmbedder } from "../../tools/bedrock-embed.mjs";   const emb = bedrockEmbedder();   const vecs = await emb.embed(["text"], "doc");
// env: AWS_BEARER_TOKEN_BEDROCK (a Bedrock API key; when absent the request is sent unsigned, which is right only behind a proxy that adds the AWS credential),
//      AWS_REGION (default us-east-1), BEDROCK_ENDPOINT (tests: a fake server; the key is only ever sent to bedrock-runtime.<region>.amazonaws.com or a loopback address). No dependencies. It never logs a text or the key.
// Usage is counted (calls, characters, a price estimate at the list price, $0.12 per million tokens at 4 characters a token) and `describe()` is what an adapter writes into run.json.
// Embedding spend is not part of `--cap-usd` (that meter counts model requests): read it from `describe().usage` and from the AWS bill.
export const COHERE_V4 = "cohere.embed-v4:0", BATCH = 96, USD_PER_MTOK = 0.12;

const unit = (v) => { const o = Float32Array.from(v, (x) => (Number.isFinite(x) ? x : 0)), n = Math.hypot(...o) || 1; return o.map((x) => x / n); };

export function bedrockEmbedder({ region = process.env.AWS_REGION ?? "us-east-1", modelId = COHERE_V4, dim = 1024, token = process.env.AWS_BEARER_TOKEN_BEDROCK, endpoint = process.env.BEDROCK_ENDPOINT, fetchImpl = fetch, timeoutMs = 30_000, retries = 8, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (![256, 512, 1024, 1536].includes(dim)) throw new Error("bedrock embedder: the dimension is 256, 512, 1024 or 1536");
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Error(`bedrock embedder: ${JSON.stringify(region)} is not a region`);
  const url = `${(endpoint ?? `https://bedrock-runtime.${region}.amazonaws.com`).replace(/\/$/, "")}/model/${encodeURIComponent(modelId)}/invoke`;
  const host = new URL(url).hostname;
  if (token && !(/^(127\.0\.0\.1|localhost|\[::1\])$/.test(host) || /^bedrock-runtime(-fips)?\.[a-z0-9-]+\.amazonaws\.com$/.test(host))) throw new Error(`bedrock embedder: refusing to send the Bedrock key to ${host}`);
  const usage = { calls: 0, retries: 0, texts: 0, chars: 0 };
  async function once(texts, as) {
    const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ texts, input_type: as === "query" ? "search_query" : "search_document", embedding_types: ["float"], output_dimension: dim, truncate: "RIGHT" }), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) { const e = new Error(`bedrock embeddings ${res.status}`); e.status = res.status; throw e; }
    const v = (await res.json()).embeddings?.float;
    if (!Array.isArray(v) || v.length !== texts.length || v.some((x) => !Array.isArray(x) || x.length !== dim)) throw new Error("bedrock embeddings answered with the wrong shape");
    return v.map(unit);
  }
  return {
    model: `${modelId}@${dim}:float`, batch: BATCH,
    async embed(texts, as = "doc") {
      const out = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const part = texts.slice(i, i + BATCH);
        for (let a = 0; ; a++) {
          try { out.push(...await once(part, as)); break; }
          catch (e) { const st = e.status ?? 0; if (a >= retries || !(st === 429 || st >= 500 || e.name === "TimeoutError")) throw e; usage.retries++; await sleep(Math.min(15_000, 1_000 * 2 ** a)); }
        }
        usage.calls++; usage.texts += part.length; usage.chars += part.reduce((n, t) => n + t.length, 0);
      }
      return out;
    },
    usage: () => ({ ...usage, est_usd: (usage.chars / 4) * USD_PER_MTOK / 1e6 }),
    describe: () => ({ provider: "bedrock", model_id: modelId, region, dimension: dim, vector: "float, unit length", input_types: "search_document / search_query", truncate: "RIGHT", batch: BATCH, price_usd_per_mtok: USD_PER_MTOK, usage: { ...usage, est_usd: (usage.chars / 4) * USD_PER_MTOK / 1e6 } }),
  };
}
