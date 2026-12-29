(() => {
  "use strict";
  if (window !== window.top || location.protocol !== "https:" || location.port ||
      !(location.hostname === "pokecatch-online.app" || location.hostname.endsWith(".pokecatch-online.pages.dev"))) return;

  const modes = /^(recommend|simulate)(_(raid|tower|candy|underground|bloc))?$/;
  const connections = new Set();
  const maxActive = 8;
  const maxTasks = 256;
  const maxInput = 4 * 1024 * 1024;
  const maxTotal = 32 * 1024 * 1024;
  let total = 0;

  function attach(port) {
    const token = crypto.randomUUID();
    const tasks = new Map();
    const queued = [];
    let active = 0, closed = false;

    function send(op, id, input) {
      try {
        return chrome.runtime.sendMessage({target:"pkc-background", token, op, id, input});
      } catch (error) { return Promise.reject(error); }
    }
    function fail(id, error) {
      port.postMessage({id, ok:false, error});
    }
    function drop(task) {
      tasks.delete(task.id);
      total -= task.size;
      if (task.running) active--;
      else {
        const index = queued.indexOf(task);
        if (index >= 0) queued.splice(index, 1);
      }
    }
    function finish(task, reply) {
      if (closed || tasks.get(task.id) !== task) return;
      drop(task);
      if (reply?.id === task.id && typeof reply.ok === "boolean") port.postMessage(reply);
      else fail(task.id, "计算扩展未响应");
      pump();
    }
    function pump() {
      while (!closed && queued.length && active < maxActive) {
        const task = queued.shift();
        task.running = true;
        active++;
        send(task.op, task.id, task.input).then(reply => finish(task, reply), () => finish(task, null));
      }
    }
    function close(id = 1) {
      if (closed) return;
      closed = true;
      connections.delete(close);
      for (const task of tasks.values()) total -= task.size;
      tasks.clear();
      queued.length = 0;
      send("close", id).catch(() => {});
      port.close();
    }
    connections.add(close);
    port.onmessageerror = () => close();
    port.onmessage = ({data}) => {
      if (closed || !data || typeof data !== "object") return;
      const {op, id, input} = data;
      if (!Number.isSafeInteger(id) || id <= 0) return;
      if (op === "close") return close(id);
      if (op === "cancel") {
        const task = tasks.get(id);
        if (!task) return;
        drop(task);
        if (task.running) send("cancel", id).catch(() => {});
        pump();
        return;
      }
      if (op !== "ping" && op !== "run") return;
      if (tasks.has(id)) return;
      if (tasks.size >= maxTasks) return fail(id, "计算队列已满");
      let size = 0;
      if (op === "run") {
        if (!input || typeof input !== "object" || Array.isArray(input) ||
            typeof input.mode !== "string" || !modes.test(input.mode)) return fail(id, "不支持的计算请求");
        try { size = JSON.stringify(input).length; }
        catch { return fail(id, "计算参数格式错误"); }
        if (size > maxInput || total + size > maxTotal) return fail(id, "计算数据量过大");
      }
      total += size;
      const task = {op, id, input:op === "run" ? input : undefined, size, running:false};
      tasks.set(id, task);
      if (op === "ping") queued.unshift(task);
      else queued.push(task);
      pump();
    };
  }

  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== location.origin ||
        event.data?.channel !== "pkc-compute-v1" || event.data.op !== "connect" ||
        event.ports?.length !== 1) return;
    const port = event.ports[0];
    if (!(port instanceof MessagePort)) return;
    if (connections.size >= 2) { port.close(); return; }
    attach(port);
  });
  window.addEventListener("pagehide", () => {
    for (const close of connections) close();
  });
})();
