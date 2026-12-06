import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { capabilitySettings } from "./project.ts";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import type { FileAction } from "../frameworks/types.ts";
import { containedPath, snapshotFile, type FileSnapshot } from "./files.ts";
import { nativePlatform, type Inspection } from "./xcode.ts";
import { otherTargetSettings, type Selection } from "./plan.ts";
import { setupError } from "./types.ts";

const DOMAIN = "com.apple.developer.associated-domains";
const APPLE = "com.apple.developer.applesignin";
const SANDBOX = "com.apple.security.app-sandbox";
const NETWORK = "com.apple.security.network.client";
const EMPTY =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict/>\n</plist>\n';
type Element = ReturnType<DOMParser["parseFromString"]>["documentElement"];

// Appends before the container's closing tag, in Xcode's tab-indented layout
// unless the file is written compactly.
function insert(container: Element, node: Element, depth: number, pretty: boolean): void {
  if (!pretty) {
    container.appendChild(node);
    return;
  }
  const document = container.ownerDocument;
  const last = container.lastChild;
  if (!(last?.nodeType === 3 && !last.textContent?.trim()))
    container.appendChild(document.createTextNode(`\n${"\t".repeat(depth - 1)}`));
  const closing = container.lastChild!;
  container.insertBefore(document.createTextNode(`\n${"\t".repeat(depth)}`), closing);
  container.insertBefore(node, closing);
}
function elements(node: Element): Element[] {
  if (
    ["plist", "dict", "array"].includes(node.tagName) &&
    Array.from(node.childNodes).some(
      (child) => [3, 4].includes(child.nodeType) && child.textContent?.trim(),
    )
  )
    throw new Error("Unexpected text in an entitlement container.");
  return Array.from(node.childNodes).filter((child) => child.nodeType === 1) as Element[];
}

// Modify requested capabilities and macOS sandbox networking; retain unrelated XML nodes.
export function capabilityXML(source: string, domain?: string, apple = false, mac = false): string {
  if (source.length > 1_000_000 || /<!ENTITY/i.test(source))
    throw new Error("Unsupported entitlements XML.");
  const document = new DOMParser({
    errorHandler: () => {
      throw new Error("Invalid entitlements XML.");
    },
  }).parseFromString(source, "text/xml");
  const roots = elements(document.documentElement);
  if (
    document.documentElement.tagName !== "plist" ||
    roots.length !== 1 ||
    roots[0]!.tagName !== "dict"
  )
    throw new Error("Entitlements must contain one dictionary.");
  const dictionary = roots[0]!;
  const children = elements(dictionary);
  const pretty = !children.length || /\n\s*<key>/.test(source);
  const values = new Map<string, Element>();
  if (children.length % 2) throw new Error("Malformed entitlements dictionary.");
  for (let i = 0; i < children.length; i += 2) {
    const key = children[i]!;
    if (key.tagName !== "key" || elements(key).length || values.has(key.textContent ?? ""))
      throw new Error("Duplicate or malformed entitlement key.");
    values.set(key.textContent ?? "", children[i + 1]!);
  }
  let changed = false;
  if (mac) {
    for (const key of [SANDBOX, NETWORK]) {
      const value = values.get(key);
      if (
        value &&
        (!["true", "false"].includes(value.tagName) ||
          elements(value).length ||
          value.textContent?.trim())
      )
        throw new Error("Review the existing sandbox entitlement value manually.");
    }
    const network = values.get(NETWORK);
    if (values.get(SANDBOX)?.tagName === "true" && network?.tagName !== "true") {
      const enabled = document.createElement("true");
      if (network) dictionary.replaceChild(enabled, network);
      else {
        const name = document.createElement("key");
        name.appendChild(document.createTextNode(NETWORK));
        insert(dictionary, name, 1, pretty);
        insert(dictionary, enabled, 1, pretty);
      }
      changed = true;
    }
  }
  for (const [key, value] of [
    [DOMAIN, domain],
    [APPLE, apple ? "Default" : undefined],
  ] as const) {
    if (!value) continue;
    let array = values.get(key);
    if (array) {
      const strings = elements(array);
      if (
        array.tagName !== "array" ||
        strings.some((item) => item.tagName !== "string" || elements(item).length)
      )
        throw new Error("Review the existing entitlement value manually.");
      if (key === APPLE && strings.some((item) => item.textContent !== "Default"))
        throw new Error("Review the existing Apple entitlement policy.");
      if (strings.some((item) => item.textContent === value)) continue;
    } else {
      const name = document.createElement("key");
      name.appendChild(document.createTextNode(key));
      insert(dictionary, name, 1, pretty);
      array = document.createElement("array");
      insert(dictionary, array, 1, pretty);
    }
    const string = document.createElement("string");
    string.appendChild(document.createTextNode(value));
    insert(array, string, 2, pretty);
    changed = true;
  }
  if (!changed) return source;
  // The serializer drops the trailing newline; keep the file's own ending.
  return (
    new XMLSerializer().serializeToString(document).trimEnd() +
    source.slice(source.trimEnd().length)
  );
}

