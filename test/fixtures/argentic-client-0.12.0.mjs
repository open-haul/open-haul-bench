// Argentic core: a small client and a tool loop. No dependencies, Node 22+.
// Argentic runs the agent loop; your code carries out the tool calls it asks for.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
export const defaultBaseUrl = 'https://api.getargentic.com';
/** A wake can run a long time, so a try waits five minutes, as Python's client does. */
export const defaultTimeoutMs = 300_000;
/**
 * The model from `ARGENTIC_MODEL_ID` plus `ARGENTIC_MODEL_PROVIDER` (a named endpoint) or `ARGENTIC_MODEL_BASE_URL` (any public https
 * OpenAI-compatible endpoint), and, optionally, `ARGENTIC_PRICE_IN` / `ARGENTIC_PRICE_OUT` in dollars per million tokens (only a spend limit needs them). There is no default model:
 * without `ARGENTIC_MODEL_ID` and one of the two it throws. A price is never guessed either: with neither price set the model carries no
 * `prices` (the API then uses its own price if it has one for that model, and refuses the call only if a spend limit needs one), one price without the other
 * throws, and so does a price that is not a number. A free model sets both to 0. `ARGENTIC_BASE_URL` is Argentic's own API, not the model's.
 */
export function modelFromEnv(e = process.env) {
    if (!e.ARGENTIC_MODEL_ID)
        throw new Error('Set ARGENTIC_MODEL_ID to the model you want, with ARGENTIC_MODEL_PROVIDER or ARGENTIC_MODEL_BASE_URL.');
    if (e.ARGENTIC_MODEL_PROVIDER && e.ARGENTIC_MODEL_BASE_URL)
        throw new Error('Set ARGENTIC_MODEL_PROVIDER or ARGENTIC_MODEL_BASE_URL, not both.');
    if (!e.ARGENTIC_MODEL_PROVIDER && !e.ARGENTIC_MODEL_BASE_URL)
        throw new Error('Set ARGENTIC_MODEL_PROVIDER (a named endpoint) or ARGENTIC_MODEL_BASE_URL (a public https OpenAI-compatible endpoint).');
    const where = e.ARGENTIC_MODEL_BASE_URL ? { base_url: e.ARGENTIC_MODEL_BASE_URL } : { provider: e.ARGENTIC_MODEL_PROVIDER };
    const prices = pricesFromEnv(e);
    return { ...where, id: e.ARGENTIC_MODEL_ID, ...(prices && { prices }) };
}
/** ARGENTIC_PRICE_IN and ARGENTIC_PRICE_OUT as numbers, or undefined when neither is set. One without the other, or a value that is not a price, throws. */
function pricesFromEnv(e) {
    const read = (name) => {
        const raw = e[name]?.trim();
        if (!raw)
            return undefined;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0)
            throw new Error(`${name} must be a number: the model's price in dollars per million tokens, such as 0.25 (0 for a free model). It is set to "${raw}".`);
        return n;
    };
    const input = read('ARGENTIC_PRICE_IN'), output = read('ARGENTIC_PRICE_OUT');
    if (input === undefined && output === undefined)
        return undefined;
    if (input === undefined || output === undefined)
        throw new Error(`Set both ARGENTIC_PRICE_IN and ARGENTIC_PRICE_OUT (dollars per million tokens, 0 for a free model): ${input === undefined ? 'ARGENTIC_PRICE_IN' : 'ARGENTIC_PRICE_OUT'} is not set.`);
    return { in: input, out: output };
}
const propKeys = ['type', 'description', 'enum'];
/** True when any top-level property is an object, or an array of objects (or of anything that is not a plain scalar). */
function isNested(schema) {
    const flat = ['string', 'number', 'integer', 'boolean'];
    return Object.values(schema?.properties ?? {}).some((p) => {
        if (p?.type === 'object' || p?.properties)
            return true;
        return p?.type === 'array' && p.items && !flat.includes(p.items.type);
    });
}
/**
 * Trim a JSON schema to the subset Argentic accepts: an object of string, number,
 * integer, boolean or array-of-those properties, with description, enum and required.
 * Framework extras ($schema, additionalProperties, title, defaults) are dropped.
 */
