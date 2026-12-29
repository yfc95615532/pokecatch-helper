"use strict";

const poolURL = chrome.runtime.getURL("pool.html");
const pending = new Map();
let starting = null;

// All simultaneous tabs share one offscreen document. Check again after a
// service worker restart, since the document can outlive the worker.
function ensurePool() {
  if (!starting) {
    starting = (async () => {
      const contexts = await chrome.runtime.getContexts({
        contextTypes:["OFFSCREEN_DOCUMENT"], documentUrls:[poolURL]
      });
      if (!contexts.length) {
        await chrome.offscreen.createDocument({
          url:"pool.html", reasons:["WORKERS"],
          justification:"使用扩展自带的本地后台线程计算游戏配队，无需打开标签页。"
        });
      }
    })().finally(() => { starting = null; });
  }
  return starting;
}

function sessionFor(sender, token) {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
      sender.tab.id < 0 || typeof sender.documentId !== "string" ||
      !/^[0-9a-f-]{1,64}$/i.test(sender.documentId) ||
      typeof token !== "string" || !/^[0-9a-f-]{36}$/i.test(token)) return null;
  let url;
  try { url = new URL(sender.url); } catch { return null; }
  if (url.protocol !== "https:" || url.port || url.origin !== sender.origin ||
      !(url.hostname === "pokecatch-online.app" || url.hostname.endsWith(".pokecatch-online.pages.dev"))) return null;
  return sender.tab.id + ":" + sender.documentId + ":" + token;
}

function forward(session, op, id, input) {
  return chrome.runtime.sendMessage({target:"pkc-pool", session, op, id, input});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Do not claim the response channel of a message intended for the pool.
  if (msg?.target !== "pkc-background") return false;
  const {op, id, input, token} = msg;
  const session = sessionFor(sender, token);
  if (!session || !Number.isSafeInteger(id) || id <= 0 ||
      !["ping","run","cancel","close"].includes(op)) return false;
  const key = session + ":" + id;
  if (op === "cancel" || op === "close") {
    for (const [name, task] of pending) {
      if (task.session === session && (op === "close" || name === key)) task.cancel();
    }
    // Closing or cancelling must not start an offscreen document.
    forward(session, op, id).catch(() => {});
    sendResponse(null);
    return false;
  }
  if (pending.size >= 64 || pending.has(key)) {
    sendResponse({id, ok:false, error:"后台计算繁忙"});
    return false;
  }
  const task = {session};
  function finish(reply) {
    if (pending.get(key) !== task) return;
    pending.delete(key);
    clearTimeout(task.timer);
    sendResponse(reply);
  }
  task.cancel = () => finish({id, ok:false, error:"计算已取消"});
  pending.set(key, task);
  task.timer = setTimeout(() => {
    finish({id, ok:false, error:"后台计算超时"});
    forward(session, "cancel", id).catch(() => {});
  }, op === "ping" ? 15000 : 60000);

  (async () => {
    await ensurePool();
    if (pending.get(key) !== task) return;
    const reply = await forward(session, op, id, op === "run" ? input : undefined);
    if (reply?.id !== id || typeof reply.ok !== "boolean") throw new Error();
    finish(reply);
  })().catch(() => finish({id, ok:false, error:"扩展后台不可用"}));
  return true;
});