/** The entries without Associated Domains, for a Mac build a Personal Team signs. Throws on XML it can't read. */
function withoutAssociatedDomains(source: string): string {
  capabilityXML(source);
  const document = new DOMParser().parseFromString(source, "text/xml");
  const [dictionary] = elements(document.documentElement);
  const children = elements(dictionary!);
  const index = children.findIndex(
    (node, position) => position % 2 === 0 && node.textContent === DOMAIN,
  );
  if (index < 0) return source;
  for (const node of [children[index]!, children[index + 1]!]) {
    const indent = node.previousSibling;
    if (indent?.nodeType === 3 && !indent.textContent?.trim()) dictionary!.removeChild(indent);
    dictionary!.removeChild(node);
  }
  return (
    new XMLSerializer().serializeToString(document).trimEnd() +
    source.slice(source.trimEnd().length)
  );
}

/** The project-relative path of the entitlements file a context signs with, or undefined when it has none. */
export function entitlementsPath(context: Inspection["contexts"][number]): string | undefined {
  const value = context.settings.CODE_SIGN_ENTITLEMENTS?.trim();
  if (!value) return undefined;
  const { root, project } = context.selection;
  return relative(
    root,
    resolve(context.settings.SRCROOT ?? resolve(root, dirname(project)), value),
  );
}

/** The entitlements file one configuration signs with, or undefined when it has none. Throws when it can't be read. */
export async function readEntitlements(
  context: Inspection["contexts"][number],
): Promise<string | undefined> {
  const path = context.settings.CODE_SIGN_ENTITLEMENTS?.trim();
  if (!path) return undefined;
  const sourceRoot =
    context.settings.SRCROOT ?? resolve(context.selection.root, dirname(context.selection.project));
  return (await snapshotFile(context.selection.root, resolve(sourceRoot, path))).source;
}

/** Whether entitlements already grant a web-credentials domain and/or Sign in with Apple. Throws on XML it can't read. */
export function hasCapabilities(source: string, domain?: string, apple = false): boolean {
  return capabilityXML(source, domain, apple) === source;
}

/**
 * Capabilities already in an entitlements file that a Personal Team can't sign: Sign in with
 * Apple anywhere, and Associated Domains on macOS. Setup never removes entitlements, so these
 * stay until someone removes them in Xcode. Throws on XML it can't read.
 */
export function personalTeamConflicts(source: string, mac: boolean): string[] {
  const document = new DOMParser({
    errorHandler: () => {
      throw new Error("Invalid entitlements XML.");
    },
  }).parseFromString(source, "text/xml");
  const [dictionary] = elements(document.documentElement);
  const keys = new Set(
    (dictionary ? elements(dictionary) : [])
      .filter((node) => node.tagName === "key")
      .map((node) => node.textContent ?? ""),
  );
  return [
    ...(keys.has(APPLE) ? ["Sign in with Apple"] : []),
    ...(mac && keys.has(DOMAIN) ? ["Associated Domains"] : []),
  ];
}

export function personalTeamConflictNote(
  file: string,
  conflicts: string[],
  /** The target builds for iOS and macOS, where only the Mac build can't sign Associated Domains. */
  multiplatform = false,
): string {
  const named = conflicts.map((conflict) =>
    multiplatform && conflict === "Associated Domains" ? "Associated Domains (on macOS)" : conflict,
  );
  return `${file} still has ${named.join(" and ")}, which a Personal Team can't sign, so the app won't sign. Remove ${conflicts.length > 1 ? "them" : "it"} in Xcode's Signing & Capabilities, or choose a paid Apple Developer Program team.`;
}

