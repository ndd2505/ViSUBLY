// Where each library video was left off, kept on the PC and shared by the PC player, the iPhone Remote and the
// TV app (TV decision 6, 10/12). Kho videos keep their own positions inside the vault and never come here.
//
// File: user-data/watch-state.json { v: 1, items: { <libraryId>: { path, name, position, duration, watched,
// updatedAt, device } }, hidden: [<libraryId>] }. Positions in the first 10 s or the last min(15 s, 10 %) are not
// kept (same rule as the iPhone Remote had): near the end the video counts as watched and leaves "Xem tiếp".
//
// hidden: library videos put into the Kho (waiting in its queue or already in, original kept). Their entry is
// dropped and nothing is saved for them any more, on any device. Only the id (a hash of the path) is kept, so the
// file never names a video that went into the vault. An import that is cancelled or fails shows them again.
"use strict";

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { readJsonFile, keepAside, writeJsonAtomic } = require("./safe-json");

const MAX_ITEMS = 400;
const MAX_HIDDEN = 5000;
const SAVE_DELAY_MS = 1500;
const HEAD_SEC = 10;

function tailSeconds(duration) {
  return Math.min(15, duration * 0.1);
}

function createWatchState({ file, log = () => {} }) {
  const events = new EventEmitter();
  let items = {};
  let hidden = new Set(); // insertion order = oldest first
  let timer = null;
  // Written only when something changed (QA-11, 16/12): the quit of a second instance, or a run that could not read
  // the file, never writes an empty list over the positions of every device.
  let dirty = false;

  const read = readJsonFile(file);
  const data = read.data;
  if (data && data.v === 1 && data.items && typeof data.items === "object") items = data.items;
  if (data && Array.isArray(data.hidden)) hidden = new Set(data.hidden.filter((id) => typeof id === "string"));
  if (read.error) {
    const kept = read.busy ? "" : keepAside(file);
    log("warn", `"Xem tiếp" file unreadable (${read.error.code || read.error.message})${kept ? `; kept as ${path.basename(kept)}` : ""}.`);
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!dirty) return;
    try {
      writeJsonAtomic(file, { v: 1, items, hidden: [...hidden] });
      dirty = false;
    } catch (error) {
      log("warn", `Watch state not saved: ${error.message}`);
    }
  }

  function scheduleSave() {
    dirty = true;
    if (!timer) timer = setTimeout(flush, SAVE_DELAY_MS);
  }

  function prune() {
    const keys = Object.keys(items);
    if (keys.length <= MAX_ITEMS) return;
    keys.sort((a, b) => String(items[b].updatedAt || "").localeCompare(String(items[a].updatedAt || "")));
    for (const key of keys.slice(MAX_ITEMS)) delete items[key];
  }

  function get(id) {
    const entry = hidden.has(id) ? null : items[id];
    return entry ? { id, ...entry } : null;
  }

  /** The video went into the Kho queue: out of "Xem tiếp" everywhere, and no new position is kept for it. */
  function hide(id) {
    if (!id || typeof id !== "string") return;
    hidden.delete(id);
    hidden.add(id);
    while (hidden.size > MAX_HIDDEN) hidden.delete(hidden.values().next().value);
    const had = Boolean(items[id]);
    delete items[id];
    scheduleSave();
    if (had) events.emit("changed", { id });
  }

  /** Its import was cancelled or failed: it is a plain library video again. */
  function unhide(id) {
    if (!hidden.delete(id)) return;
    scheduleSave();
  }

  const isHidden = (id) => hidden.has(id);

  /**
   * Saves a position. watched=true (or a position in the tail) marks it watched and clears the position;
   * a position in the first 10 s keeps only a watched mark if there was one.
   */
  function save({ id, path: filePath, name, position, duration, watched, device }) {
    if (!id || typeof id !== "string" || hidden.has(id)) return null;
    const dur = Number(duration) > 0 ? Number(duration) : Number(items[id] && items[id].duration) || 0;
    let pos = Math.max(0, Number(position) || 0);
    let done = Boolean(watched);
    if (dur && pos >= dur - tailSeconds(dur)) done = true;
    if (done) pos = 0;
    const before = items[id];
    if (!done && pos < HEAD_SEC) {
      if (!before) return null;
      if (before.watched) {
        // Opened again and closed straight away: keep "Đã xem", just forget the half-way position.
        items[id] = { ...before, position: 0, updatedAt: new Date().toISOString() };
      } else {
        delete items[id];
      }
    } else {
      items[id] = {
        path: String(filePath || (before && before.path) || ""),
        name: String(name || (before && before.name) || ""),
        position: Math.round(pos * 10) / 10,
        duration: Math.round(dur * 10) / 10,
        watched: done || Boolean(before && before.watched), // watching it again keeps "Đã xem"
        updatedAt: new Date().toISOString(),
        device: String(device || "PC").slice(0, 40)
      };
    }
    prune();
    scheduleSave();
    events.emit("changed", { id });
    return get(id);
  }

  function remove(id) {
    if (!items[id]) return false;
    delete items[id];
    scheduleSave();
    events.emit("changed", { id });
    return true;
  }

  function clear() {
    items = {};
    dirty = true;
    flush();
    events.emit("changed", {});
  }

  /** Started but not finished, newest first: "Xem tiếp". */
  function inProgress(limit = 20) {
    return Object.entries(items)
      .filter(([id, e]) => e.position > 0 && !hidden.has(id))
      .sort((a, b) => String(b[1].updatedAt || "").localeCompare(String(a[1].updatedAt || "")))
      .slice(0, limit)
      .map(([id, e]) => ({ id, ...e }));
  }

  /** One-off: the PC's old "Xem tiếp" (renderer localStorage) moves here the first time 1.8.0 runs. */
  function importEntries(entries, idOf) {
    let added = 0;
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || typeof entry.path !== "string") continue;
      const id = idOf(entry.path);
      if (items[id] || hidden.has(id)) continue;
      const position = Number(entry.position) || 0;
      const duration = Number(entry.duration) || 0;
      if (position < HEAD_SEC || (duration && position >= duration - tailSeconds(duration))) continue;
      items[id] = { path: entry.path, name: String(entry.name || ""), position, duration, watched: false, updatedAt: String(entry.updatedAt || new Date().toISOString()), device: "PC" };
      added += 1;
    }
    if (added) {
      dirty = true;
      flush();
      events.emit("changed", {});
    }
    return added;
  }

  return { get, save, remove, clear, inProgress, importEntries, hide, unhide, isHidden, flush, on: events.on.bind(events), off: events.off.bind(events) };
}

module.exports = { createWatchState, HEAD_SEC, tailSeconds };
