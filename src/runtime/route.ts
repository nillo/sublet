/**
 * Observable route resolution.
 *
 * `resolveRoute` stays a pure function — it is the piece with the interesting
 * branching and it should remain testable without a logger. This wrapper is the
 * runtime boundary that turns one resolution into exactly one `route` event,
 * for successes and failures alike.
 *
 * Both dialects call through here rather than logging in their own handlers.
 * Logging after normalization instead would miss every throw (they propagate
 * straight past the handler into `sendError`) and could not recover which pin
 * mechanism won, because the preference list is flattened by then.
 */

import {
  resolveRoute,
  UnknownModelError,
  UnroutableModelError,
  type RouteDecision,
  type RouteResolution,
} from "../catalog/models.ts";
import type { BackendId } from "../backends/types.ts";
import type { Logger } from "./log.ts";

/** How the caller expressed a provider preference, when one won. */
export type RoutePin =
  | "modelPrefix"     // `provider:model` in the model string
  | "providerHeader"  // the `x-sublet-provider` header
  | "providerBody"    // OpenRouter's `provider` routing block
  | "none";

/**
 * A provider preference that still remembers where each entry came from.
 *
 * `resolveRoute` takes a flat `BackendId[]`, so provenance has to be carried
 * alongside it and joined back afterwards against the backend that actually won.
 */
export interface SourcedPreference {
  order: BackendId[];
  sources: ReadonlyMap<BackendId, RoutePin>;
  allowFallbacks: boolean;
}

export interface RouteRequest {
  /** The model string as resolved for routing — already defaulted if absent. */
  input: string;
  /** False when the request body carried no model and the default filled in. */
  modelProvided: boolean;
  preference: SourcedPreference;
  allowMeteredFallback: boolean;
  meteredAvailable: boolean;
  defaultModel?: string | undefined;
  dialect: "openai" | "anthropic";
  requestId: string;
}

/**
 * An omitted model is defaulted before resolution, so the resolver reports it
 * as an ordinary `catalogDefault`. Surfaced separately because "the client never
 * asked for anything" and "the client asked for exactly this" debug differently.
 */
export type LoggedDecision = RouteDecision | "missingModelDefault";

function pinOf(preference: SourcedPreference, resolution: RouteResolution): RoutePin {
  if (resolution.decision === "modelPrefix" || resolution.decision === "openrouterPassthrough") {
    return "modelPrefix";
  }
  if (resolution.matchedFromOrder) {
    // Never guess a channel. An incomplete source map is a caller bug, and
    // inventing "providerHeader" would put a confident wrong answer in a log
    // whose entire job is telling an operator where the pin came from.
    return preference.sources.get(resolution.matchedFromOrder) ?? "none";
  }
  return "none";
}

export function resolveAndLogRoute(log: Logger, req: RouteRequest): RouteResolution {
  const base = {
    request_id: req.requestId,
    dialect: req.dialect,
    // Caller-controlled text. Safe to emit raw because the log sink escapes
    // control characters and caps length; hashing it here would hide the single
    // field an operator most needs to see.
    //
    // `input` is already the configured default when the body carried no model,
    // so reporting it as the requested model would claim the client asked for
    // something it never named.
    requested_model: req.modelProvided ? req.input : "<omitted>",
    ...(req.modelProvided ? {} : { route_input: req.input }),
  };

  try {
    const resolution = resolveRoute(req.input, {
      order: req.preference.order,
      allowFallbacks: req.preference.allowFallbacks,
      allowMeteredFallback: req.allowMeteredFallback,
      meteredAvailable: req.meteredAvailable,
      ...(req.defaultModel ? { defaultModel: req.defaultModel } : {}),
    });

    const decision: LoggedDecision =
      !req.modelProvided && resolution.decision === "catalogDefault"
        ? "missingModelDefault"
        : resolution.decision;

    log.debug("route", {
      ...base,
      outcome: "resolved",
      decision,
      resolved_model: resolution.model.id,
      backend: resolution.model.backend,
      upstream_model: resolution.model.upstreamId,
      pin: pinOf(req.preference, resolution),
      available_providers: resolution.available,
      // True whenever the answer is billed, including an explicit OpenRouter pin.
      metered: resolution.model.backend === "openrouter",
      // True only for the automatic uncatalogued-model branch.
      metered_fallback: resolution.decision === "meteredCatalogFallback",
      ...(resolution.substitutedFor ? { substituted_for: resolution.substitutedFor } : {}),
    });
    return resolution;
  } catch (error) {
    if (error instanceof UnknownModelError || error instanceof UnroutableModelError) {
      log.debug("route", {
        ...base,
        outcome: "error",
        // The structured enum, never the message — that text interpolates the
        // caller's own model string.
        failure: error.failure,
        available_providers: error.available,
        metered: false,
        metered_fallback: false,
      });
    }
    throw error;
  }
}