/** Associated Domains in a file a Multiplatform target's iOS and macOS builds share, on a Personal Team. */
export function sharedMacDomainsNote(file: string, setupCanSplit: boolean): string {
  return `${file} gives the Mac build Associated Domains, which a Personal Team can't sign for a Mac app. ${setupCanSplit ? "Run clerk init to give macOS its own copy without them" : "Give macOS its own entitlements file without them in Xcode"}, or choose a paid Apple Developer Program team.`;
}

/**
 * Xcode creates a new entitlements file inside the target's synchronized folder, the one named
 * like the target when there are several; a file anywhere else isn't in its navigator. Without
 * such a folder inside the project root, the file goes at SRCROOT.
 */
async function entitlementsFolder(
  folders: string[],
  selection: Selection,
  sourceRoot: string,
): Promise<string> {
  const usable: string[] = [];
  for (const folder of folders) {
    // Xcode reads "$" as a build variable; containedPath below keeps the folder inside the project.
    const parts = folder.split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || /[$\p{Cc}]/u.test(part)))
      continue;
    const location = await containedPath(
      selection.root,
      relative(selection.root, resolve(sourceRoot, folder)),
    ).catch(() => undefined);
    if (location && (await lstat(location)).isDirectory()) usable.push(folder);
  }
  return usable.find((folder) => basename(folder) === selection.targetName) ?? usable[0] ?? "";
}

const OWN_MAC_FILE =
  "Give macOS its own entitlements file without Associated Domains in Xcode, or choose a paid Apple Developer Program team, then run clerk init again.";

/** Why setup leaves a file alone that the macOS build of a configuration it doesn't set up signs with. */
function unselectedMacNote(file: string, configurations: string[]): string {
  return `The macOS build in ${configurations.join(" and ")}, which this run doesn't set up, also signs with ${file}, and a Personal Team can't sign Associated Domains for a Mac app. Run clerk init without --xcode-configuration so every configuration's macOS build gets its own copy, or choose a paid Apple Developer Program team.`;
}

interface CapabilityPlan {
  status: "planned" | "satisfied" | "manual";
  /** The file a Multiplatform target's iOS and macOS builds share, when macOS gets its own copy. */
  macCopyOf?: string;
  /** The file a Multiplatform target's iOS and macOS builds share, when macOS needed its own copy without Associated Domains and didn't get one. */
  unsplit?: string;
  /** The entitlements file whose planned content this context relies on. */
  writes?: string;
  scope: string;
  reason?: string;
  projectSource: string;
  actions: FileAction[];
  snapshots: FileSnapshot[];
  appleEntitlement: boolean;
}

