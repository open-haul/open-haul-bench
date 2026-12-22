# Deep Agents memory arm: what differs from LangChain's defaults

This covers `deepagents-memory.mjs` at the versions in this folder's lockfile (deepagents 1.17.1, langchain 1.6.8, @langchain/anthropic 1.6.6, @langchain/langgraph 1.7.5).

## Differences

| setting | LangChain default | this arm | why |
|---|---|---|---|
| Context window | 1,000,000 tokens for Claude Haiku 5.5, so [summarization](https://docs.langchain.com/oss/javascript/deepagents/context-engineering) starts at 850,000 | the model profile is set to `RIVAL_WINDOW` (200,000 in the published run), and the meter refuses larger requests | the run's window condition |
| Thinking block binding | not set | `drop_block`, added by the local Bedrock shim | without it the API rejects a request after a summary with a 400 on a thinking block signature. It is an API setting, not a Deep Agents option |
| Persistent memory | none | the documented [`memory` option](https://docs.langchain.com/oss/javascript/deepagents/long-term-memory) on a [`CompositeBackend`](https://docs.langchain.com/oss/javascript/deepagents/backends) with a `StoreBackend`, an in-memory store, one static namespace and a one-line seed | LangChain's documented way to keep memory |
| Checkpointer | none | SQLite saver with sync durability; older checkpoints drop their copy of `files` | so a stopped run can resume and a long run fits in memory. `test/31` checks that the requests are unchanged |
| Recursion limit | 10,000 | 100,000 | a five-day shift takes more graph steps |
| Harness | none | the world's tools; a short user message when the model ends a turn without a tool call (at most 80); the spend meter; a journal of tool calls | what the bench needs to drive a framework through a shift |
| Hosting | [LangSmith is recommended for production](https://docs.langchain.com/oss/javascript/deepagents/going-to-production) | the library, run locally, calling Amazon Bedrock | the bench runs the framework, not a hosted service |

## Left at the default

Reply limit, retries (6), temperature (unset), summary prompt, summary trigger and keep fractions (85% and 10% of the window above), tool result offload, the todo and `task` tools, and Anthropic prompt caching.

For the reply limit, [`ChatAnthropic` 1.6.6](https://www.npmjs.com/package/@langchain/anthropic/v/1.6.6) has no entry for Claude Haiku 5.5 and falls back to 4,096 output tokens. Version 1.6.10, the newest on December 22, 2026, does the same. LangChain's Python package takes its default from the model profile instead, which is 128,000 for this model. Runs published before that date set `maxTokens: 2048`.
