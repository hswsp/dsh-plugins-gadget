// Host half of dsh-bash-prefix.
//
// The plugin's default export is a TypertRemoteService subclass, so loading it
// registers the "bashPrefix" Cordis service (reachable through the Typert
// gateway) and installs the shell wrap from the constructor.
//
// Two jobs:
//  1. Expose "bashPrefix" get()/set() so the browser Settings UI can read and
//     write the persisted state: a master `enabled` toggle plus a `rules` list
//     of preamble commands (one command per line).
//  2. Wrap ctx.shell.resolve() so that, when enabled and the rules are
//     non-empty, the joined rules are prepended to every DSH bash command
//     (foreground and background).
//
// This file is host-agnostic on purpose: the dsh CLI and DSH Desktop ship the
// same shell and typert contracts, so one implementation serves both. What each
// host needs from the package is declared in package.json (`dsh.bundle.patch`,
// `dsh.client`) and cordis.patch.yml — never here.
//
// Settings compatibility. Two generations of `@deepseek-ai/dsh-settings` exist:
//   * 0.1.5 (CLI):     `settings.register(ns, schema)` returns an owner scope
//                      with get/update; namespaces are plain strings.
//   * 0.1.7 (Desktop): forms are projected from a plugin entry's `Config`
//                      schema; only `.volatile()` fields are editable and
//                      writes go through `settings.update(<profile entry id>)`.
// The constructor detects which service it has: the 0.1.7 model needs the
// Config schema on the default-exported class (`static Config`), because the
// Loader reads `plugin.Config` from the default export, while a named export
// alone leaves it undefined (which surfaced as
// `No configurable plugin entry "bash-prefix"` on every save).

import z from "@deepseek-ai/schemastery";
import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

const NS = "bash-prefix";
const DEFAULTS = { kind: "bash-prefix", enabled: false, rules: [] };

// Mark a field editable through the 0.1.7+ Settings form. Older schemastery
// (the 0.1.5 CLI stack) has no `.volatile()`, so only wrap when available —
// there the registered-namespace API below carries the same fields instead.
const editable = (schema) => (typeof schema.volatile === "function" ? schema.volatile() : schema);

export const Config = z.object({
  enabled: editable(z.boolean().default(false)),
  rules: editable(z.array(z.string()).default([])),
});

// Schemastery schema for the 0.1.5 registered-namespace document (CLI).
const StateSchema = z.object({
  enabled: z.boolean().default(false),
  rules: z.array(z.string()).default([]),
});

/** Read a live Config reference, or the plain value it wraps. */
function readRef(value) {
  return value !== null && typeof value === "object" && typeof value.get === "function" ? value.get() : value;
}

/** Keep only usable rule lines: strings, trimmed, blanks dropped. */
function normalizeRules(value) {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((rule) => typeof rule === "string")
    .map((rule) => rule.trim())
    .filter((rule) => rule.length > 0);
}

export default class BashPrefixGateway extends TypertRemoteService {
  static inject = ["shell", "settings"];

  // The Loader reads the default export's static Config; without it the
  // settings service cannot project a form and every write is refused with
  // `No configurable plugin entry "bash-prefix"`.
  static Config = Config;

  constructor(ctx, config) {
    super(ctx, "bashPrefix");
    this.config = config;
    this.settings = ctx.settings;
    // 0.1.7+: this profile entry id keys the Settings form we write through.
    this.entryId = ctx.fiber?.entry?.options.id;
    // 0.1.5: registered namespace scope; absent on 0.1.7+.
    this.scope = BashPrefixGateway.ensureRegistered(ctx);
    // This plugin owns a hand-written Settings section; do not also show the
    // schema-generated page for the same entry on 0.1.7+.
    ctx.inject(["settings"], (child) => {
      if (typeof child.settings?.configure === "function") {
        child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
      }
    });
    this.installShellWrap(ctx);
  }

  /** Register the `bash-prefix` namespace and return its owner scope (0.1.5). */
  static ensureRegistered(ctx) {
    const settings = ctx.settings;
    if (typeof settings?.register !== "function") return undefined;
    try {
      return settings.register(NS, StateSchema);
    } catch {
      // Already registered (reload, or a second load in the same process):
      // fall back to the Config/namespace read paths below.
      return undefined;
    }
  }

  /** Resolve the current toggle and rules from whichever settings API is live. */
  readState() {
    let doc;
    if (this.scope) {
      try {
        doc = this.scope.get();
      } catch {
        doc = undefined;
      }
    } else if (this.config) {
      // 0.1.7+: volatile fields are stable refs on our own fiber config.
      doc = { enabled: readRef(this.config.enabled), rules: readRef(this.config.rules) };
    }
    const rules = doc && Array.isArray(doc.rules) ? doc.rules.filter((rule) => typeof rule === "string") : [];
    return {
      enabled: !!(doc && doc.enabled),
      rules,
    };
  }

  /** Return the current toggle and rules. */
  get() {
    return { ...DEFAULTS, ...this.readState() };
  }

  /**
   * Persist a partial update, then return the new state.
   *
   * Fields the payload leaves undefined keep their current value. Flipping the
   * toggle sends `set({ enabled })` (rules untouched); editing the list sends
   * `set({ rules })`. Both are independent and never wipe the other.
   */
  async set(payload) {
    const current = this.readState();
    const next = {
      ...DEFAULTS,
      ...current,
      enabled: payload && typeof payload.enabled === "boolean" ? payload.enabled : current.enabled,
      rules: normalizeRules(payload?.rules) ?? current.rules,
    };
    try {
      const patch = { enabled: next.enabled, rules: next.rules };
      if (this.scope) {
        // 0.1.5 CLI: write the registered namespace's user section.
        await this.scope.update(patch);
      } else if (this.settings && this.entryId) {
        // 0.1.7+ Desktop: write the profile entry's volatile Config fields.
        await this.settings.update(this.entryId, patch);
      } else {
        throw new Error("settings service unavailable");
      }
      // Re-read the persisted state so the result reflects storage (schema
      // defaults and validation applied), never a stale in-memory copy.
      return { ...DEFAULTS, ...this.readState() };
    } catch (error) {
      next.error = String(error?.message || error);
      return next;
    }
  }

  /**
   * Wrap ctx.shell.resolve() so every bash command gets the joined rules
   * prepended when the toggle is on and the rules are non-empty. resolve()
   * returns the fully-resolved spec whose .command is handed to `bash -c`,
   * covering both foreground (run) and background (start) calls.
   */
  installShellWrap(ctx) {
    const shell = ctx.shell;
    if (!shell || typeof shell.resolve !== "function") return;

    const originalResolve = shell.resolve.bind(shell);
    shell.resolve = (request) => {
      const spec = originalResolve(request);
      if (!spec || typeof spec.command !== "string") return spec;
      const state = this.readState();
      const preamble = (state.rules || []).filter((rule) => rule.trim() !== "").join("\n");
      if (!state.enabled || preamble.length === 0) return spec;
      // Newline-separated so an `export` in a rule applies to the command.
      spec.command = `${preamble}\n${spec.command}`;
      return spec;
    };
  }
}
