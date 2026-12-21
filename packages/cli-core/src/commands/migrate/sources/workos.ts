import type { SourceEntry } from "../types.ts";
import {
  applyDetectedHash,
  canonicalBase64,
  detectStandardHasher,
  routeByVerification,
} from "./shared.ts";

/**
 * WorkOS → Clerk transformer.
 *
 * Works with WorkOS's User Management API. `id` is a `user_…` string and is
 * carried through as the Clerk user's `external_id`. WorkOS's own `external_id`
 * — the tenant's app ID, when they set one — has nowhere else to go, so it lands
 * in private metadata as `workosExternalId`: private because users can edit
 * unsafe metadata, and an ID other records key on must not be editable.
 *
 * **Password hashes come only from WorkOS support.** The API returns none, and
 * returns TOTP secrets only at enrollment. WorkOS support sends hashes on
 * request as a CSV, which `export workos --password-hashes` merges in as
 * `password_hash`. There is no `passwordHasher` default: one export can hold
 * several formats, so `detectWorkOsHash` names the hasher per user.
 *
 * WorkOS has no phone number and no username, which is why the map is short:
 * those fields have nothing to come from.
 */

/**
 * Names the Clerk hasher for one hash from a WorkOS export, rewriting it into
 * that hasher's layout where WorkOS's PHC string differs.
 *
 * The formats are listed under "Password hash formats" in
 * https://workos.com/docs/migrate/export-from-workos. Salts and digests are
 * base64 with the padding trimmed.
 *
 * @returns `undefined` for a hash Clerk can't verify: argon2d,
 *   firebase-scrypt and pbkdf2 outside clerk_go's limits, and the formats that
 *   wait on clerk_go's `_workos` hashers (`$bcrypt-pbkdf2-*$`,
 *   `$bcrypt-ssha*$`, `$scrypt$`). WorkOS re-hashes sha1 pbkdf2 into
 *   `$bcrypt-pbkdf2-sha1$` at import, so a plain sha1 `$pbkdf2$` never comes.
 */
