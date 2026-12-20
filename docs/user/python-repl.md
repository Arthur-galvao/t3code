# Python REPL

Python REPL mode gives an agent one persistent Python 3 interpreter per thread, started in the thread's working directory. Variables, imports and functions stay defined between calls, so the agent can read data once, keep helpers around, and reuse them in later steps. Ask for a reset when you want a clean interpreter.

Turn it on in **Settings → Tools → Python REPL mode**. It is on by default. The agent gets the `python` tool only in threads running in **Auto**, **Auto-accept edits** or **Full access**; it is unavailable in **Supervised** and Plan modes. On Claude, enabling it replaces the provider's built-in tools; other providers keep theirs alongside.

The value of a call's final expression is printed and kept in `_` for the next call. Very large values are summarized (their type, length or shape, and the start and end of their text) instead of printed in full, so one big list or table does not flood the conversation.

Agents use it for batched file reads, searches, log and data analysis, and verification. Long output is shortened, and very long output is kept aside so the agent can retrieve what it needs. When a call runs too long (120 seconds by default; the agent can pass `timeout_seconds` up to 3600 for long jobs), it is interrupted and its variables are kept; the interpreter restarts, losing them, only if the code ignores the interrupt or crashes, and the agent is told when that happens. `input()` is not available because stdin is closed, and on Windows multiprocessing may fail to spawn children.

## Code mode

Inside the REPL, `call_tool(name, arguments)` (or `tools.call(name, arguments)`) runs a T3 Code tool and returns its JSON result. That lets one Python call drive many tools, filter in Python, and print only the summary:

```python
rows = []
for query in ["retry budget", "timeout defaults"]:
    result = call_tool("memory_search", {"query": query})
    rows.extend(result.get("results", []))
print(len(rows), "matches")
```

A failed tool raises `ToolCallError` in Python, so you can catch it and continue. Only a curated set of read-first tools plus cheap durable writes (`memory_write`, `rsi_record_lesson`) is available this way; launchers, deleters, `tool_call` and `python` itself are refused. Each run allows up to 25 tool calls, each with a 120-second limit (capped by the time left in the Python call that made it), and very large results are shortened.

## Known limits

- Output written at the OS level (`os.write(1, ...)`, native libraries, child processes) and Python-level `print` travel through separate paths, so their relative order inside one call may differ from write order; both are captured.
- The memory watchdog (about 1.5 GiB) measures the interpreter process itself, not processes the code spawns; grandchildren started by code may outlive a forced restart on Windows.
- On macOS and BSD the memory reading uses the high-water mark instead of current memory, so it can trigger after the process has already shrunk.
- `input()` is unavailable by design. User code that deletes `builtins.input` or manipulates signals can defeat the guards; a reset recovers.
- A forced kill on timeout (used only when the code ignores the interrupt or holds the GIL) restarts the interpreter and loses variables; normal timeouts interrupt and keep them.