export function toArgenticSchema(schema) {
    // A nested argument (an object, or an array of objects) cannot be trimmed to the flat subset without losing what is inside it. The API reads such a schema as a
    // JSON Schema for the arguments, so it goes through as it is, less the framework's `$schema` marker.
    if (isNested(schema)) {
        const { $schema: _, ...rest } = schema;
        return rest;
    }
    const properties = {};
    for (const [name, prop] of Object.entries(schema?.properties ?? {})) {
        const out = {};
        for (const k of propKeys)
            if (prop[k] !== undefined)
                out[k] = prop[k];
        if (prop.type === 'array' && prop.items?.type)
            out.items = { type: prop.items.type };
        properties[name] = out;
    }
    const result = { type: 'object', properties };
    if (Array.isArray(schema?.required) && schema.required.length)
        result.required = schema.required;
    return result;
}
const DEDUPE_KEY_PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]{0,39})\}/g;
/**
 * Check a `dedupe_key` template the way the API does, so a mistake fails here with a clear message instead of as a refused wake.
 * `parameters` is the tool's JSON schema (before or after `toArgenticSchema`). Throws; returns nothing.
 */
export function checkDedupeKey(tool, template, parameters) {
    const who = `tool "${tool}": `;
    if (typeof template !== 'string')
        throw new Error(`${who}dedupe_key must be a string, such as "refund:{order_id}"`);
    if (template.length < 3 || template.length > 120)
        throw new Error(`${who}dedupe_key must be 3 to 120 characters`);
    if (!/^[A-Za-z0-9_:.\-{}]+$/.test(template))
        throw new Error(`${who}dedupe_key: letters, digits and _ : . - plus {argument} placeholders`);
    const names = [...template.matchAll(DEDUPE_KEY_PLACEHOLDER)].map((m) => m[1]);
    if (names.length === 0)
        throw new Error(`${who}dedupe_key needs at least one {argument}, such as "refund:{order_id}"`);
    if (/[{}]/.test(template.replace(DEDUPE_KEY_PLACEHOLDER, '')))
        throw new Error(`${who}dedupe_key has an unmatched brace`);
    const props = (parameters?.properties ?? {});
    const required = parameters?.required;
    for (const n of names) {
        const p = Object.hasOwn(props, n) ? props[n] : undefined;
        if (!p || p.type === 'array')
            throw new Error(`${who}dedupe_key {${n}} must be a string, number, integer or boolean property of this tool`);
        if (!Array.isArray(required) || !required.includes(n))
            throw new Error(`${who}dedupe_key {${n}} must be a required property, so every call has a key`);
    }
}
/** Set `dedupe_key` on tools by name (for the AI SDK and Mastra adapters, whose tools have nowhere to carry it). Throws on a name that is not a tool or a template the API would refuse. */
export function withDedupeKey(tools, dedupeKey) {
    if (!dedupeKey)
        return tools;
    const names = new Set(tools.map((t) => t.name));
    for (const k of Object.keys(dedupeKey))
        if (!names.has(k))
            throw new Error(`dedupeKey names "${k}", which is not one of the tools`);
    return tools.map((t) => {
        if (!Object.hasOwn(dedupeKey, t.name))
            return t;
        checkDedupeKey(t.name, dedupeKey[t.name], toArgenticSchema(t.parameters));
        return { ...t, dedupe_key: dedupeKey[t.name] };
    });
}
export class ArgenticError extends Error {
    status;
    body;
    constructor(message, status, body) {
        super(message);
        this.status = status;
        this.body = body;
        this.name = 'ArgenticError';
    }
}
/** True for a 400 whose detail names `results`: a server that does not know the field yet (strict body validation). */
function refusesResults(e) {
    if (!(e instanceof ArgenticError) || e.status !== 400)
        return false;
    const detail = e.body?.detail;
    if (detail === undefined)
        return false;
    return (typeof detail === 'string' ? detail : JSON.stringify(detail)).includes('results');
}
/** A next step for an error a first run tends to hit, or undefined. Examples print it instead of a stack trace. */
export function hintFor(e) {
    if (!(e instanceof ArgenticError))
        return undefined;
    const body = e.body;
    const code = body?.error;
    // What the API said went wrong, in its own words: the hint names the fix, and this names the cause (which provider, which model id, which field).
    const said = body?.detail === undefined ? '' : ` The API said: ${(typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail)).slice(0, 300)}`;
    if (e.status === 401)
        return 'Check ARGENTIC_API_KEY. A key only works on the API it was made for, so if you set ARGENTIC_BASE_URL, make the key in that dashboard.';
    if (code === 'model_key_required')
        return 'No model key was sent. Set MODEL_KEY to the key your model provider gave you.';
    if (code === 'model_key_rejected')
        return 'Your model provider refused MODEL_KEY. Check it is a key for the provider in the error.';
    if (code === 'bad_embed_key')
        return 'The API cannot use EMBED_KEY as sent: EMBED_PROVIDER is cohere (the default) or bedrock, EMBED_REGION goes with bedrock only, and the key has no spaces. Unset EMBED_KEY to go without it.';
    if (code === 'bad_model')
        return 'The model was refused. Check the provider name and the model id you gave: ARGENTIC_MODEL_PROVIDER or ARGENTIC_MODEL_BASE_URL, and ARGENTIC_MODEL_ID.' + said;
    if (code === 'prices_required')
        return 'A spend limit (limits.max_usd, or one your organization set) counts dollars, so Argentic needs this model\'s prices, and it does not guess them. Set ARGENTIC_PRICE_IN and ARGENTIC_PRICE_OUT to its prices in dollars per million tokens, or give prices in the model you pass (a free model is 0 and 0), or take the limit off: a call with no limit needs no prices.';
    if (code === 'idempotency_key_reused')
        return 'This run id (the idempotency key) was already used for a different request. To retry, send the same request again. For a new event, or after changing the request, use a new run id.';
    if (code === 'history_resent')
        return 'Send only the new event. Argentic already holds what this agent said and did, so a task that repeats it is refused.' + said;
    if (code === 'bad_request' && said.includes('model.prices'))
        return 'Prices are numbers, in dollars per million tokens, such as 0.25 (0 for a free model), not text.' + said;
    if (e.status === 402)
        return 'This organization has no agent steps left to run a wake. Open Billing in the dashboard at https://getargentic.com/platform/ to see what is left and add more.';
    if (e.status === 429)
        return 'Too many requests a minute for this key. Wait for the time in the error and run the same command again.';
    if (e.status === undefined || e.status >= 500)
        return 'The API did not answer. Run the same command again in a minute: it picks up where it stopped.';
    return undefined;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export class Argentic {
    apiKey;
    modelKey;
    embed;
    baseUrl;
    timeoutMs;
    doFetch;
    backoffMs;
    maxQueuedWaits;
    sleep;
    /** Set once a server has refused `results` as an unknown field; later wakes of this client leave it out. */
    resultsRefused = false;
    constructor(opts = {}) {
        this.apiKey = opts.apiKey ?? process.env.ARGENTIC_API_KEY ?? '';
        this.modelKey = opts.modelKey || process.env.MODEL_KEY || undefined;
        const embedKey = opts.embedKey || process.env.EMBED_KEY || undefined;
        const embedProvider = opts.embedProvider || process.env.EMBED_PROVIDER || undefined;
        const embedRegion = opts.embedRegion || process.env.EMBED_REGION || undefined;
        this.embed = embedKey
            ? { 'X-Embed-Key': embedKey, ...(embedProvider ? { 'X-Embed-Provider': embedProvider } : {}), ...(embedRegion ? { 'X-Embed-Region': embedRegion } : {}) }
            : {};
        this.timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
        this.baseUrl = (opts.baseUrl ?? process.env.ARGENTIC_BASE_URL ?? defaultBaseUrl).replace(/\/+$/, '');
        this.doFetch = opts.fetch ?? fetch;
        this.backoffMs = opts.backoffMs ?? [1000, 2000, 4000, 8000];
        this.maxQueuedWaits = opts.maxQueuedWaits ?? 60;
        this.sleep = opts.sleep ?? wait;
    }
    /**
     * Wake an agent with a message. Safe to call again with the same key:
     * a queued (409) answer waits and resends, a 5xx or network error retries
     * with backoff, and a reused key with a different body throws. If the server answers 400 and names `results`, it does
     * not know that field yet: the same wake goes out once more under the same key without `results`, and this client leaves
     * `results` out from then on.
     */
    async wake(agent, body, idempotencyKey) {
        const headers = {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
        };
        if (this.modelKey)
            headers['X-Model-Key'] = this.modelKey;
        Object.assign(headers, this.embed);
        const path = `/v1/agents/${encodeURIComponent(agent)}/wake`;
        const { results, ...rest } = body;
        // Without `results` the API reads them only from the message: a wake that has none says them in its text.
        const plain = results !== undefined && rest.message === undefined && !rest.fire_due ? { ...rest, message: 'Results of the tools you asked for:\n' + JSON.stringify(results) } : rest;
        let res;
        if (results === undefined || this.resultsRefused) {
            res = await this.send(path, JSON.stringify(plain), headers);
        }
        else {
            try {
                res = await this.send(path, JSON.stringify(body), headers);
            }
            catch (e) {
                if (!refusesResults(e))
                    throw e;
                this.resultsRefused = true;
                res = await this.send(path, JSON.stringify(plain), headers);
            }
        }
        const json = (await res.json());
        return { ...json, idempotentRepeat: res.headers.get('Idempotent-Repeat') === 'true' };
    }
    /** Run the free proof check on a wake. Spends nothing. */
    async verify(agent, wakeId) {
        const headers = { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' };
        const res = await this.send(`/v1/agents/${encodeURIComponent(agent)}/verify`, JSON.stringify({ wake: wakeId }), headers);
        const json = (await res.json());
        const turns = json.turns ?? [];
        const count = (pred) => turns.filter(pred).length;
        return {
            ...json,
            turns,
            matched: json.matched ?? count((t) => t.match === true),
            mismatched: json.mismatched ?? count((t) => t.match === false),
            unverifiable: json.unverifiable ?? count((t) => t.match === null),
        };
    }
    /** Plans of your agents whose wake_at has passed. Every wake answer already gives `wake_at`; this is for a scheduler that lost track. Read only; costs nothing. */
    async due(opts = {}) {
        const q = opts.limit === undefined ? '' : `?limit=${encodeURIComponent(String(opts.limit))}`;
        const res = await this.send(`/v1/due${q}`, undefined, this.plainHeaders(), 'GET');
        return (await res.json()).due ?? [];
    }
    /**
     * Declare an agent's tools once (at most 32). A wake that sends no `tools` uses them; a wake that does send `tools` uses
     * those instead. Replaces what was stored; an empty list clears it. Returns the stored tools.
     */
    async putTools(agent, tools) {
        const res = await this.send(`/v1/agents/${encodeURIComponent(agent)}/tools`, JSON.stringify({ tools }), { ...this.plainHeaders(), 'Content-Type': 'application/json' }, 'PUT');
        return (await res.json()).tools ?? [];
    }
    /** The tools stored for an agent with putTools(), or an empty list. */
    async tools(agent) {
        const res = await this.send(`/v1/agents/${encodeURIComponent(agent)}/tools`, undefined, this.plainHeaders(), 'GET');
        return (await res.json()).tools ?? [];
    }
    plainHeaders() {
        return { Authorization: `Bearer ${this.apiKey}` };
    }
    async send(path, body, headers, method = 'POST') {
        let failures = 0;
        let queued = 0;
        for (;;) {
            let res;
            let netError;
            try {
                res = await this.doFetch(this.baseUrl + path, {
                    method,
                    headers,
                    ...(body === undefined ? {} : { body }),
                    ...(this.timeoutMs > 0 ? { signal: AbortSignal.timeout(this.timeoutMs) } : {}),
                });
            }
            catch (e) {
                netError = e;
            }
            if (res && res.ok)
                return res;
            // 409 on a wake means queued behind another call.
            if (res && res.status === 409 && method === 'POST') {
                const info = (await res.json().catch(() => ({})));
                if (++queued > this.maxQueuedWaits)
                    throw new ArgenticError('still queued after waiting', 409, info);
                await this.sleep(Math.min(Math.max(info.retry_after ?? 1, 0), 5) * 1000);
                continue;
            }
            if (res && res.status < 500) {
                const info = await res.json().catch(() => undefined);
                const { error: code, detail } = (info ?? {});
                const more = detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
                throw new ArgenticError(`${res.status} ${code ?? res.statusText}${more}`, res.status, info);
            }
            // 5xx or network error: same request, same key.
            if (failures >= this.backoffMs.length) {
                const what = res ? `HTTP ${res.status}` : String(netError?.message ?? netError);
                throw new ArgenticError(`gave up after ${failures + 1} tries: ${what}`, res?.status);
            }
            await this.sleep(this.backoffMs[failures++]);
        }
    }
}
export class Ledger {
    path;
    entries = {};
    wakes = {};
    /**
     * With no `path` the ledger lives in memory only and nothing is written to disk. With one, a missing file starts an empty
     * ledger, and a file that cannot be read or parsed is set aside as `<path>.corrupt` and `onCorrupt` is told, because an
     * empty ledger means finished actions may run again. `onCorrupt` defaults to console.warn.
     */
    constructor(path, onCorrupt = (m) => console.warn(m)) {
        this.path = path;
        if (path === undefined)
            return;
        let text;
        try {
            text = readFileSync(path, 'utf8');
        }
        catch (e) {
            if (e.code === 'ENOENT')
                return;
            onCorrupt(`argentic: cannot read the ledger ${path} (${e.message}); starting empty, so finished actions may run again`);
            return;
        }
        try {
            const saved = JSON.parse(text);
            if (saved === null || typeof saved !== 'object' || Array.isArray(saved))
                throw new Error('not a JSON object');
            this.entries = saved.entries ?? {};
            this.wakes = saved.wakes ?? {};
        }
        catch (e) {
            this.entries = {};
            this.wakes = {};
            let kept = '';
            try {
                renameSync(path, `${path}.corrupt`);
                kept = `, the old file is kept as ${path}.corrupt`;
            }
            catch { }
            onCorrupt(`argentic: the ledger ${path} is not valid (${e.message}); starting empty, so finished actions may run again${kept}`);
        }
    }
    get(key) {
        return this.entries[key];
    }
    set(key, entry) {
        this.entries[key] = entry;
        this.save();
    }
    /** The stopped wake answered for this idempotency key, if one was kept. */
    getWake(key) {
        return this.wakes[key];
    }
    setWake(key, wake) {
        this.wakes[key] = wake;
        this.save();
    }
    /** Write temp file, then rename, so a crash never leaves half a ledger. */
    save() {
        if (this.path === undefined)
            return;
        mkdirSync(dirname(this.path) || '.', { recursive: true });
        const tmp = `${this.path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(Object.keys(this.wakes).length ? { entries: this.entries, wakes: this.wakes } : { entries: this.entries }, null, 2));
        renameSync(tmp, this.path);
    }
}
// ---------------------------------------------------------------------------
// run
/**
 * Throw this from a tool when the outcome is not known yet and the same call is safe to try again:
 * a network drop, a timeout, a provider that is down. run does not write it to the ledger,
 * so it stops the run. Run it again and the action is asked for again with the same key.
 */
export class RetryLater extends Error {
    cause;
    constructor(message, cause) {
        super(message);
        this.cause = cause;
        this.name = 'RetryLater';
    }
}
const safeKey = (s) => s.replace(/[^A-Za-z0-9\-_.:]/g, '-').slice(0, 128);
/**
 * A wake stopped by its turn or time limit leaves the agent mid-task. Its actions have not been answered, so the next
 * wake sends their results and the agent carries on from there with them, instead of the same key resuming it blind.
 */
const carriesOn = (s) => s === 'turn_cap' || s === 'time_cap';
export async function run(opts) {
    const { client, agent, tools } = opts;
    if (opts.fireDue ? opts.task !== undefined : opts.task === undefined)
        throw new Error('run: pass `task` (the new event) or `fireDue: true`, not both and not neither');
    const log = opts.log ?? ((line) => console.log(line));
    const maxSteps = opts.maxSteps ?? 8;
    const model = opts.model;
    const ledger = new Ledger(opts.ledgerPath);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const decls = tools.map(({ name, description, parameters, dedupe_key }) => {
        const schema = toArgenticSchema(parameters);
        if (dedupe_key !== undefined)
            checkDedupeKey(name, dedupe_key, schema);
        return { name, description: description || name, parameters: schema, ...(dedupe_key !== undefined && { dedupe_key }) };
    });
    const wakes = [];
    let message = opts.task;
    let reply = '';
    let wakeAt = null;
    let spentUsd = 0;
    let status = 'max_steps';
    let steps = 0;
    let executed = 0;
    const structured = opts.structuredResults ?? true;
    let pending = [];
    for (let step = 0; step < maxSteps; step++) {
        const key = safeKey(`${opts.runId}.${step}`);
        // A follow-up wake sends the results as `results` and nothing else: the agent reads each as its call's result, so the text would say it twice.
        const answers = structured && step > 0 && pending.length > 0;
        const body = step === 0 && opts.fireDue ? { fire_due: true, model, tools: decls } : answers ? { results: pending, model, tools: decls } : { message, model, tools: decls };
        if (opts.schedule)
            body.schedule = true;
        opts.onWakeStart?.({ step });
        if (opts.system)
            body.system = opts.system;
        if (opts.limits)
            body.limits = opts.limits;
        // A stopped wake kept in the ledger is not asked again: its actions get their results under the next key.
        const kept = ledger.getWake(key);
        const res = kept ? { ...kept, idempotentRepeat: true } : await client.wake(agent, body, key);
        if (!kept && carriesOn(res.status) && res.actions?.length) {
            const { idempotentRepeat: _, ...answer } = res;
            ledger.setWake(key, answer);
        }
        steps = step + 1;
        if (res.wake_id)
            wakes.push(res.wake_id); // a `fireDue` wake with nothing due has none
        reply = res.reply ?? '';
        spentUsd += res.spent_usd ?? 0;
        status = res.status;
        wakeAt = res.wake_at ?? null;
        log(`step ${step}: wake ${res.wake_id ?? '(nothing due)'} ${res.status}${kept ? ' (stopped answer kept in the ledger)' : res.idempotentRepeat ? ' (stored answer sent again)' : ''}`);
        opts.onWake?.({ step, wakeId: res.wake_id, status: res.status, repeated: !!res.idempotentRepeat });
        const actions = res.actions ?? [];
        const results = [];
        for (const action of actions) {
            const ledgerKey = `${agent}:${action.position}`;
            const done = ledger.get(ledgerKey);
            if (done) {
                log(`skip position ${action.position} ${action.tool}: already done before`);
                opts.onSkip?.({ tool: action.tool, position: action.position });
                results.push({ tool: action.tool, position: action.position, result: done.result });
                continue;
            }
            const tool = byName.get(action.tool);
            let result;
            if (!tool) {
                result = { error: 'unknown tool' };
            }
            else {
                try {
                    result = await tool.execute(action.args ?? {}, { position: action.position, idempotencyKey: ledgerKey });
                }
                catch (e) {
                    if (e instanceof RetryLater)
                        throw e;
                    result = { error: e instanceof Error ? e.message : String(e) };
                }
            }
            ledger.set(ledgerKey, { tool: action.tool, args: action.args ?? {}, result: result ?? null, at: new Date().toISOString() });
            executed++;
            log(`ran position ${action.position} ${action.tool}`);
            results.push({ tool: action.tool, position: action.position, result: ledger.get(ledgerKey).result });
            opts.onAction?.({ tool: action.tool, position: action.position, executed });
            if (opts.crashAfterActions && executed >= opts.crashAfterActions) {
                log(`simulating a crash after ${executed} action(s)`);
                process.kill(process.pid, 'SIGKILL');
            }
        }
        if (actions.length === 0 || !(res.status === 'done' || carriesOn(res.status)))
            break;
        message = 'Results of the tools you asked for:\n' + JSON.stringify(results);
        pending = results.map(({ position, result }) => ({ position, result }));
    }
    return { reply, wakes, steps, status, spentUsd, wakeAt };
}
