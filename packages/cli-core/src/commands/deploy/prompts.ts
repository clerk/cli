import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { errorMessage } from "../../startup/errors.ts";
import { UsageError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { type OAuthPromptField, type OAuthProviderDescriptor } from "./providers.ts";

type OAuthCredentialAction = "have-credentials" | "walkthrough" | "google-json" | "skip";
type DnsVerificationAction = "check" | "skip";

// The Platform API creates production on any of these, though only the provider
// can add DNS records under them. `.render.com` also covers Render's shared `app.render.com`.
const PROVIDER_DOMAIN_SUFFIXES = [
  ".clerk.app",
  ".vercel.app",
  ".netlify.app",
  ".pages.dev",
  ".workers.dev",
  ".fly.dev",
  ".render.com",
  ".onrender.com",
  ".herokuapp.com",
  ".replit.app",
  ".replit.dev",
  ".railway.app",
  ".emergent.host",
  ".emergentagent.com",
  ".web.app",
  ".firebaseapp.com",
  ".hosted.app",
  ".github.io",
  ".lovable.app",
  ".bolt.host",
  ".base44.app",
];

export const confirmProceed = (yes: boolean | undefined) =>
  Prompts.use((prompts) =>
    prompts.confirm({ message: "Proceed?", default: true, answeredBy: answeredByYes(yes) }),
  );

/**
 * The production domain, answered by `--domain` when given, which
 * {@link assertValidDomain} has already checked.
 */
export const collectCustomDomain = Effect.fn("deploy.collectCustomDomain")(function* (
  flag: string | undefined,
) {
  const domain = yield* (yield* Prompts).text({
    message: "Production domain (e.g. example.com)",
    answeredBy: { flag: "--domain", value: Option.fromNullishOr(flag) },
    validate: (value) => {
      const verdict = validateDomain(value);
      return verdict === true ? undefined : verdict;
    },
  });
  return domain.trim();
});

export function validateDomain(value: string | undefined): true | string {
  const domain = value?.trim() ?? "";
  if (!domain) return "Enter a domain.";
  if (domain.startsWith("http://") || domain.startsWith("https://")) {
    return "Enter a valid domain, such as example.com (without https://).";
  }
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain)) {
    return "Enter a valid domain, such as example.com (without https://).";
  }
  if (PROVIDER_DOMAIN_SUFFIXES.some((suffix) => domain.toLowerCase().endsWith(suffix))) {
    return `${domain} looks like a hosting provider's domain (e.g. *.vercel.app, *.clerk.app). \`clerk deploy\` sets up production through DNS records, so it needs a domain you can add them to. See https://clerk.com/docs/guides/development/deployment/production`;
  }
  return true;
}

/**
 * `--domain` goes through the prompt's rules. Lowercased because the Platform
 * API stores it that way, and the value is compared with what it returns.
 */
export const assertValidDomain = Effect.fn("deploy.assertValidDomain")(function* (value: string) {
  const verdict = validateDomain(value);
  if (verdict !== true) {
    return yield* new UsageError({ message: `Invalid --domain "${value}": ${verdict}` });
  }
  return value.trim().toLowerCase();
});

export const confirmCreateProductionInstance = (yes: boolean | undefined) =>
  Prompts.use((prompts) =>
    prompts.confirm({
      message: "Create production instance?",
      default: true,
      answeredBy: answeredByYes(yes),
    }),
  );

export const chooseDnsVerificationAction = Prompts.use((prompts) =>
  prompts.select<DnsVerificationAction>({
    message: "DNS verification",
    choices: [
      { name: "Check DNS now", value: "check" },
      { name: "Skip DNS verification for now", value: "skip" },
    ],
  }),
);

export const chooseDnsVerificationRetryAction = Prompts.use((prompts) =>
  prompts.select<DnsVerificationAction>({
    message: "DNS verification",
    choices: [
      { name: "Skip DNS verification for now", value: "skip" },
      { name: "Check again", value: "check" },
    ],
  }),
);

export const confirmExportBindZone = Prompts.use((prompts) =>
  prompts.confirm({ message: "Export DNS records as a BIND zone file?", default: false }),
);

export const confirmAppleWebCredentials = (bundleId: string) =>
  Prompts.use((prompts) =>
    prompts.confirm({
      message: `Apple has a native Bundle ID (${bundleId}). Also configure Apple web sign-in credentials?`,
      default: false,
    }),
  );

export const chooseOAuthCredentialAction = (
  descriptor: OAuthProviderDescriptor,
  options: { includeWalkthrough?: boolean } = {},
) => {
  const choices: Array<{ name: string; value: OAuthCredentialAction }> = [
    { name: descriptor.credentialLabel, value: "have-credentials" },
  ];
  if (options.includeWalkthrough !== false) {
    choices.push({ name: "Walk me through creating them", value: "walkthrough" });
  }
  if (descriptor.credentialSources.includes("google-json")) {
    choices.push({
      name: "Load credentials from a Google Cloud Console JSON file",
      value: "google-json",
    });
  }
  choices.push({
    name: "Skip for now and run `clerk deploy` again later",
    value: "skip",
  });

  return Prompts.use((prompts) =>
    prompts.select({ message: `${descriptor.label} OAuth`, choices }),
  );
};