export function detectWorkOsHash(hash: string):
  | {
      password: string;
      passwordHasher:
        | "bcrypt"
        | "argon2id"
        | "argon2i"
        | "pbkdf2_sha256"
        | "pbkdf2_sha512_hex"
        | "scrypt_firebase";
    }
  | undefined {
  const standard = detectStandardHasher(hash);
  if (standard) return { password: hash, passwordHasher: standard };

  const firebase = firebaseScrypt(hash);
  if (firebase) return { password: firebase, passwordHasher: "scrypt_firebase" };

  // $pbkdf2$i=600000,d=sha256$<salt>$<key>, with the params in any order.
  const pbkdf2 = /^\$pbkdf2\$([^$]+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(hash);
  if (!pbkdf2) return undefined;
  const [, rawParams = "", rawSalt = "", rawKey = ""] = pbkdf2;
  if (!canonicalBase64(rawSalt) || !canonicalBase64(rawKey)) return undefined;
  const params = new URLSearchParams(rawParams.replaceAll(",", "&"));
  const iterations = params.get("i") ?? "";
  if (!/^[1-9]\d*$/.test(iterations)) return undefined;
  const salt = Buffer.from(rawSalt, "base64");
  const key = Buffer.from(rawKey, "base64");

  // clerk_go's limits (pkg/hash): pbkdf2_sha256 derives exactly 32 bytes in at
  // most 2,000,000 iterations; pbkdf2_sha512_hex takes at most 420,000, a
  // 1 to 1,024-byte salt, and a 16 to 1,024-byte key. Past them, the user
  // create fails rather than dropping the password.
  const iterationCount = Number(iterations);
  switch (params.get("d")) {
    case "sha256":
      if (key.length !== 32 || iterationCount > 2_000_000) return undefined;
      return {
        password: `pbkdf2_sha256$${iterations}$${salt.toString("base64")}$${key.toString("base64")}`,
        passwordHasher: "pbkdf2_sha256",
      };
    case "sha512":
      if (
        iterationCount > 420_000 ||
        salt.length < 1 ||
        salt.length > 1024 ||
        key.length < 16 ||
        key.length > 1024
      ) {
        return undefined;
      }
      return {
        password: `pbkdf2_sha512_hex$${iterations}$${salt.toString("hex")}$${key.toString("hex")}`,
        passwordHasher: "pbkdf2_sha512_hex",
      };
    default:
      return undefined;
  }
}

/**
 * Rewrites a WorkOS `$firebase-scrypt$` hash into `scrypt_firebase`'s layout,
 * `hash$salt$signerKey$saltSeparator$rounds$memCost` in padded base64, or
 * returns `undefined`.
 *
 * WorkOS documents only the `@phc/format` call that builds the string
 * (https://workos.com/docs/migrate/firebase):
 * `$firebase-scrypt$v=1$r=<rounds>,m=<mem_cost>,ss=<salt separator>,sk=<signer key>$<salt>$<hash>`.
 * `m` is taken to be Firebase's `mem_cost` (log2 of N, 14 by default), which
 * is what the guide passes in and what `scrypt_firebase` expects. No real
 * WorkOS export has confirmed it.
 */
function firebaseScrypt(hash: string): string | undefined {
  const match = /^\$firebase-scrypt\$v=1\$([^$]+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(hash);
  if (!match) return undefined;
  const [, rawParams = "", salt = "", digest = ""] = match;
  const params = new Map(
    rawParams.split(",").map((param) => param.split("=", 2) as [string, string]),
  );
  const rounds = params.get("r") ?? "";
  const memCost = params.get("m") ?? "";
  const saltSeparator = params.get("ss");
  const signerKey = params.get("sk");
  if (params.size !== 4 || !saltSeparator || !signerKey) return undefined;
  if (![salt, digest, saltSeparator, signerKey].every(canonicalBase64)) return undefined;

  // clerk_go's limits (pkg/hash/scrypt.go): rounds and mem cost 1 to 16, a
  // signer key of at least 16 bytes, and a digest as long as the signer key.
  const inRange = (value: string) => /^\d+$/.test(value) && +value >= 1 && +value <= 16;
  const key = Buffer.from(signerKey, "base64");
  if (!inRange(rounds) || !inRange(memCost) || key.length < 16) return undefined;
  if (Buffer.from(digest, "base64").length !== key.length) return undefined;

  const padded = (value: string) => Buffer.from(value, "base64").toString("base64");
  return [
    padded(digest),
    padded(salt),
    padded(signerKey),
    padded(saltSeparator),
    rounds,
    memCost,
  ].join("$");
}

const workosSource = {
  key: "workos",
  label: "WorkOS",
  description:
    "Works with WorkOS's User Management API. Password hashes come from WorkOS support as a CSV, merged in by `export workos --password-hashes`.",
  carries: {
    passwords: {
      level: "partial",
      note: "Only from the CSV WorkOS support sends, merged in by `export workos --password-hashes`. bcrypt, argon2id, argon2i, firebase-scrypt, and most pbkdf2 hashes carry over. Users with any other format lose their WorkOS password.",
    },
    mfa: { level: "no", note: "WorkOS returns TOTP secrets at enrollment only." },
    metadata: {
      level: "yes",
      note: "`metadata` → private metadata, with WorkOS's `external_id` as `workosExternalId`; the WorkOS `id` becomes the Clerk external ID. Keys an app exposed through a WorkOS JWT template belong in public metadata: move them after the import.",
    },
  },
  transformer: {
    id: "userId",
    email: "email",
    email_verified: "emailVerified",
    first_name: "firstName",
    last_name: "lastName",
    // Only a backend with the secret key can set it, and the client never sees
    // it unless a JWT template puts a key in the token: private, not the
    // user-editable unsafe metadata, which an app could be trusting for a plan.
    metadata: "privateMetadata",
    external_id: "workosExternalId",
    created_at: "createdAt",
    password_hash: "password",
  },
  postTransform: (user) => {
    routeByVerification(user, "email", "emailVerified", "boolean");
    applyDetectedHash(user, detectWorkOsHash);

    if (user.workosExternalId) {
      const metadata =
        user.privateMetadata && typeof user.privateMetadata === "object"
          ? user.privateMetadata
          : {};
      user.privateMetadata = { ...metadata, workosExternalId: String(user.workosExternalId) };
    }
    delete user.workosExternalId;
  },
} satisfies SourceEntry;

export default workosSource;
