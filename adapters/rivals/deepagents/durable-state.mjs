// Durable state for the Deep Agents memory arm: LangGraph's own SQLite checkpointer plus a write-through copy of the memory store, in ONE sqlite file inside the run folder.
// Why: the arm used MemorySaver, which keeps every step's checkpoint in RAM. The agent's `messages` are a delta channel (small per checkpoint), but the package's offloaded files (the history it summarizes, tool results
// over 20,000 tokens) sit in the graph's `files` channel under the default StateBackend, and a full copy of that channel goes into EVERY checkpoint. After the first summarization each step re-wrote the growing
// files: the Nov 28 5-day run was killed by the container's RAM (node at 13.4 GB, exit 137) at 96% of the shift after $16.98; a stub of the same run holds 4.4 GB of checkpoints after 4,500 calls. This module fixes the cause:
//   - the vendor's documented persistent checkpointer (@langchain/langgraph-checkpoint-sqlite, "SqliteSaver"): state survives a process restart and RAM is not the ledger;
//   - once a checkpoint has a successor, the `files` channel is removed from that older checkpoint (a plain channel: only the newest checkpoint's copy is ever read back). Nothing else is deleted: `messages` is stored as
//     deltas against earlier checkpoints, so removing whole old checkpoints is NOT safe (it empties the transcript on resume; test/31 caught it), and this arm uses no time travel;
//   - the memory store (/memories/AGENTS.md) is written through to a table in the same file, so a resume gets the agent's notes back.
// The graph's live state, and so every request the model receives, is untouched (test/31 compares them byte for byte against MemorySaver). The file stays about the size of one transcript, small enough for the bench's checkpoint step to copy to S3.
// Known limit of a restart: the package's token-estimate correction (`tokenEstimationMultiplier`, learned from the first overflow) lives in the middleware's memory, so after a resume it starts again at 1.
import { join } from "node:path";
import { mkdirSync } from "node:fs";

export async function openDurableState({ dir, req, file = "da-state.sqlite" }) {
  mkdirSync(dir, { recursive: true });
  const { SqliteSaver } = await import(req.resolve("@langchain/langgraph-checkpoint-sqlite"));
  const { InMemoryStore } = await import(req.resolve("@langchain/langgraph"));
  const path = join(dir, file);

  class FilesStrippedSaver extends SqliteSaver {
    async put(config, checkpoint, metadata) {
      const out = await super.put(config, checkpoint, metadata);
      const parent = config.configurable?.checkpoint_id;
      if (parent) this.db.prepare("UPDATE checkpoints SET checkpoint = CAST(json_remove(CAST(checkpoint AS TEXT), '$.channel_values.files') AS BLOB) WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? AND type = 'json'").run(config.configurable.thread_id, config.configurable.checkpoint_ns ?? "", parent);
      return out;
    }
  }
  const Database = (await import(req.resolve("better-sqlite3"))).default;
  const saver = new FilesStrippedSaver(new Database(path));
  saver.setup();
  const db = saver.db;
  db.exec("CREATE TABLE IF NOT EXISTS da_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS da_memory (ns TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (ns, k))");
  const meta = (k) => db.prepare("SELECT v FROM da_meta WHERE k = ?").get(k)?.v ?? null;
  const setMeta = (k, v) => db.prepare("INSERT OR REPLACE INTO da_meta (k, v) VALUES (?, ?)").run(k, v);

  class DurableStore extends InMemoryStore {
    restoring = false;
    putOperation(op) {
      super.putOperation(op);
      if (this.restoring) return;
      const ns = JSON.stringify(op.namespace);
      if (op.value === null) db.prepare("DELETE FROM da_memory WHERE ns = ? AND k = ?").run(ns, op.key);
      else db.prepare("INSERT OR REPLACE INTO da_memory (ns, k, v) VALUES (?, ?, ?)").run(ns, op.key, JSON.stringify(op.value));
    }
  }
  const store = new DurableStore();
  store.restoring = true;
  for (const r of db.prepare("SELECT ns, k, v FROM da_memory").all()) store.putOperation({ namespace: JSON.parse(r.ns), key: r.k, value: JSON.parse(r.v) });
  store.restoring = false;

  let threadId = meta("thread_id");
  const resumed = threadId !== null && !!db.prepare("SELECT 1 FROM checkpoints WHERE thread_id = ? LIMIT 1").get(threadId);
  if (threadId === null) { threadId = `longshift-${Date.now()}`; setMeta("thread_id", threadId); }
  return {
    saver, store, threadId, resumed, path,
    // fold the write-ahead log into the main file so the single file is complete and safe to copy (call from the bench's checkpoint step)
    flush() { db.pragma("wal_checkpoint(TRUNCATE)"); },
    bytes() { try { return db.prepare("SELECT page_count * page_size AS b FROM pragma_page_count, pragma_page_size").get().b; } catch { return null; } },
    close() { try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch { /* closing anyway */ } db.close(); },
  };
}