/**
 * Ask for each of the provider's credentials. `cwd` resolves relative paths
 * to credential files.
 */
export const collectOAuthCredentials = Effect.fn("deploy.collectOAuthCredentials")(function* (
  descriptor: OAuthProviderDescriptor,
  source: "manual" | "google-json",
  cwd: string,
) {
  if (descriptor.provider === "google" && source === "google-json") {
    return yield* askForFile("Google OAuth JSON file path", (path) =>
      readGoogleJsonCredentials(path, cwd),
    );
  }

  const credentials: Record<string, string> = {};
  for (const field of descriptor.fields) {
    credentials[field.key] = yield* collectOAuthField(descriptor, field, cwd);
  }
  return credentials;
});

const collectOAuthField = Effect.fn("deploy.collectOAuthField")(function* (
  descriptor: OAuthProviderDescriptor,
  field: OAuthPromptField,
  cwd: string,
) {
  const prompts = yield* Prompts;
  const message = `${descriptor.label} OAuth ${field.label}`;
  if (field.filePath) {
    return yield* askForFile(message, (path) => readSecretFile(path, cwd), field.label);
  }
  if (field.type === "select") {
    return (yield* prompts.select({
      message,
      choices: (field.options ?? []).map((option) => ({ name: option, value: option })),
      default: field.defaultValue,
    })).trim();
  }
  if (field.secret) {
    return (yield* prompts.password({ message, validate: required(field.label) })).trim();
  }
  return (yield* prompts.text({
    message,
    default: field.defaultValue,
    validate: required(field.label),
  })).trim();
});

/**
 * Ask for a file's path until `read` accepts the file, warning with what is
 * wrong after each rejected answer.
 */
const askForFile = Effect.fn("deploy.askForFile")(function* <A>(
  message: string,
  read: (path: string) => Effect.Effect<A, string, FileSystem.FileSystem>,
  label = message,
) {
  const prompts = yield* Prompts;
  const log = yield* Log;
  for (;;) {
    const path = yield* prompts.text({ message });
    if (!path.trim()) {
      yield* log.warn(`${label} is required`);
      continue;
    }
    const contents = yield* Effect.result(read(path));
    if (contents._tag === "Success") return contents.success;
    yield* log.warn(contents.failure);
  }
});

const GOOGLE_JSON_MISMATCH = `That JSON file doesn't look like a Google OAuth client download. Expected a "web" or "installed" object.`;

const readGoogleJsonCredentials = (path: string, cwd: string) =>
  Effect.flatMap(readTextFile(path, cwd), (raw) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return Effect.fail(GOOGLE_JSON_MISMATCH);
    }

    const root = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const client = (root.web ?? root.installed) as Record<string, unknown> | undefined;
    if (
      !client ||
      typeof client !== "object" ||
      typeof client.client_id !== "string" ||
      typeof client.client_secret !== "string"
    ) {
      return Effect.fail(GOOGLE_JSON_MISMATCH);
    }

    return Effect.succeed({
      client_id: client.client_id,
      client_secret: client.client_secret,
    });
  });

function required(label: string) {
  return (value: string | undefined) =>
    (value?.trim().length ?? 0) > 0 ? undefined : `${label} is required`;
}

function expandPath(path: string, cwd: string): string {
  let expanded = path;
  if (path === "~") expanded = homedir();
  else if (path.startsWith("~/")) expanded = join(homedir(), path.slice(2));
  return resolve(cwd, expanded);
}

const readSecretFile = (path: string, cwd: string) =>
  Effect.flatMap(readTextFile(path, cwd), (contents) =>
    contents.includes("-----BEGIN PRIVATE KEY-----") &&
    contents.includes("-----END PRIVATE KEY-----")
      ? Effect.succeed(contents)
      : Effect.fail(
          "That file is missing the -----BEGIN PRIVATE KEY----- framing. Make sure you selected the .p8 file Apple gave you.",
        ),
  );

/**
 * Read the file at `path`, failing with what to tell the user when it is
 * missing or unreadable.
 */
const readTextFile = Effect.fn("deploy.readTextFile")(function* (path: string, cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const expanded = expandPath(path.trim(), cwd);
  if (!(yield* fs.exists(expanded).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* Effect.fail(`No file at ${path}.`);
  }
  return yield* fs
    .readFileString(expanded)
    .pipe(Effect.mapError((error) => `Cannot read ${path}: ${errorMessage(error)}.`));
});
