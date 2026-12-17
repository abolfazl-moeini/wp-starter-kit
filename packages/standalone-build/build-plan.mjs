/**
 * BuildPlan — Versioned Pipeline Contract & Capability Model
 *
 * Single source of truth for build capability configuration,
 * target PHP, source descriptors, preservation, and asset policies.
 *
 * Implements Task 0 and addresses C1–C4 and R17 from protection-pipeline-fix-plan-v2.md.
 */

import crypto from "node:crypto";
import path from "node:path";

export const BUILD_PLAN_SCHEMA_VERSION = "2.0.0";

/**
 * Unresolved Architectural Choices (C1–C4)
 * Hard entry contracts documented per fix plan v2.
 */
export const UNRESOLVED_CHOICES = Object.freeze({
  C1_SHORT_NAME_COLLISIONS: Object.freeze({
    id: "C1",
    title: "Short-name collisions under namespace flattening",
    status: "LOCKED_FAIL_CLOSED",
    policy:
      "Two distinct FQCNs flattening to the same short name must fail closed and report all colliding FQCNs and source paths. class_alias cannot solve function, constant, serialized-name, or reflection collisions.",
    gatedTask: 6,
  }),
  C2_LEGACY_OBFUSCATE_OPTION: Object.freeze({
    id: "C2",
    title: "Legacy obfuscate option migration",
    status: "DOCUMENTED_PRESETS",
    policy:
      "Legacy flags (--profile=s, --profile=clean, --obfuscate) resolve to documented presets without silently changing semantics. Programmatic callers should use explicit capability flags.",
    gatedTask: 8,
  }),
  C3_CLOSURE_BOUNDARY: Object.freeze({
    id: "C3",
    title: "Framework closure boundary",
    status: "EXPLICIT_PROVIDER_REQUIRED",
    policy:
      "Standalone inline-framework mode requires absorbing all required runtime dependencies. Provider roots must be explicitly resolved; missing or ambiguous providers fail closed before writes.",
    gatedTask: 7,
  }),
  C4_EXTENDED_SPAGHETTI: Object.freeze({
    id: "C4",
    title: "Extended spaghetti scope",
    status: "MINIMUM_MODE_CONFIRMED",
    policy:
      "Minimum spaghetti provides namespace flattening and duck-typed ModuleLoader while retaining names and comments. Extended spaghetti (inheritance/ancestor flattening) is deferred/blocked on C4 confirmation.",
    gatedTask: 11,
  }),
});

/**
 * Core capability flags that can be independently selected.
 */
export const CAPABILITY_FLAGS = Object.freeze([
  "inlineFramework",
  "spaghetti",
  "obfuscate",
]);

/**
 * Documented legacy presets.
 */
export const LEGACY_PRESETS = Object.freeze({
  clean: Object.freeze({
    inlineFramework: true,
    spaghetti: false,
    obfuscate: false,
    minifyAssets: false,
    stripComments: false,
  }),
  standalone: Object.freeze({
    inlineFramework: true,
    spaghetti: false,
    obfuscate: false,
    minifyAssets: false,
    stripComments: false,
  }),
  spaghetti: Object.freeze({
    inlineFramework: false,
    spaghetti: true,
    obfuscate: false,
    minifyAssets: false,
    stripComments: false,
  }),
  s: Object.freeze({
    inlineFramework: true,
    spaghetti: true,
    obfuscate: true,
    minifyAssets: true,
    stripComments: true,
  }),
});

const SUPPORTED_PHP_TARGETS = new Set(["7.4", "8.0", "8.1", "8.2", "8.3", "8.4", "8.5"]);

/**
 * Release routing (per-target, registry-driven, fail-closed).
 *
 * A target without a declared buildProfile must never silently inherit
 * another target's protection level: the caller supplies the registry
 * mapping and an unknown consumer is a hard error.
 */
export const RELEASE_PROFILES = Object.freeze({
  "profile-s": "s",
  "standalone-spaghetti": "spaghetti",
  "standalone": "standalone",
});

function normalizeReleaseProfile(value) {
  const profile = String(value).trim().toLowerCase();
  if (profile === "s" || profile === "profile-s") {
    return "s";
  }
  if (profile === "spaghetti" || profile === "standalone-spaghetti") {
    return "spaghetti";
  }
  if (profile === "standalone") {
    return "standalone";
  }
  // Central `--profile=clean` is the inline-only (standalone) preset; the
  // assembler-level legacy name and the registry-level name denote the same
  // capability tuple, so alias instead of rejecting a documented profile.
  if (profile === "clean") {
    return "standalone";
  }
  return null;
}

