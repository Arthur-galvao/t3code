// CDP smoke test for a packaged desktop build: node fork-desktop-smoke.mjs [cdp-port]
// Exits 0 when the app renders cleanly, 1 when nothing renders and 2 on a runtime exception.

const port = process.argv[2] ?? "9339";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let page;
for (let attempt = 0; attempt < 60 && !page; attempt += 1) {
  await sleep(1000);
  try {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    page = targets.find((target) => target.type === "page");
  } catch {
    // DevTools endpoint is not up yet.
  }
}
if (!page) {
  console.log("NO PAGE");
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = () => reject(new Error("websocket connection failed"));
}).catch((error) => {
  console.log(error.message);
  process.exit(1);
});

let nextId = 0;
const pending = new Map();
const exceptions = [];
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id) {
    pending.get(message.id)?.(message.result);
    pending.delete(message.id);
  } else if (message.method === "Runtime.exceptionThrown") {
    const details = message.params.exceptionDetails;
    exceptions.push(details.exception?.description ?? details.text);
  }
};

const send = (method, params = {}) =>
  new Promise((resolve) => {
    pending.set(++nextId, resolve);
    ws.send(JSON.stringify({ id: nextId, method, params }));
  });
const evaluate = async (expression) =>
  (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }))?.result
    ?.value;

await send("Runtime.enable");

// Wait for the app shell to mount.
for (let attempt = 0; attempt < 60; attempt += 1) {
  const count = (await evaluate("document.getElementById('root')?.childElementCount ?? 0")) || 0;
  if (count > 0) break;
  await sleep(500);
}

const click = (pattern) =>
  evaluate(`(() => {
    const element = [...document.querySelectorAll('button,a,[role=button]')].find((candidate) => ${pattern}.test(candidate.innerText.trim()));
    element?.click();
    return element?.innerText ?? null;
  })()`);

console.log("skip:", await click(/^skip for now$/i));
await sleep(3000);
console.log("url:", await evaluate("location.href"));

await evaluate("location.hash = '/settings/threads'; 1");
await sleep(5000);

const rootCount = (await evaluate("document.getElementById('root')?.childElementCount ?? 0")) || 0;
console.log("root children:", rootCount);
console.log("exceptions:", exceptions.length, exceptions.slice(0, 5));

ws.close();
if (exceptions.length > 0) process.exit(2);
if (rootCount < 1) process.exit(1);
process.exit(0);