async function planCapabilities(
  inspection: Inspection,
  projectSource: string,
  frontendHost: string | undefined,
  apple: boolean,
  overlay: Map<string, FileAction>,
  associatedDomain: (selection: Selection) => boolean,
  /** The unchecked configurations whose macOS build, on a Personal Team, signs with a file. */
  unselectedMacBuilds: (path: string) => string[],
): Promise<CapabilityPlan> {
  const { selection, managedBy, projectFormat } = inspection.input;
  const scope = `${selection.targetName}, ${selection.configuration}, ${selection.sdk}; an existing entitlement file also affects every context that uses that file`;
  const manual = (reason: string): CapabilityPlan => ({
    status: "manual",
    scope,
    reason,
    projectSource,
    actions: [],
    snapshots: [],
    appleEntitlement: false,
  });
  if (managedBy !== "xcode")
    return manual("Configure capabilities in the generator specification or Xcode.");
  try {
    const adapter = capabilitySettings(projectSource, projectFormat, selection);
    const { settings } = adapter;
    const mac = selection.sdk === "macosx";
    // Read from the project before this run, so a route this run adds doesn't count. A
    // Multiplatform target's per-platform routes, which an earlier run may have written, are
    // updated in place; any other condition needs Xcode.
    const platformRoutes =
      nativePlatform(inspection) === "multiplatform"
        ? ["CODE_SIGN_ENTITLEMENTS[sdk=iphone*]", "CODE_SIGN_ENTITLEMENTS[sdk=macosx*]"]
        : [];
    const ownRoutes = Object.keys(
      capabilitySettings(inspection.input.projectSource, projectFormat, selection).settings,
    ).some((key) => key.startsWith("CODE_SIGN_ENTITLEMENTS[") && !platformRoutes.includes(key));
    const sourceRoot =
      inspection.settings.SRCROOT ?? resolve(selection.root, dirname(selection.project));
    // Passkeys and credential AutoFill need the web-credentials domain on macOS too.
    const domainFor = (context: Selection) =>
      frontendHost && associatedDomain(context) ? `webcredentials:${frontendHost}` : undefined;
    const domain = domainFor(selection);
    if (!frontendHost && associatedDomain(selection))
      return manual("Link the intended Clerk instance before adding its Associated Domain.");
    let changedProject = false;
    // Xcode's native setting adds the outgoing-network entitlement during signing.
    if (
      mac &&
      inspection.settings.ENABLE_APP_SANDBOX === "YES" &&
      inspection.settings.ENABLE_OUTGOING_NETWORK_CONNECTIONS !== "YES"
    ) {
      const key = "ENABLE_OUTGOING_NETWORK_CONNECTIONS[sdk=macosx*]";
      if (
        Object.keys(settings).some(
          (name) => name.startsWith("ENABLE_OUTGOING_NETWORK_CONNECTIONS[") && name !== key,
        )
      )
        return manual("Review conditional network-access settings in Xcode.");
      if (settings[key] !== "YES") {
        adapter.set(key, "YES");
        changedProject = true;
      }
    }
    // Why a new file can't be attached, or undefined when it can. A file an earlier context
    // of this run plans to create is this run's own.
    const newFileBlocker = async (path: string, value: string) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(selection.targetId))
        return "Choose an ordinary project target identifier before creating entitlements.";
      if (ownRoutes) return "Conditional entitlement routes require setup in Xcode.";
      if (
        adapter.otherSettings.some((other) =>
          Object.entries(other).some(
            ([key, setting]) =>
              key.startsWith("CODE_SIGN_ENTITLEMENTS") &&
              typeof setting === "string" &&
              resolve(sourceRoot, setting) === resolve(sourceRoot, value),
          ),
        )
      )
        return "The proposed entitlement file is already referenced by another target.";
      if (overlay.get(path)?.type === "create") return undefined;
      try {
        await lstat(resolve(selection.root, path));
        return "The proposed new entitlement file already exists; attach or review it in Xcode.";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return undefined;
    };
    const actions: FileAction[] = [];
    const snapshots: FileSnapshot[] = [];
    let pendingOnDisk = false;
    let path = inspection.settings.CODE_SIGN_ENTITLEMENTS?.trim();
    let copiedFrom: FileSnapshot | undefined;
    if (domain || apple || (mac && path)) {
      let snapshot: FileSnapshot | undefined;
      if (path) {
        if (path.includes("$") || !path.endsWith(".entitlements"))
          return manual("Select a resolved .entitlements path in Xcode.");
        path = relative(selection.root, resolve(sourceRoot, path));
        if (isAbsolute(path) || path.split(/[\\/]/).includes(".."))
          return manual("The entitlement file is outside this project root.");
        // Xcode's resolved settings show whether another target uses this file,
        // whether it's set directly, through an xcconfig, or at the project level.
        // Check every configuration, inspected or not: another target may use it only in Release.
        if (!inspection.uncheckedSettingsJSON)
          return manual(
            "Xcode couldn't report every configuration; check entitlement sharing in Xcode.",
          );
        for (const other of [
          ...inspection.contexts.map((context) => context.settingsJSON),
          ...inspection.platformNeutralSettingsJSON,
          ...inspection.uncheckedSettingsJSON,
        ].flatMap((json) => otherTargetSettings(selection, json))) {
          const value = other.CODE_SIGN_ENTITLEMENTS?.trim();
          if (!value) continue;
          const resolved = resolve(other.SRCROOT ?? sourceRoot, value);
          if ((await realpath(resolved).catch(() => resolved)) === resolve(selection.root, path))
            return manual("The entitlement file is shared with another target.");
        }
        snapshot = await snapshotFile(selection.root, path);
        snapshots.push(snapshot);
        // A Multiplatform target usually signs both platforms with one file, in any
        // configuration. When the Mac can't sign Associated Domains (a Personal Team) that the
        // file has or some iOS build adds, the Mac gets its own copy without them.
        const onDisk = snapshot.source;
        const signedOnIOS = mac
          ? inspection.contexts.filter(
              (context) => context.selection.sdk !== "macosx" && entitlementsPath(context) === path,
            )
          : [];
        if (
          signedOnIOS.length &&
          !associatedDomain(selection) &&
          (personalTeamConflicts(onDisk, true).includes("Associated Domains") ||
            signedOnIOS.some((context) => {
              const iOSDomain = domainFor(context.selection);
              return iOSDomain && !hasCapabilities(onDisk, iOSDomain);
            }))
        ) {
          const elsewhere = unselectedMacBuilds(path);
          if (elsewhere.length)
            return { ...manual(unselectedMacNote(path, elsewhere)), unsplit: path };
          copiedFrom = snapshot;
          snapshot = undefined;
          path = join(dirname(path), `${basename(path, ".entitlements")}-macOS.entitlements`);
          const value = relative(sourceRoot, resolve(selection.root, path));
          const blocker = await newFileBlocker(path, value);
          if (blocker)
            return {
              ...manual(
                `${blocker} The macOS build still signs with ${copiedFrom.path}, which iOS shares, and a Personal Team can't sign Associated Domains for a Mac app. ${OWN_MAC_FILE}`,
              ),
              unsplit: copiedFrom.path,
            };
          adapter.set("CODE_SIGN_ENTITLEMENTS[sdk=macosx*]", value);
          changedProject = true;
        }
      } else {
        const name = selection.targetName.replace(/[^a-zA-Z0-9_-]/g, "_") || selection.targetId;
        const folder = await entitlementsFolder(adapter.synchronizedFolders, selection, sourceRoot);
        const shareable = posix.join(folder, `${name}.entitlements`);
        let filename = posix.join(folder, `${name}${mac ? "-macOS" : ""}.entitlements`);
        // A Multiplatform target's Mac side shares the file this run creates for iOS when it
        // needs the same entries.
        const shared = overlay.get(relative(selection.root, resolve(sourceRoot, shareable)));
        if (
          mac &&
          shared?.type === "create" &&
          shared.content === capabilityXML(EMPTY, domain, apple, mac)
        )
          filename = shareable;
        path = relative(selection.root, resolve(sourceRoot, filename));
        const blocker = await newFileBlocker(path, filename);
        if (blocker) return manual(blocker);
        adapter.set(`CODE_SIGN_ENTITLEMENTS[sdk=${mac ? "macosx*" : "iphone*"}]`, filename);
        changedProject = true;
      }
      const previous = overlay.get(path);
      const source =
        previous && previous.type !== "skip"
          ? previous.content
          : copiedFrom
            ? withoutAssociatedDomains(copiedFrom.source)
            : (snapshot?.source ?? EMPTY);
      if (!mac && snapshot && domain && !hasCapabilities(source, domain)) {
        const elsewhere = unselectedMacBuilds(path);
        if (elsewhere.length)
          return manual(
            `${path} can't get the Associated Domain. ${unselectedMacNote(path, elsewhere)}`,
          );
      }
      const content = capabilityXML(source, domain, apple, mac);
      // A file shared with an earlier configuration may already be planned, but it's unchanged on disk.
      pendingOnDisk = snapshot !== undefined && content !== snapshot.source;
      if (!snapshot || content !== source)
        actions.push({
          type: snapshot ? "modify" : "create",
          path,
          content,
          description: copiedFrom
            ? `Give macOS its own copy of ${copiedFrom.path}, without Associated Domains`
            : mac
              ? "Update macOS entitlements"
              : `Add ${[domain && "Clerk Associated Domain", apple && "Sign in with Apple"].filter(Boolean).join(" and ")}`,
        });
    }
    return {
      status: actions.length || changedProject || pendingOnDisk ? "planned" : "satisfied",
      ...(copiedFrom ? { macCopyOf: copiedFrom.path } : {}),
      ...(path && (actions.length || pendingOnDisk) ? { writes: path } : {}),
      scope,
      projectSource: changedProject ? adapter.serialize() : projectSource,
      actions,
      snapshots,
      appleEntitlement: apple,
    };
  } catch {
    return manual(
      "The entitlement file or project cannot be edited with this recipe; configure capabilities in Xcode.",
    );
  }
}

