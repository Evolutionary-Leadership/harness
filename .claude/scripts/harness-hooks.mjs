#!/usr/bin/env node
// Are the harness's own hooks wired in this project the way this version of the
// harness wires them, and put them right on request.
//
//   harness-hooks.mjs check   One line when something is missing or older, for
//                             notices.sh. Nothing when all is as it should be.
//   harness-hooks.mjs apply   Rewrite the harness's own entries in
//                             .claude/settings.json. Safe to run twice.
//
// .claude/settings.json is the project's, so an upgrade never changes a value
// in it: a hook that got another matcher or another filter stays as it was, and
// an older upgrade put a respelled command beside the old one. The scripts the
// hooks run are replaced on an upgrade; the lines that call them were not.
//
// What is the harness's: a hook that runs one of its scripts at a place where a
// version of the harness put it (.claude/harness-hooks.json has this version's
// places, and the older ones). Those are taken out and put back as listed, with
// any field the project added to them (a timeout, say). A hook the project hung
// somewhere else, one of these scripts included, every other hook, and
// everything else in the file is not touched. Where the project wrapped the
// script in a command of its own, that counts as wired. A project that wires
// them its own way altogether says `hooks: own` in .harness-version, and hears
// nothing.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { commandKey } from "./harness-upgrade-plan.mjs";

// Not through `console`: a project may lint this folder with `no-console`.
const print = (line) => void process.stdout.write(`${line}\n`);
const complain = (line) => void process.stderr.write(`${line}\n`);

const SETTINGS = join(".claude", "settings.json");
const LISTED = join(".claude", "harness-hooks.json");

const each = function* (hooks) {
  for (const [event, entries] of Object.entries(hooks ?? {})) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      for (const handler of Array.isArray(entry?.hooks) ? entry.hooks : []) yield { event, entry, handler };
    }
  }
};
const place = (event, matcher, filter, script) => JSON.stringify([event, matcher ?? null, filter ?? null, script]);
const spot = ({ event, entry, handler }) => place(event, entry.matcher, handler.if, handler.command);
const key = ({ event, entry, handler }) => place(event, entry.matcher, handler.if, commandKey(handler.command));

// The settings with the harness's hooks as `listed` has them. The same object
// back when nothing had to change.
export function wired(settings, { hooks: listed, older = [] }) {
  const ours = new Set([...[...each(listed)].map(key), ...older.map((o) => place(o.event, o.matcher, o.if, o.script))]);
  const all = [...each(settings.hooks)].filter(({ handler }) => typeof handler?.command === "string");
  const mine = all.filter((h) => ours.has(key(h)));
  const wrapped = ({ event, entry, handler }) => all.some((h) => !ours.has(key(h)) && h.event === event && (h.entry.matcher ?? null) === (entry.matcher ?? null) && commandKey(h.handler.command) !== commandKey(handler.command) && commandKey(h.handler.command).includes(commandKey(handler.command)));
  const want = [...each(listed)].filter((h) => !wrapped(h));
  if (JSON.stringify(mine.map(spot).sort()) === JSON.stringify(want.map(spot).sort())) return settings;

  const out = { ...settings, hooks: { ...settings.hooks } };
  // What the project added to one of ours goes along to its new place.
  const added = new Map();
  for (const { handler } of mine) {
    const rest = Object.fromEntries(Object.entries(handler).filter(([name]) => !["type", "command", "if"].includes(name)));
    added.set(commandKey(handler.command), { ...added.get(commandKey(handler.command)), ...rest });
  }
  // What already stands right stays where it is, once.
  const right = new Set(want.map(spot));
  const stays = new Set();
  const missing = new Set(right);
  for (const h of mine) if (missing.delete(spot(h))) stays.add(h.handler);
  const gone = new Set(mine.map((h) => h.handler).filter((handler) => !stays.has(handler)));
  for (const [event, entries] of Object.entries(out.hooks)) {
    if (!Array.isArray(entries)) continue;
    out.hooks[event] = entries.flatMap((entry) => {
      if (!Array.isArray(entry?.hooks)) return [entry];
      const kept = entry.hooks.filter((handler) => !gone.has(handler)).map((handler) => (stays.has(handler) ? { ...handler, ...added.get(commandKey(handler.command)) } : handler));
      if (kept.length === entry.hooks.length) return [{ ...entry, hooks: [...entry.hooks] }];
      return kept.length > 0 ? [{ ...entry, hooks: kept }] : [];
    });
  }
  for (const h of want) {
    if (!missing.has(spot(h))) continue;
    const { event, entry, handler } = h;
    const list = (out.hooks[event] ??= []);
    let group = list.find((e) => e?.matcher === entry.matcher && Array.isArray(e.hooks));
    if (!group) list.push((group = { ...(entry.matcher === undefined ? {} : { matcher: entry.matcher }), hooks: [] }));
    group.hooks.push({ ...handler, ...added.get(commandKey(handler.command)) });
  }
  return out;
}

function main(what) {
  if (what !== "check" && what !== "apply") {
    complain("usage: harness-hooks.mjs check | apply");
    return 2;
  }
  if (!existsSync(LISTED) || !existsSync(SETTINGS)) return 0;
  const own = existsSync(".harness-version") && /^hooks:[ \t]*own[ \t\r]*$/m.test(readFileSync(".harness-version", "utf8"));
  if (own && what === "check") return 0;
  const text = readFileSync(SETTINGS, "utf8");
  let settings;
  try { settings = JSON.parse(text); } catch (error) {
    print(`hooks: .claude/settings.json is not valid JSON (${error.message}), so none of its hooks run`);
    return what === "check" ? 0 : 1;
  }
  const right = wired(settings, JSON.parse(readFileSync(LISTED, "utf8")));
  if (what === "check") {
    if (right !== settings) print("hooks: .claude/settings.json wires the harness's hooks the way an older version did, so some do not run. `node .claude/scripts/harness-hooks.mjs apply` puts them right and leaves your own alone; `hooks: own` in .harness-version silences this.");
    return 0;
  }
  if (right === settings) {
    print("hooks: as they should be; nothing changed");
    return 0;
  }
  const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? "  ";
  writeFileSync(SETTINGS, JSON.stringify(right, null, indent) + (text.endsWith("\n") ? "\n" : ""));
  print("hooks: put right in .claude/settings.json. They count from the next session.");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv[2]);
