import { Effect, Option } from "effect";
import { failureMessage } from "../../lib/errors.ts";
import { decodePublishableKey, Fapi, type UserSettingsJSON } from "../../lib/fapi.ts";
import { Log } from "../../lib/log.ts";
import { Prompts } from "../../lib/prompts.ts";
import { Output } from "../../lib/ui.ts";
import { isEnabled, isRequired, type AttributeName } from "./interactive/attributes.ts";
import {
  resolveUsersInstanceContext,
  type UsersInstanceContext,
} from "./interactive/instance-context.ts";

export type CreateWizardFields = {
  email?: string;
  phone?: string;
  username?: string;
  password?: string;
  firstName?: string;
  lastName?: string;
};

export type CreateWizardTargeting = {
  app?: string;
  instance?: string;
  secretKey?: string;
};

export type CreateWizardResult = {
  fields: CreateWizardFields;
  targeting: CreateWizardTargeting;
};

type WizardOptions = {
  app?: string;
  instance?: string;
  secretKey?: string;
  cwd: string;
};

type FieldDef = {
  attr: AttributeName;
  key: keyof CreateWizardFields;
  message: string;
  isPassword?: boolean;
};

const ALL_FIELDS: FieldDef[] = [
  { attr: "email_address", key: "email", message: "Email address" },
  { attr: "phone_number", key: "phone", message: "Phone number" },
  { attr: "username", key: "username", message: "Username" },
  { attr: "password", key: "password", message: "Password", isPassword: true },
  { attr: "first_name", key: "firstName", message: "First name" },
  { attr: "last_name", key: "lastName", message: "Last name" },
];

/**
 * The instance's user settings from FAPI, or `None` when they can't be read,
 * in which case the wizard prompts the full curated set as optional.
 */
const loadSettings = Effect.fn("users.createWizard.loadSettings")(
  function* (ctx: UsersInstanceContext) {
    if (!ctx.fapiHost || !ctx.publishableKey) return Option.none<UserSettingsJSON>();
    const fapiHost = ctx.fapiHost;
    const publishableKey = ctx.publishableKey;
    const { instanceType } = yield* decodePublishableKey(publishableKey);
    const fapi = yield* Fapi;
    return yield* (yield* Output).withSpinner(
      "Loading instance settings...",
      Effect.gen(function* () {
        const jwt =
          instanceType === "development" ? yield* fapi.bootstrapDevBrowser(fapiHost) : undefined;
        return Option.some(yield* fapi.userSettings(fapiHost, jwt ? { jwt } : {}));
      }),
    );
  },
  (effect) =>
    Effect.catch(effect, (error) =>
      Effect.as(
        Log.use((log) =>
          log.debug(
            `create-wizard: failed to load FAPI user settings, prompting full curated set: ${failureMessage(error)}`,
          ),
        ),
        Option.none<UserSettingsJSON>(),
      ),
    ),
);

const promptField = Effect.fn("users.createWizard.promptField")(function* (
  field: FieldDef,
  required: boolean,
) {
  const prompts = yield* Prompts;
  const message = required ? `${field.message} *` : `${field.message} (optional)`;
  const validate = required
    ? (value: string | undefined) => (value?.trim() ? undefined : `${field.message} is required`)
    : undefined;
  if (field.isPassword) return yield* prompts.password({ message, validate });
  const value = yield* prompts.text({ message, validate });
  return value.trim();
});

/**
 * Ask for the fields of a new user, only those the instance accepts when its
 * settings can be read, and answer them with the target they were resolved
 * against.
 */
export const runCreateWizard = Effect.fn("users.createWizard")(function* (options: WizardOptions) {
  const ctx = yield* resolveUsersInstanceContext(options);
  const settings = yield* loadSettings(ctx);

  const fields: CreateWizardFields = {};
  for (const field of ALL_FIELDS) {
    const enabled = Option.match(settings, {
      onNone: () => true,
      onSome: (value) => isEnabled(value, field.attr),
    });
    if (!enabled) continue;
    const required = Option.exists(settings, (value) => isRequired(value, field.attr));
    const value = yield* promptField(field, required);
    if (value) fields[field.key] = value;
  }

  const targeting: CreateWizardTargeting = {};
  if (ctx.appId) targeting.app = ctx.appId;
  if (ctx.instanceId) targeting.instance = ctx.instanceId;
  if (ctx.secretKey) targeting.secretKey = ctx.secretKey;

  return { fields, targeting } satisfies CreateWizardResult;
});