// One project edit and one write per entitlement file, even when configurations share it.
export async function planAllCapabilities(
  inspection: Inspection,
  projectSource: string,
  frontendHost?: string,
  apple = false,
  /** False to leave the web-credentials domain out, for a signing team that can't provision it; a function decides per platform. */
  associatedDomain: boolean | ((selection: Selection) => boolean) = true,
) {
  const domainFor =
    typeof associatedDomain === "function" ? associatedDomain : () => associatedDomain;
  const actions = new Map<string, FileAction>();
  const snapshots = new Map<string, FileSnapshot>();
  const plans: CapabilityPlan[] = [];
  const unselectedMacBuilds = (path: string) =>
    (inspection.uncheckedMacContexts ?? [])
      .filter((context) => !domainFor(context.selection) && entitlementsPath(context) === path)
      .map((context) => context.selection.configuration);
  let source = projectSource;
  for (const context of inspection.contexts) {
    const plan = await planCapabilities(
      {
        ...inspection,
        settings: context.settings,
        input: {
          ...inspection.input,
          selection: context.selection,
          settingsJSON: context.settingsJSON,
        },
      },
      source,
      frontendHost,
      apple,
      actions,
      domainFor,
      unselectedMacBuilds,
    );
    source = plan.projectSource;
    for (const action of plan.actions) actions.set(action.path, action);
    for (const snapshot of plan.snapshots) {
      const first = snapshots.get(snapshot.path);
      if (!first) snapshots.set(snapshot.path, snapshot);
      else if (first.source !== snapshot.source)
        throw setupError("The project changed while setup read it. Review a fresh plan.", true);
    }
    plans.push(plan);
  }
  // A Multiplatform target's Mac build that can't sign Associated Domains (a Personal Team) and
  // isn't set up still signs with its file, so iOS can't add the domain there, and a file that
  // already has it still needs a Mac file of its own: the iOS builds that share it need review too.
  const onIOS = (index: number) => inspection.contexts[index]!.selection.sdk !== "macosx";
  for (const [index, context] of inspection.contexts.entries()) {
    const file = entitlementsPath(context);
    if (
      context.selection.sdk !== "macosx" ||
      domainFor(context.selection) ||
      plans[index]!.status !== "manual" ||
      !file
    )
      continue;
    const iOSWrites = plans.some((plan, other) => plan.writes === file && onIOS(other));
    if (!iOSWrites && plans[index]!.unsplit !== file) continue;
    if (iOSWrites) actions.delete(file);
    for (const [other, plan] of plans.entries())
      if (
        onIOS(other) &&
        plan.status !== "manual" &&
        (plan.writes === file || entitlementsPath(inspection.contexts[other]!) === file)
      )
        Object.assign(plan, {
          status: "manual",
          reason: iOSWrites
            ? `${file} can't get the Associated Domain: the macOS build signs with it too, and a Personal Team can't sign Associated Domains for a Mac app. ${OWN_MAC_FILE}`
            : `${file} has Associated Domains, and the macOS build signs with it too, which a Personal Team can't sign for a Mac app. ${OWN_MAC_FILE}`,
          unsplit: file,
        });
  }
  const contexts = plans.map((plan, index) => ({
    status: plan.status,
    scope: plan.scope,
    reason: plan.reason,
    ...(plan.macCopyOf ? { macCopyOf: plan.macCopyOf } : {}),
    ...(plan.unsplit ? { unsplit: plan.unsplit } : {}),
    configuration: inspection.contexts[index]!.selection.configuration,
  }));
  const manual = contexts.filter((context) => context.status === "manual");
  return {
    status: manual.length
      ? ("manual" as const)
      : contexts.some((context) => context.status === "planned")
        ? ("planned" as const)
        : ("satisfied" as const),
    scope: contexts.map((context) => context.scope).join("; "),
    reason: manual.length
      ? manual.map((context) => `${context.scope}: ${context.reason}`).join("; ")
      : undefined,
    projectSource: source,
    actions: [...actions.values()],
    snapshots: [...snapshots.values()],
    appleEntitlement: apple && !manual.length,
    contexts,
  };
}
