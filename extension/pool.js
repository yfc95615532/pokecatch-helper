'use strict';

// This offscreen document owns the workers. Each game tab has an independent
// session, so two tabs may safely use the same numeric request IDs.
const BUILD = '4683d5b759';
const LIMIT = Math.min(4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) / 2)));
const slots = Array.from({length: LIMIT}, () => ({thread: null, ready: false, task: null, timer: 0}));
const sessions = new Map();
const pings = new Set();
const queue = [];
let idleTimer = 0;

function release(slot) {
  clearTimeout(slot.timer);
  if (slot.thread) {
    slot.thread.onmessage = slot.thread.onerror = slot.thread.onmessageerror = null;
    slot.thread.terminate();
  }
  slot.thread = null;
  slot.ready = false;
  slot.task = null;
}

function respond(task, value) {
  try { task.reply({id: task.id, ...value}); } catch { /* Tab already closed. */ }
}

function finish(task, value) {
  const requests = sessions.get(task.session);
  if (requests?.get(task.id) !== task) return;
  requests.delete(task.id);
  if (!requests.size) sessions.delete(task.session);
  pings.delete(task);
  if (task.slot) {
    clearTimeout(task.slot.timer);
    task.slot.task = null;
    task.slot = null;
  }
  respond(task, value);
}

function failSlot(slot, error) {
  // Retry a running worker once, without endlessly retrying a broken startup.
  const restart = slot.ready;
  if (slot.task) finish(slot.task, {ok: false, error});
  release(slot);
  if (restart) launch(slot);
  pump();
}

function launch(slot) {
  let worker;
  try {
    worker = new Worker('worker.js');
  } catch {
    return;
  }
  slot.thread = worker;
  slot.timer = setTimeout(() => {
    if (slot.thread === worker && !slot.ready) failSlot(slot, '后台线程启动超时');
  }, 12000);
  worker.onerror = () => {
    if (slot.thread === worker) failSlot(slot, '后台计算线程发生错误');
  };
  worker.onmessageerror = () => {
    if (slot.thread === worker) failSlot(slot, '无法读取后台结果');
  };
  worker.onmessage = ({data}) => {
    if (slot.thread !== worker) return;
    if (!slot.ready) {
      if (data?.type !== 'ready') return failSlot(slot, '后台计算自检失败');
      clearTimeout(slot.timer);
      slot.ready = true;
    } else {
      const task = slot.task;
      if (!task || task.id !== data?.id) return;
      finish(task, data.type === 'result' ? {ok: true, result: data.result} :
        {ok: false, error: '本次请求计算失败'});
    }
    pump();
  };
}

function pump() {
  const workers = slots.filter(slot => slot.ready).length;
  if (!slots.some(slot => slot.thread && !slot.ready)) {
    for (const task of pings) {
      finish(task, workers ? {ok: true, workers, build: BUILD} : {ok: false, error: '后台线程启动或自检失败'});
    }
    if (!workers) {
      for (const task of queue.splice(0)) finish(task, {ok: false, error: '后台计算不可用'});
    }
  }
  for (const slot of slots) {
    while (queue.length && slot.ready && !slot.task) {
      const task = queue.shift();
      slot.task = task;
      task.slot = slot;
      // Queued work has no runtime deadline until it starts on this worker.
      slot.timer = setTimeout(() => {
        if (slot.task === task) failSlot(slot, '后台计算超时');
      }, 45000);
      try {
        slot.thread.postMessage({id: task.id, input: task.input});
      } catch {
        finish(task, {ok: false, error: '无法传递计算参数'});
      }
    }
  }
  if (!sessions.size && !idleTimer && slots.some(slot => slot.thread)) {
    idleTimer = setTimeout(() => {
      idleTimer = 0;
      if (!sessions.size) slots.forEach(release);
    }, 120000);
  }
}

function cancel(task) {
  if (!task) return;
  const slot = task.slot;
  if (!slot && !pings.has(task)) {
    const index = queue.indexOf(task);
    if (index >= 0) queue.splice(index, 1);
  }
  finish(task, {ok: false, error: '任务已取消'});
  if (slot) {
    release(slot);
    launch(slot);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id || sender.tab || message?.target !== 'pkc-pool') return false;
  const {id, session, op, input} = message;
  if (typeof session !== 'string' || !session || !Number.isSafeInteger(id) || id <= 0 ||
      !['ping', 'run', 'cancel', 'close'].includes(op)) return false;
  const requests = sessions.get(session);
  const task = {id, session, reply: sendResponse, input, slot: null};
  if (op === 'cancel' || op === 'close') {
    if (op === 'cancel') cancel(requests?.get(id));
    else if (requests) for (const item of [...requests.values()]) cancel(item);
    pump();
    respond(task, {ok: true});
    return true;
  }
  if (op === 'run' && (!input || typeof input !== 'object' || Array.isArray(input))) {
    respond(task, {ok: false, error: '缺少计算参数'});
    return true;
  }
  if (requests?.has(id)) {
    respond(task, {ok: false, error: '重复的请求编号'});
    return true;
  }
  clearTimeout(idleTimer);
  idleTimer = 0;
  if (!requests) sessions.set(session, new Map());
  sessions.get(session).set(id, task);
  if (op === 'ping') pings.add(task);
  else queue.push(task);
  if (!slots.some(slot => slot.thread)) slots.forEach(launch);
  pump();
  return true;
});
