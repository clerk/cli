import { describe, expect, test } from "bun:test";
import { translatePlapiError } from "./errors.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { DeployRequestError, PlapiRequestError } from "../../lib/errors.ts";

const planError = (meta?: Record<string, unknown>) =>
  new PlapiRequestError({
    status: 402,
    body: JSON.stringify({
      errors: [
        {
          code: "unsupported_subscription_plan_features",
          message: "unsupported plan features",
          ...(meta ? { meta } : {}),
        },
      ],
    }),
    url: "https://x",
  });

describe("translatePlapiError", () => {
  test("lists unsupported features from meta.unsupported_features on 402", () => {
    const error = translatePlapiError(
      planError({ unsupported_features: ["app:allowlist", "app:remove_branding"] }),
    );

    expect(error).toBeInstanceOf(DeployRequestError);
    const deployError = error as DeployRequestError;
    expect(deployError.code).toBe(ERROR_CODE.PLAN_INSUFFICIENT);
    expect(deployError.docsUrl).toBe("https://clerk.com/pricing");
    expect(deployError.message).toContain("• app:allowlist");
    expect(deployError.message).toContain("• app:remove_branding");
    expect(deployError.message).not.toContain("doesn't cover all the features");
  });

  test("falls back to the generic plan message when unsupported_features is empty", () => {
    const error = translatePlapiError(planError({ unsupported_features: [] }));

    expect(error).toBeInstanceOf(DeployRequestError);
    const deployError = error as DeployRequestError;
    expect(deployError.code).toBe(ERROR_CODE.PLAN_INSUFFICIENT);
    expect(deployError.message).toContain("doesn't cover all the features");
    expect(deployError.message).not.toContain("•");
  });

  test("names the parameter of an invalid form field", () => {
    const error = translatePlapiError(
      new PlapiRequestError({
        status: 422,
        body: JSON.stringify({
          errors: [
            {
              code: "form_param_format_invalid",
              message: "is invalid",
              meta: { param_name: "domain" },
            },
          ],
        }),
        url: "x",
      }),
    );

    expect(error).toStrictEqual(
      new DeployRequestError({
        message: "is invalid (parameter: domain)",
        code: ERROR_CODE.FORM_PARAM_INVALID,
      }),
    );
  });

  test("passes an untranslated failure through unchanged", () => {
    const error = new PlapiRequestError({
      status: 500,
      body: JSON.stringify({ errors: [{ code: "server_error" }] }),
      url: "x",
    });

    expect(translatePlapiError(error)).toBe(error);
  });

  // A 404 reads as the application being gone unless the request says
  // otherwise: requests for one of its domains do, since the application was
  // read moments earlier.
  const notFound = () =>
    new PlapiRequestError({
      status: 404,
      body: JSON.stringify({ errors: [{ code: "resource_not_found" }] }),
      url: "https://x",
    });

  test("a 404 means the application is gone by default", () => {
    const error = translatePlapiError(notFound());

    expect(error).toBeInstanceOf(DeployRequestError);
    expect((error as DeployRequestError).code).toBe(ERROR_CODE.NOT_LINKED);
    expect((error as DeployRequestError).message).toContain(
      "Run `clerk link` to re-link this directory.",
    );
  });

  test("onNotFound replaces the 404 translation", () => {
    const replacement = new DeployRequestError({
      message: "domain status not readable",
      code: ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED,
    });

    expect(translatePlapiError(notFound(), { onNotFound: () => replacement })).toBe(replacement);
  });

  // True of `clerk deploy`, not of Clerk: the backend can put production on
  // some providers' domains through a proxy that this create doesn't set up.
  test("a provider-domain refusal says why clerk deploy can't use the domain", () => {
    const error = translatePlapiError(
      new PlapiRequestError({
        status: 400,
        body: JSON.stringify({
          errors: [{ code: "provider_domain_operation_not_allowed_for_api" }],
        }),
        url: "https://x",
      }),
    );

    expect(error).toBeInstanceOf(DeployRequestError);
    expect((error as DeployRequestError).code).toBe(ERROR_CODE.PROVIDER_DOMAIN_NOT_ALLOWED);
    expect((error as DeployRequestError).message).toBe(
      "The home URL points to a hosting provider's domain (e.g. *.vercel.app, *.replit.app). " +
        "`clerk deploy` sets up production through DNS records, so it needs a domain you can add them to.",
    );
  });
});