export function resolveReleaseProfile(consumer, registryEntry, explicitProfile = null) {
  const raw =
    explicitProfile === null || explicitProfile === undefined || explicitProfile === ""
      ? null
      : String(explicitProfile).trim().toLowerCase();

  // `--profile=auto` means "use the registry default for this consumer".
  const requested = raw === "auto" ? null : normalizeReleaseProfile(raw);

  if (raw !== null && raw !== "auto" && requested === null) {
    throw new Error(`Invalid release profile '${explicitProfile}' for consumer '${consumer}'`);
  }

  if (requested !== null) {
    return requested;
  }

  const declared = registryEntry && typeof registryEntry.buildProfile === "string" ? registryEntry.buildProfile : null;
  if (declared === null) {
    throw new Error(
      `Consumer '${consumer}' has no buildProfile in the target registry (fail-closed, no implicit protection level)`
    );
  }

  const profile = normalizeReleaseProfile(declared);
  if (profile === null) {
    throw new Error(`Consumer '${consumer}' declares unsupported buildProfile '${declared}'`);
  }

  return profile;
}

/**
 * Computes a deterministic identity string and SHA-256 fingerprint for a BuildPlan.
 */
export function canonicalJson(value) {
  if (value === undefined) {
    return "null";
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

export function computePlanFingerprint(planData) {
  const canonical = {
    schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
    consumer: planData.consumer,
    capabilities: {
      inlineFramework: Boolean(planData.capabilities?.inlineFramework),
      spaghetti: Boolean(planData.capabilities?.spaghetti),
      obfuscate: Boolean(planData.capabilities?.obfuscate),
      frameworkFlatten: Boolean(planData.capabilities?.frameworkFlatten),
      frameworkStrip: Boolean(planData.capabilities?.frameworkStrip),
      frameworkMangle: Boolean(planData.capabilities?.frameworkMangle),
      stripComments: Boolean(planData.capabilities?.stripComments),
    },
    targetPhp: planData.targetPhp,
    functionPrefix: planData.functionPrefix || null,
    skipZip: Boolean(planData.skipZip),
    assetPolicy: {
      minifyAssets: Boolean(planData.assetPolicy?.minifyAssets),
      mirrorUnminified: Boolean(planData.assetPolicy?.mirrorUnminified),
      preserveReadable: Boolean(planData.assetPolicy?.preserveReadable),
      overwriteExistingMin: Boolean(planData.assetPolicy?.overwriteExistingMin),
    },
    preservationPolicy: {
      frozenClasses: [...(planData.preservationPolicy?.frozenClasses || [])].sort(),
      frozenFunctions: [...(planData.preservationPolicy?.frozenFunctions || [])].sort(),
      frozenConstants: [...(planData.preservationPolicy?.frozenConstants || [])].sort(),
      frozenProperties: [...(planData.preservationPolicy?.frozenProperties || [])].sort(),
      frozenMethods: [...(planData.preservationPolicy?.frozenMethods || [])].sort(),
      frozenVars: [...(planData.preservationPolicy?.frozenVars || [])].sort(),
      gettextDomains: [...(planData.preservationPolicy?.gettextDomains || [])].sort(),
      reflectionCallbacks: [...(planData.preservationPolicy?.reflectionCallbacks || [])].sort(),
    },
    source: {
      consumer: planData.consumer,
      frameworkProvider: planData.source?.frameworkProvider || null,
      bootstrapFile: planData.source?.bootstrapFile || null,
      consumerNamespace: planData.source?.consumerNamespace || null,
    },
  };

  return crypto.createHash("sha256").update(canonicalJson(canonical)).digest("hex");
}

/**
 * Derives a human-readable and deterministic artifact tag from capability flags.
 */
export function deriveCapabilityTag(capabilities) {
  const parts = [];
  if (capabilities.inlineFramework) parts.push("standalone");
  if (capabilities.spaghetti) parts.push("spaghetti");
  if (capabilities.obfuscate) parts.push("obfuscated");
  return parts.length > 0 ? parts.join("-") : "clean";
}

/**
 * Single effective transform policy derived once from the plan capabilities.
 *
 * This is the ONLY place stage flags are decided. The assembler passes this
 * policy verbatim to --dump-map, --batch, the artifact verifier, and the
 * manifest writer, so the observed transformation can never diverge from
 * the plan (P1-03). Defaults reproduce the historically shipped assembler
 * flag derivation exactly, with the frameworkMangle contradiction resolved:
 *   flatten=spaghetti, mangle=obfuscate, strip=obfuscate,
 *   frameworkFlatten=inline&&obfuscate, frameworkStrip=inline,
 *   frameworkMangle=inline&&obfuscate.
 * Explicit plan fields (frameworkFlatten/frameworkStrip/frameworkMangle/
 * stripComments) always win over the defaults.
 */
export function deriveTransformPolicy(capabilities = {}) {
  const inlineFramework = Boolean(capabilities.inlineFramework);
  const spaghetti = Boolean(capabilities.spaghetti);
  const obfuscate = Boolean(capabilities.obfuscate);
  return Object.freeze({
    flatten: spaghetti,
    mangle: obfuscate,
    stripComments:
      capabilities.stripComments !== undefined ? Boolean(capabilities.stripComments) : obfuscate,
    frameworkFlatten:
      capabilities.frameworkFlatten !== undefined
        ? Boolean(capabilities.frameworkFlatten)
        : Boolean(inlineFramework && obfuscate),
    frameworkStrip:
      capabilities.frameworkStrip !== undefined
        ? Boolean(capabilities.frameworkStrip)
        : inlineFramework,
    frameworkMangle:
      capabilities.frameworkMangle !== undefined
        ? Boolean(capabilities.frameworkMangle)
        : Boolean(inlineFramework && obfuscate),
  });
}

/**
 * Single stable mapping from a capability tuple to the manifest
 * `resolvedProfile` label (P1-03 §4). Shared by the planner, the assembler,
 * and manifest validation so every accepted tuple is self-consistent.
 * Legacy labels are preserved: Profile S = (inline, spaghetti, obfuscate),
 * clean = inline-only or no transforms, standalone-spaghetti =
 * spaghetti without obfuscation (with or without inlining).
 */
export function deriveResolvedProfile(capabilities = {}) {
  const inlineFramework = Boolean(capabilities.inlineFramework);
  const spaghetti = Boolean(capabilities.spaghetti);
  const obfuscate = Boolean(capabilities.obfuscate);
  if (inlineFramework && spaghetti && obfuscate) {
    return "s";
  }
  if (!spaghetti && !obfuscate) {
    return "clean";
  }
  if (spaghetti && !obfuscate) {
    return "standalone-spaghetti";
  }
  return deriveCapabilityTag(capabilities);
}

export function resolveArtifactZipName(plan) {
  const tag = plan?.artifactIdentity?.capabilityTag || deriveCapabilityTag(plan?.capabilities || {});
  const consumer = plan?.consumer || "plugin";
  if (tag === "standalone-spaghetti-obfuscated") {
    return `${consumer}-profile-s.zip`;
  }
  if (tag === "clean" || tag === "standalone") {
    return `${consumer}.zip`;
  }
  return `${consumer}-${tag}.zip`;
}

const ALLOWED_BUILD_PLAN_OPTIONS = new Set([
  "consumer",
  "profile",
  "targetPhp",
  "phpTarget",
  "inlineFramework",
  "spaghetti",
  "obfuscate",
  "isObfuscate",
  "frameworkFlatten",
  "frameworkStrip",
  "frameworkMangle",
  "sourceRoot",
  "contentRoot",
  "pluginsDir",
  "pluginsDirArg",
  "frameworkProvider",
  "minifyAssets",
  "mirrorUnminified",
  "preserveReadable",
  "overwriteExistingMin",
  "skipZip",
  "stripComments",
  "functionPrefix",
  "frozenClasses",
  "frozenFunctions",
  "frozenConstants",
  "frozenProperties",
  "frozenMethods",
  "frozenVars",
  "gettextDomains",
  "reflectionCallbacks",
  "signal",
  "phpBin",
  "enforceTargetPhp",
  "emitDistDir",
  "bootstrapFile",
  "consumerNamespace",
  "argv",
]);

const BOOLEAN_OPTION_KEYS = new Set([
  "inlineFramework",
  "spaghetti",
  "obfuscate",
  "isObfuscate",
  "frameworkFlatten",
  "frameworkStrip",
  "frameworkMangle",
  "minifyAssets",
  "mirrorUnminified",
  "preserveReadable",
  "overwriteExistingMin",
  "skipZip",
  "stripComments",
  "enforceTargetPhp",
  "emitDistDir",
]);

/**
 * Creates and validates a versioned BuildPlan.
 *
 * @param {Object} rawOptions User / CLI / programmatic options
 * @returns {Readonly<Object>} Immutable, validated BuildPlan
 */
export function createBuildPlan(rawOptions = {}) {
  if (!rawOptions || typeof rawOptions !== "object" || Array.isArray(rawOptions)) {
    throw new Error("BuildPlan options must be a non-null object");
  }

  for (const key of Object.keys(rawOptions)) {
    if (!ALLOWED_BUILD_PLAN_OPTIONS.has(key)) {
      throw new Error(`Unknown BuildPlan option '${key}'`);
    }
    if (BOOLEAN_OPTION_KEYS.has(key) && rawOptions[key] !== undefined && rawOptions[key] !== null) {
      if (typeof rawOptions[key] !== "boolean") {
        throw new Error(`BuildPlan option '${key}' must be a boolean, got ${typeof rawOptions[key]}`);
      }
    }
  }

  const consumer = String(rawOptions.consumer || "").trim();
  if (!consumer) {
    throw new Error("BuildPlan prerequisite missing: 'consumer' slug is required");
  }

  const rawProfile = rawOptions.profile !== undefined && rawOptions.profile !== null
    ? String(rawOptions.profile).trim().toLowerCase()
    : null;
  if (rawProfile !== null && rawProfile !== "clean" && rawProfile !== "s" && rawProfile !== "spaghetti" && rawProfile !== "standalone" && rawProfile !== "custom") {
    throw new Error(`Invalid profile '${rawOptions.profile}'. Allowed: clean, s, spaghetti, standalone, custom`);
  }

  // Resolve target PHP
  const targetPhp = String(rawOptions.targetPhp || rawOptions.phpTarget || "7.4").trim();
  if (!SUPPORTED_PHP_TARGETS.has(targetPhp)) {
    throw new Error(
      `BuildPlan invalid target PHP '${targetPhp}'. Supported: ${[...SUPPORTED_PHP_TARGETS].join(", ")}`
    );
  }

  // Resolve capability flags
  let inlineFramework = false;
  let spaghetti = false;
  let obfuscate = false;

  // Independent capability selectors. `obfuscate` / `isObfuscate` alone remain
  // the legacy Profile S preset (C2) and must not silently become obfuscate-only.
  const hasIndependentCapability =
    rawOptions.inlineFramework !== undefined || rawOptions.spaghetti !== undefined;

  const legacyProfile = rawOptions.profile ? String(rawOptions.profile).toLowerCase() : null;
  const legacyIsObfuscate = rawOptions.isObfuscate !== undefined ? Boolean(rawOptions.isObfuscate) : null;

  if (legacyProfile === "s" && legacyIsObfuscate === false) {
    throw new Error(
      "Contradictory options: profile='s' cannot claim isObfuscate=false without transform"
    );
  }
  if (legacyProfile === "clean" && (rawOptions.obfuscate === true || legacyIsObfuscate === true)) {
    throw new Error(
      "Contradictory options: profile='clean' cannot be combined with obfuscate=true or spaghetti=true"
    );
  }
  if (legacyProfile === "spaghetti" && (rawOptions.obfuscate === true || legacyIsObfuscate === true)) {
    throw new Error(
      "Contradictory options: profile='spaghetti' cannot be combined with obfuscate=true"
    );
  }

  if (hasIndependentCapability) {
    inlineFramework = Boolean(rawOptions.inlineFramework);
    spaghetti = Boolean(rawOptions.spaghetti);
    obfuscate = Boolean(rawOptions.obfuscate ?? legacyIsObfuscate ?? legacyProfile === "s");

    if (legacyProfile === "clean" && (obfuscate || spaghetti)) {
      throw new Error(
        "Contradictory options: profile='clean' cannot be combined with obfuscate=true or spaghetti=true"
      );
    }
    if (legacyProfile === "spaghetti" && obfuscate) {
      throw new Error(
        "Contradictory options: profile='spaghetti' cannot be combined with obfuscate=true"
      );
    }
    if (legacyProfile === "s" && !(inlineFramework && spaghetti && obfuscate)) {
      throw new Error(
        "Contradictory options: profile='s' requires inlineFramework, spaghetti, and obfuscate"
      );
    }
  } else if (legacyProfile === "clean") {
    inlineFramework = LEGACY_PRESETS.clean.inlineFramework;
    spaghetti = LEGACY_PRESETS.clean.spaghetti;
    obfuscate = LEGACY_PRESETS.clean.obfuscate;
  } else if (legacyProfile === "standalone") {
    inlineFramework = LEGACY_PRESETS.standalone.inlineFramework;
    spaghetti = LEGACY_PRESETS.standalone.spaghetti;
    obfuscate = LEGACY_PRESETS.standalone.obfuscate;
  } else if (legacyProfile === "spaghetti") {
    inlineFramework = LEGACY_PRESETS.spaghetti.inlineFramework;
    spaghetti = LEGACY_PRESETS.spaghetti.spaghetti;
    obfuscate = LEGACY_PRESETS.spaghetti.obfuscate;
  } else if (legacyProfile === "s" || legacyIsObfuscate === true || rawOptions.obfuscate) {
    inlineFramework = LEGACY_PRESETS.s.inlineFramework;
    spaghetti = LEGACY_PRESETS.s.spaghetti;
    obfuscate = LEGACY_PRESETS.s.obfuscate;
  } else {
    inlineFramework = false;
    spaghetti = false;
    obfuscate = false;
  }

  // Effective stage flags. Defaults reproduce the historically shipped
  // assembler derivation (see deriveTransformPolicy); explicit booleans are
  // honored verbatim and flow unchanged into the transformer, verifier,
  // and manifest. Framework-only stages require inlining: enabling one
  // while inlineFramework=false is a contradictory plan, rejected here
  // (before any source staging) instead of being silently dropped later.
  const frameworkFlatten = rawOptions.frameworkFlatten !== undefined
    ? Boolean(rawOptions.frameworkFlatten)
    : Boolean(inlineFramework && obfuscate);
  const frameworkStrip = rawOptions.frameworkStrip !== undefined
    ? Boolean(rawOptions.frameworkStrip)
    : Boolean(inlineFramework);
  const frameworkMangle = rawOptions.frameworkMangle !== undefined
    ? Boolean(rawOptions.frameworkMangle)
    : Boolean(inlineFramework && obfuscate);
  const stripComments = rawOptions.stripComments !== undefined
    ? Boolean(rawOptions.stripComments)
    : Boolean(obfuscate);

  for (const field of ["frameworkFlatten", "frameworkStrip", "frameworkMangle"]) {
    if (!inlineFramework && rawOptions[field] === true) {
      throw new Error(
        `Contradictory options: '${field}'=true requires inlineFramework=true (framework track is inactive when inlining is off)`,
      );
    }
  }

  const capabilities = Object.freeze({
    inlineFramework,
    spaghetti,
    obfuscate,
    frameworkFlatten,
    frameworkStrip,
    frameworkMangle,
    stripComments,
  });

  // Project-reserved global function prefix (e.g. "myplugin_"): functions
  // with this prefix are frozen (never mangled) because they form a public
  // cross-artifact contract (theme/plugin A calls plugin B's functions by
  // name). Sourced from build.config.json -> functionPrefix; the transformer
  // enforces the same pattern fail-closed. Null means no extra reservation.
  let functionPrefix = null;
  if (rawOptions.functionPrefix !== undefined && rawOptions.functionPrefix !== null) {
    if (typeof rawOptions.functionPrefix !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*_$/.test(rawOptions.functionPrefix)) {
      throw new Error(
        "BuildPlan option 'functionPrefix' must match ^[A-Za-z_][A-Za-z0-9_]*_$ (e.g. \"myplugin_\"), got " +
          JSON.stringify(rawOptions.functionPrefix),
      );
    }
    functionPrefix = rawOptions.functionPrefix;
  }

  // Source / provider descriptors
  const source = Object.freeze({
    consumer,
    sourceRoot: rawOptions.sourceRoot ? path.resolve(rawOptions.sourceRoot) : null,
    contentRoot: rawOptions.contentRoot ? path.resolve(rawOptions.contentRoot) : null,
    pluginsDir: rawOptions.pluginsDir ? path.resolve(rawOptions.pluginsDir) : null,
    frameworkProvider: rawOptions.frameworkProvider || null,
    bootstrapFile: rawOptions.bootstrapFile || null,
    consumerNamespace: rawOptions.consumerNamespace || null,
  });

  // Asset policy
  // Clean, inline-only, and spaghetti-only preserve readable originals by default
  const isLegacyProfileS =
    !hasIndependentCapability &&
    (legacyProfile === "s" ||
      (Boolean(rawOptions.obfuscate ?? legacyIsObfuscate) && rawOptions.profile === undefined));
  const defaultMinifyAssets = isLegacyProfileS ? LEGACY_PRESETS.s.minifyAssets : false;
  const minifyAssets = Boolean(rawOptions.minifyAssets ?? defaultMinifyAssets);
  const mirrorUnminified = Boolean(rawOptions.mirrorUnminified ?? true);
  const preserveReadable = Boolean(rawOptions.preserveReadable ?? !minifyAssets);
  const overwriteExistingMin = Boolean(rawOptions.overwriteExistingMin);
  const skipZip = Boolean(rawOptions.skipZip);

  const assetPolicy = Object.freeze({
    minifyAssets,
    mirrorUnminified,
    preserveReadable,
    overwriteExistingMin,
  });

  // Preservation policy. The transformer pass derives preservation from
  // source analysis (hook strings, public contracts, reflection/dynamic
  // edges) but does not yet accept plan-supplied freeze lists: accepting
  // and fingerprinting them without transporting them into symbol
  // discovery/emission silently broke the contract (P1-03). Reject any
  // nonempty list with a field-specific diagnostic until the pass
  // implements typed transport; empty lists (the default) stay valid.
  const PRESERVATION_FIELDS = [
    "frozenClasses",
    "frozenFunctions",
    "frozenConstants",
    "frozenProperties",
    "frozenMethods",
    "frozenVars",
    "gettextDomains",
    "reflectionCallbacks",
  ];
  for (const field of PRESERVATION_FIELDS) {
    const value = rawOptions[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) {
      throw new Error(`BuildPlan option '${field}' must be an array, got ${typeof value}`);
    }
    if (value.length > 0) {
      throw new Error(
        `BuildPlan preservation option '${field}' is not implemented by the transformer pass yet: ` +
          `nonempty '${field}' (${value.length} entries) is rejected fail-closed instead of being silently ignored. ` +
          "Remove the entries (source-derived preservation still applies) or wait for typed preservation transport.",
      );
    }
  }

  const preservationPolicy = Object.freeze({
    frozenClasses: Object.freeze([...(rawOptions.frozenClasses || [])]),
    frozenFunctions: Object.freeze([...(rawOptions.frozenFunctions || [])]),
    frozenConstants: Object.freeze([...(rawOptions.frozenConstants || [])]),
    frozenProperties: Object.freeze([...(rawOptions.frozenProperties || [])]),
    frozenMethods: Object.freeze([...(rawOptions.frozenMethods || [])]),
    frozenVars: Object.freeze([...(rawOptions.frozenVars || [])]),
    gettextDomains: Object.freeze([...(rawOptions.gettextDomains || [])]),
    reflectionCallbacks: Object.freeze([...(rawOptions.reflectionCallbacks || [])]),
  });

  // Derived artifact identity
  const capabilityTag = deriveCapabilityTag(capabilities);
  const phpTag = `php${targetPhp.replace(".", "")}`;
  const artifactBaseName = `${consumer}-${phpTag}-${capabilityTag}`;

  const planFingerprint = computePlanFingerprint({
    consumer,
    capabilities,
    functionPrefix,
    targetPhp,
    assetPolicy,
    preservationPolicy,
    skipZip,
    source,
  });

  const artifactIdentity = Object.freeze({
    baseName: artifactBaseName,
    capabilityTag,
    targetPhp,
    fingerprint: planFingerprint,
    zipFileName: resolveArtifactZipName({
      consumer,
      artifactIdentity: { capabilityTag },
      capabilities,
    }),
  });

  const plan = Object.freeze({
    schemaVersion: BUILD_PLAN_SCHEMA_VERSION,
    consumer,
    targetPhp,
    // Execution inputs (P1-05): carried on the plan so the central pipeline
    // cannot drop them between CLI parsing and orchestration. They are not
    // part of the logical plan fingerprint; interpreter identity and the
    // enforcement obligation are bound into cache/toolchain fingerprints
    // and exact-target evidence instead.
    phpBin: rawOptions.phpBin ? String(rawOptions.phpBin) : null,
    enforceTargetPhp: Boolean(rawOptions.enforceTargetPhp),
    capabilities,
    functionPrefix,
    source,
    assetPolicy,
    preservationPolicy,
    artifactIdentity,
    skipZip,
    unresolvedChoices: UNRESOLVED_CHOICES,
    createdAt: new Date().toISOString(),
  });

  validateBuildPlan(plan);
  return plan;
}

/**
 * Validates a frozen BuildPlan against all required invariants.
 */
export function validateBuildPlan(plan) {
  if (!plan || typeof plan !== "object") {
    throw new Error("BuildPlan must be a non-null object");
  }
  if (plan.schemaVersion !== BUILD_PLAN_SCHEMA_VERSION) {
    throw new Error(
      `BuildPlan schema mismatch: expected '${BUILD_PLAN_SCHEMA_VERSION}', got '${plan.schemaVersion}'`
    );
  }
  if (!plan.consumer || typeof plan.consumer !== "string") {
    throw new Error("BuildPlan requires a valid 'consumer' string");
  }
  if (!SUPPORTED_PHP_TARGETS.has(plan.targetPhp)) {
    throw new Error(`BuildPlan invalid target PHP: '${plan.targetPhp}'`);
  }
  if (!plan.capabilities || typeof plan.capabilities !== "object") {
    throw new Error("BuildPlan requires capabilities object");
  }
  for (const flag of CAPABILITY_FLAGS) {
    if (typeof plan.capabilities[flag] !== "boolean") {
      throw new Error(`BuildPlan capability flag '${flag}' must be a boolean`);
    }
  }
  for (const flag of ["frameworkFlatten", "frameworkStrip", "frameworkMangle", "stripComments"]) {
    if (plan.capabilities[flag] !== undefined && typeof plan.capabilities[flag] !== "boolean") {
      throw new Error(`BuildPlan capability flag '${flag}' must be a boolean when present`);
    }
  }
  if (plan.functionPrefix !== undefined && plan.functionPrefix !== null) {
    if (typeof plan.functionPrefix !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*_$/.test(plan.functionPrefix)) {
      throw new Error(
        "BuildPlan 'functionPrefix' must match ^[A-Za-z_][A-Za-z0-9_]*_$ (e.g. \"myplugin_\")",
      );
    }
  }
  // Preservation fail-closed (P1-03): the transformer pass does not yet
  // transport plan-supplied freeze lists. Mirror the factory rejection so
  // hand-built plans cannot bypass it via validateBuildPlan.
  const PRESERVATION_POLICY_FIELDS = [
    "frozenClasses",
    "frozenFunctions",
    "frozenConstants",
    "frozenProperties",
    "frozenMethods",
    "frozenVars",
    "gettextDomains",
    "reflectionCallbacks",
  ];
  if (plan.preservationPolicy !== undefined) {
    if (!plan.preservationPolicy || typeof plan.preservationPolicy !== "object" || Array.isArray(plan.preservationPolicy)) {
      throw new Error("BuildPlan preservationPolicy must be an object when present");
    }
    for (const field of PRESERVATION_POLICY_FIELDS) {
      const value = plan.preservationPolicy[field];
      if (value === undefined || value === null) continue;
      if (!Array.isArray(value)) {
        throw new Error(`BuildPlan preservation policy '${field}' must be an array, got ${typeof value}`);
      }
      if (value.length > 0) {
        throw new Error(
          `BuildPlan preservation option '${field}' is not implemented by the transformer pass yet: ` +
            `nonempty '${field}' (${value.length} entries) is rejected fail-closed instead of being silently ignored. ` +
            "Remove the entries (source-derived preservation still applies) or wait for typed preservation transport.",
        );
      }
    }
  }
  if (!plan.artifactIdentity?.fingerprint) {
    throw new Error("BuildPlan requires artifactIdentity with fingerprint");
  }
  const expectedFingerprint = computePlanFingerprint(plan);
  if (plan.artifactIdentity.fingerprint !== expectedFingerprint) {
    throw new Error(
      `BuildPlan fingerprint mismatch: expected '${expectedFingerprint}', got '${plan.artifactIdentity.fingerprint}'`
    );
  }
  return true;
}

export { validatePhpSyntaxTree } from "./profile-s-fail-closed.mjs";
