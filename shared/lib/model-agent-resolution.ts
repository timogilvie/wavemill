import {
  DEFAULT_MODEL_REGISTRY,
  evaluateRegistryPhaseEligibility,
  explainModelSupportExclusion,
  getEffectiveRegistry,
  getStageContextWindowFloor,
  getModel,
  isCodexChatgptLaunchEligible,
  resolveCodexChatgptSuccessor,
  resolveModelSuccessor,
  type AgentType,
  type ModelRegistry,
  type NativeProviderName,
  type SupportedModelStage,
} from './model-registry.ts';
import type { CertificationPhase } from './native-agent/certification/schema.ts';
import { evaluateNativeProviderGate } from './native-agent/certification/eligibility-gate.ts';
import { resolveLaunchPriorityModel, type RoleEligibility } from './openrouter-catalog.ts';
import { explainProviderEnablementRefusal } from './provider-enablement.ts';

export type AgentResolutionPhase = 'planning' | 'coding' | 'review';

export type UnroutableReason =
  | 'invalid-model-id'
  | 'unknown-model'
  | 'no-native-capability'
  | 'native-unsupported'
  | 'lifecycle-blocked'
  | 'retirement-window'
  | 'tool-support-insufficient'
  | 'context-window-insufficient'
  | 'role-ineligible'
  | 'uncertified'
  | 'codex-chatgpt-ineligible'
  /** The model's provider is turned off in the repo config (e.g. `providers.deepseek.enabled=false`). */
  | 'provider-disabled'
  /** The model needs a native agent and `nativeAgent.enabled` is not true. */
  | 'native-disabled';

export type AgentResolution =
  | { ok: true; agent: AgentType }
  | {
    ok: false;
    reason: UnroutableReason;
    diagnostic: string;
    certifyCommand?: string;
    /**
     * Structured certification status behind the refusal (the same value the
     * diagnostic prints as `certification=`), e.g. `missing_live_canary`.
     * Exposed so callers (router guard, monitor reroute, observer) never have
     * to parse the diagnostic string (HOK-3142).
     */
    certificationStatus?: string;
  };

export type LaunchPreflightFailureReason =
  | 'retired-model-no-successor'
  | 'successor-ineligible'
  | UnroutableReason;

export type LaunchPreflight =
  | {
    ok: true;
    requestedModel: string;
    resolvedModel: string;
    agent: AgentType;
    phase: AgentResolutionPhase;
  }
  | {
    ok: false;
    requestedModel: string;
    resolvedModel: string | null;
    phase: AgentResolutionPhase;
    reason: LaunchPreflightFailureReason;
    diagnostic: string;
    remediation?: string;
    certifyCommand?: string;
  };

interface ResolveModelAgentOptions {
  model: string;
  phase: AgentResolutionPhase;
  repoDir?: string;
  registry?: ModelRegistry;
  now?: Date;
  certificationRoot?: string;
}

const SAFE_MODEL_ID_PATTERN = /^[A-Za-z0-9._/-]+(?:\[[A-Za-z0-9._-]+\])?$/;

const CERTIFICATION_PHASE_BY_AGENT_PHASE: Record<AgentResolutionPhase, CertificationPhase> = {
  planning: 'workflow',
  coding: 'patch',
  review: 'read-only',
};
const SUPPORTED_STAGE_BY_AGENT_PHASE: Record<AgentResolutionPhase, SupportedModelStage> = {
  planning: 'planning',
  coding: 'coding',
  review: 'review',
};

function certificationPhaseForAgentPhase(phase: AgentResolutionPhase): CertificationPhase {
  return CERTIFICATION_PHASE_BY_AGENT_PHASE[phase];
}

function inferHostedAgent(vendor: string | undefined): Extract<AgentType, 'claude' | 'codex'> | undefined {
  if (vendor === 'anthropic' || vendor === 'deepseek') {
    return 'claude';
  }
  if (vendor === 'openai') {
    return 'codex';
  }
  return undefined;
}

/**
 * Gate reasons that only a provider-backed live coding canary can clear. A
 * certify command for these must carry `--live-coding-canary`, otherwise the
 * operator re-runs the deterministic suite and the gate still refuses
 * (HOK-3142: the printed command did not fix the HOK-3138 stall).
 */
const LIVE_CANARY_GATE_REASONS: ReadonlySet<string> = new Set([
  'missing_live_canary',
  'stale_live_canary',
  'failed_live_canary',
  'inconclusive_live_canary',
  'non_live_canary',
  'live_canary_identity_mismatch',
  // HOK-3143: a durable identity invalidation requires a fresh canary against
  // the current alias target; the deterministic suite alone cannot clear it.
  'identity_mismatch',
]);

export function isLiveCanaryCertificationStatus(status: string | undefined): boolean {
  return status !== undefined && LIVE_CANARY_GATE_REASONS.has(status);
}

function certifyCommandFor(
  modelId: string,
  provider: NativeProviderName,
  phase: AgentResolutionPhase,
  certificationStatus?: string,
): string {
  const base = `npx tsx tools/native-agent-certify.ts --provider ${provider} --model ${modelId} --phase ${certificationPhaseForAgentPhase(phase)}`;
  return isLiveCanaryCertificationStatus(certificationStatus) ? `${base} --live-coding-canary` : base;
}

function launchPriorityRoleEligibility(modelId: string, phase: AgentResolutionPhase): {
  eligible: boolean;
  eligibleRoles?: readonly RoleEligibility[];
} {
  const launchPriorityModel = resolveLaunchPriorityModel(modelId);
  if (!launchPriorityModel) {
    return { eligible: true };
  }
  return {
    eligible: launchPriorityModel.roleEligibility.includes(phase),
    eligibleRoles: launchPriorityModel.roleEligibility,
  };
}

function buildDiagnostic(input: {
  modelId: string;
  phase: AgentResolutionPhase;
  provider?: NativeProviderName;
  reason: UnroutableReason;
  certificationStatus: string;
  certifyCommand?: string;
}): string {
  const provider = input.provider ?? 'unknown';
  const command = input.certifyCommand ?? 'unavailable';
  return `[agent-resolution] model=${input.modelId} phase=${input.phase} provider=${provider} reason=${input.reason} certification=${input.certificationStatus} certify="${command}"`;
}

function resolveRegistryBackedNativeAgent(input: {
  modelId: string;
  phase: AgentResolutionPhase;
  repoDir?: string;
  registry: ModelRegistry;
  now?: Date;
  certificationRoot?: string;
  nativeAgent: Extract<AgentType, 'native-openai' | 'native-openrouter'>;
}): AgentResolution {
  const capabilities = getModel(input.registry, input.modelId);
  const nativeCapability = capabilities?.nativeCapability;
  const provider = nativeCapability?.nativeProvider;
  const expectedProvider = input.nativeAgent === 'native-openai' ? 'openai' : 'openrouter';
  if (!nativeCapability || !provider) {
    const certifyCommand = certifyCommandFor(input.modelId, expectedProvider, input.phase);
    const diagnostic = buildDiagnostic({
      modelId: input.modelId,
      phase: input.phase,
      provider: expectedProvider,
      reason: 'no-native-capability',
      certificationStatus: 'missing-native-capability',
      certifyCommand,
    });
    return { ok: false, reason: 'no-native-capability', diagnostic, certifyCommand, certificationStatus: 'missing-native-capability' };
  }

  if (provider !== expectedProvider) {
    const diagnostic = buildDiagnostic({
      modelId: input.modelId,
      phase: input.phase,
      provider,
      reason: 'no-native-capability',
      certificationStatus: `provider-mismatch:${provider}->${expectedProvider}`,
      certifyCommand: provider ? certifyCommandFor(input.modelId, provider, input.phase) : undefined,
    });
    return {
      ok: false,
      reason: 'no-native-capability',
      diagnostic,
      certificationStatus: `provider-mismatch:${provider}->${expectedProvider}`,
      ...(provider ? { certifyCommand: certifyCommandFor(input.modelId, provider, input.phase) } : {}),
    };
  }

  if (nativeCapability.readOnlyNative === 'unsupported') {
    const diagnostic = buildDiagnostic({
      modelId: input.modelId,
      phase: input.phase,
      provider,
      reason: 'native-unsupported',
      certificationStatus: 'native-unsupported',
      certifyCommand: certifyCommandFor(input.modelId, provider, input.phase),
    });
    return {
      ok: false,
      reason: 'native-unsupported',
      diagnostic,
      certificationStatus: 'native-unsupported',
      certifyCommand: certifyCommandFor(input.modelId, provider, input.phase),
    };
  }

  const supportReason = explainModelSupportExclusion(
    input.modelId,
    SUPPORTED_STAGE_BY_AGENT_PHASE[input.phase],
    input.registry,
  );
  if (supportReason === 'blocked-lifecycle' || supportReason === 'tool-support-insufficient' || supportReason === 'context-window-insufficient') {
    const reason = supportReason === 'blocked-lifecycle' 
      ? 'lifecycle-blocked' 
      : supportReason === 'tool-support-insufficient' 
        ? 'tool-support-insufficient' 
        : 'context-window-insufficient';
    const certificationStatus = supportReason === 'blocked-lifecycle' 
      ? 'retired' 
      : supportReason === 'tool-support-insufficient' 
        ? 'tool-support:none' 
        : `context-window:${capabilities?.contextWindowTokens}<${getStageContextWindowFloor(SUPPORTED_STAGE_BY_AGENT_PHASE[input.phase])}`;
    const diagnostic = buildDiagnostic({
      modelId: input.modelId,
      phase: input.phase,
      provider,
      reason,
      certificationStatus,
    });
    return { ok: false, reason, diagnostic, certificationStatus };
  }

  const roleEligibility = launchPriorityRoleEligibility(input.modelId, input.phase);
  if (!roleEligibility.eligible) {
    const eligibleRoles = roleEligibility.eligibleRoles?.join(',') || 'none';
    const diagnostic = buildDiagnostic({
      modelId: input.modelId,
      phase: input.phase,
      provider,
      reason: 'role-ineligible',
      certificationStatus: `eligible-roles:${eligibleRoles}`,
    });
    return { ok: false, reason: 'role-ineligible', diagnostic, certificationStatus: `eligible-roles:${eligibleRoles}` };
  }

  const requiredPhase = certificationPhaseForAgentPhase(input.phase);

  if (input.repoDir) {
    const gate = evaluateNativeProviderGate({
      modelId: input.modelId,
      mode: 'task',
      requiredPhase,
      launchPhase: input.phase,
      registry: input.registry,
      repoDir: input.repoDir,
      apiKeyPresent: true,
      apiKeyEnv: 'AGENT_RESOLUTION_UNUSED',
      now: input.now,
      certificationRoot: input.certificationRoot,
    });
    if (!gate.ok) {
      const gateReason = gate.reason;
      const reason = gateReason === 'unregistered_model' ? 'no-native-capability' : 'uncertified';
      const certifyCommand = certifyCommandFor(input.modelId, provider, input.phase, gateReason);
      const diagnostic = buildDiagnostic({
        modelId: input.modelId,
        phase: input.phase,
        provider,
        reason,
        certificationStatus: gateReason,
        certifyCommand,
      });
      return { ok: false, reason, diagnostic, certifyCommand, certificationStatus: gateReason };
    }
    return { ok: true, agent: input.nativeAgent };
  }

  const eligibility = evaluateRegistryPhaseEligibility({
    modelId: input.modelId,
    phase: requiredPhase,
    registry: input.registry,
    now: input.now,
  });

  if (!eligibility.eligible) {
    const eligibilityReason = eligibility.reason;
    const certifyCommand = certifyCommandFor(input.modelId, provider, input.phase, eligibilityReason);
    const diagnostic = buildDiagnostic({
      modelId: input.modelId,
      phase: input.phase,
      provider,
      reason: 'uncertified',
      certificationStatus: eligibilityReason,
      certifyCommand,
    });
    return { ok: false, reason: 'uncertified', diagnostic, certifyCommand, certificationStatus: eligibilityReason };
  }

  return { ok: true, agent: input.nativeAgent };
}

/**
 * The one agent→provider table (HOK-3511). Provider is a function of the
 * resolved agent, never a second model lookup, so a persisted provider can
 * never disagree with its agent. `claude-openrouter` never escapes
 * {@link resolveModelAgent} (it resolves to `native-openrouter`); its row
 * exists only to satisfy the exhaustive key type.
 */
const PROVIDER_BY_AGENT: Record<AgentType, string> = {
  claude: 'anthropic',
  codex: 'openai',
  'claude-openrouter': 'native-openrouter',
  'native-openai': 'native-openai',
  'native-openrouter': 'native-openrouter',
};

export type StageExecutorResolution =
  | { ok: true; agent: AgentType; provider: string }
  | Extract<AgentResolution, { ok: false }>;

/** The provider that runs a resolved agent. Only the resolver module owns this mapping. */
export function providerForAgent(agent: AgentType): string {
  return PROVIDER_BY_AGENT[agent];
}

/**
 * The one stage executor resolver (HOK-3511): maps (model, stage, effective
 * registry) to the {agent, provider} that runs it. Every writer of a
 * `.phase-config.json` stage block, the launcher and the recovery validator
 * answer "which agent and provider run this model?" here — never by carrying
 * an agent over from an intent, a sealed route, or a persisted file.
 *
 * The registry defaults to the repo's effective registry (overlay included),
 * never to {@link DEFAULT_MODEL_REGISTRY}, so the launcher and the validator
 * cannot disagree about a repo-overlay model.
 */
export function resolveStageExecutor(opts: {
  model: string;
  stage: AgentResolutionPhase;
  repoDir?: string;
  registry?: ModelRegistry;
  now?: Date;
  certificationRoot?: string;
}): StageExecutorResolution {
  const registry = opts.registry ?? getEffectiveRegistry(opts.repoDir);
  const resolved = resolveModelAgent({
    model: opts.model,
    phase: opts.stage,
    repoDir: opts.repoDir,
    registry,
    now: opts.now,
    certificationRoot: opts.certificationRoot,
  });
  if (!resolved.ok) return resolved;
  return { ok: true, agent: resolved.agent, provider: PROVIDER_BY_AGENT[resolved.agent] };
}

export function resolveModelAgent(opts: ResolveModelAgentOptions): AgentResolution {
  const modelId = opts.model.trim();
  if (!modelId || !SAFE_MODEL_ID_PATTERN.test(modelId)) {
    return {
      ok: false,
      reason: 'invalid-model-id',
      diagnostic: buildDiagnostic({
        modelId: modelId || '(empty)',
        phase: opts.phase,
        reason: 'invalid-model-id',
        certificationStatus: 'invalid-model-id',
      }),
    };
  }

  const registry = opts.registry ?? DEFAULT_MODEL_REGISTRY;
  const capabilities = getModel(registry, modelId);
  const exclusionDate = capabilities?.excludeFromLaunchesOn;
  if (exclusionDate && (opts.now ?? new Date()).toISOString().slice(0, 10) >= exclusionDate) {
    return {
      ok: false,
      reason: 'retirement-window',
      diagnostic: `[agent-resolution] model=${modelId} phase=${opts.phase} reason=retirement-window excludeFromLaunchesOn=${exclusionDate} retiresOn=${capabilities?.retiresOn ?? 'unknown'}`,
    };
  }
  // Keep hosted-provider boundaries authoritative even if a future registry
  // entry accidentally declares a first-party model as a native/OpenRouter
  // agent. Claude Code and ChatGPT-authenticated Codex use distinct account
  // surfaces from their API counterparts, so silently falling through to an
  // API-backed runtime would spend the wrong quota and bypass that surface.
  if (capabilities?.vendor === 'anthropic') {
    return { ok: true, agent: 'claude' };
  }
  const resolvedAgent = capabilities?.vendor === 'openai'
    ? 'codex'
    : capabilities?.agent
    ?? (capabilities?.nativeCapability?.nativeProvider
      ? (capabilities.nativeCapability.nativeProvider === 'openai' ? 'native-openai' : 'native-openrouter')
      : undefined)
    ?? inferHostedAgent(capabilities?.vendor);
  if (!resolvedAgent) {
    return {
      ok: false,
      reason: 'unknown-model',
      diagnostic: buildDiagnostic({
        modelId,
        phase: opts.phase,
        reason: 'unknown-model',
        certificationStatus: 'unknown-model',
      }),
    };
  }

  // Provider / native enablement is a launch input (the launcher refuses a
  // disabled provider), so it is part of this answer for every consumer: the
  // router's launchability guard, the challenge pool and the doctor. Only
  // repo-scoped resolutions read config; the global projection has none.
  if (opts.repoDir) {
    const disabled = explainProviderEnablementRefusal({
      modelId,
      agent: resolvedAgent,
      vendor: capabilities?.vendor,
      repoDir: opts.repoDir,
    });
    if (disabled) {
      return {
        ok: false,
        reason: disabled.reason,
        certificationStatus: `${disabled.surface}:off`,
        diagnostic: `[agent-resolution] model=${modelId} phase=${opts.phase} provider=${disabled.provider} reason=${disabled.reason} certification=${disabled.surface}:off detail="${disabled.detail}"`,
      };
    }
  }

  if (resolvedAgent === 'codex' || resolvedAgent === 'claude') {
    if (capabilities?.supportedModel?.launchEligible === false) {
      const lifecycle = capabilities.supportedModel.lifecycle || 'unknown';
      return {
        ok: false,
        reason: 'lifecycle-blocked',
        diagnostic: `[agent-resolution] model=${modelId} phase=${opts.phase} provider=${capabilities?.vendor} reason=lifecycle-blocked certification=${lifecycle} detail="Model is not eligible for launch"`,
      };
    }
    if (resolvedAgent === 'codex' && !isCodexChatgptLaunchEligible(capabilities)) {
      const reason = capabilities?.codexChatgptCapability?.reason
        ?? 'No explicit ChatGPT/Codex launch capability is declared.';
      return {
        ok: false,
        reason: 'codex-chatgpt-ineligible',
        diagnostic: `[agent-resolution] model=${modelId} phase=${opts.phase} surface=codex-chatgpt reason=codex-chatgpt-ineligible source=globalModelRegistry.models.${modelId}.codexChatgptCapability detail="${reason}"`,
      };
    }
    return { ok: true, agent: resolvedAgent };
  }

  if (resolvedAgent === 'native-openai' || resolvedAgent === 'native-openrouter') {
    return resolveRegistryBackedNativeAgent({
      modelId,
      phase: opts.phase,
      repoDir: opts.repoDir,
      registry,
      now: opts.now,
      certificationRoot: opts.certificationRoot,
      nativeAgent: resolvedAgent,
    });
  }

  if (resolvedAgent === 'claude-openrouter') {
    return resolveRegistryBackedNativeAgent({
      modelId,
      phase: opts.phase,
      repoDir: opts.repoDir,
      registry,
      now: opts.now,
      certificationRoot: opts.certificationRoot,
      nativeAgent: 'native-openrouter',
    });
  }

  return {
    ok: false,
    reason: 'unknown-model',
    diagnostic: buildDiagnostic({
      modelId,
      phase: opts.phase,
      reason: 'unknown-model',
      certificationStatus: 'unsupported-agent',
    }),
  };
}

/**
 * Resolves a model through successor chain before agent selection.
 * If the requested model is retired/blocked/unsupported without a valid successor,
 * returns a terminal failure. Preserves both requested and resolved identities.
 * Used at every execution boundary before pane/process creation.
 */
export function resolveLaunchPreflight(opts: {
  requestedModel: string;
  phase: AgentResolutionPhase;
  repoDir?: string;
  registry?: ModelRegistry;
  now?: Date;
  certificationRoot?: string;
}): LaunchPreflight {
  const requestedModel = opts.requestedModel.trim();
  const registry = opts.registry ?? DEFAULT_MODEL_REGISTRY;

  // First, check if the requested model resolves
  const requested = resolveModelAgent({
    model: requestedModel,
    phase: opts.phase,
    repoDir: opts.repoDir,
    registry,
    now: opts.now,
    certificationRoot: opts.certificationRoot,
  });

  if (requested.ok) {
    // Requested model is valid, return it as both requested and resolved
    return {
      ok: true,
      requestedModel,
      resolvedModel: requestedModel,
      agent: requested.agent,
      phase: opts.phase,
    };
  }

  // Retirement is a dated launchability fact. Do not reinterpret it through
  // lineage and silently substitute the model selected by Hokusai.
  if (requested.reason === 'retirement-window') {
    return {
      ok: false,
      requestedModel,
      resolvedModel: null,
      phase: opts.phase,
      reason: requested.reason,
      diagnostic: requested.diagnostic,
    };
  }

  // Requested model failed. Try to resolve a successor for Codex models
  const capabilities = getModel(registry, requestedModel);
  if (!capabilities) {
    // Unknown model with no successor
    return {
      ok: false,
      requestedModel,
      resolvedModel: null,
      phase: opts.phase,
      reason: 'unknown-model',
      diagnostic: `[launch-preflight] requested_model=${requestedModel} phase=${opts.phase} reason=unknown-model detail="Model not found in registry"`,
    };
  }

  // Try registry-backed successor first (handles lifecycle: deprecated, unsupported, etc.)
  const registrySuccessor = capabilities.agent === 'codex'
    ? resolveCodexChatgptSuccessor(requestedModel, registry)
    : resolveModelSuccessor(requestedModel, registry);

  if (!registrySuccessor) {
    // Requested model failed and has no valid successor
    const reason = capabilities.supportedModel?.lifecycle === 'deprecated'
      ? 'retired-model-no-successor'
      : requested.reason;

    return {
      ok: false,
      requestedModel,
      resolvedModel: null,
      phase: opts.phase,
      reason,
      diagnostic: `[launch-preflight] requested_model=${requestedModel} phase=${opts.phase} reason=${reason} detail="${requested.reason}:${requested.diagnostic}"`,
      remediation: capabilities.supportedModel?.lifecycle === 'deprecated'
        ? `Model ${requestedModel} is retired and has no available successor. Select a different model.`
        : undefined,
    };
  }

  // Try to resolve the successor
  const successorResolution = resolveModelAgent({
    model: registrySuccessor,
    phase: opts.phase,
    repoDir: opts.repoDir,
    registry,
    now: opts.now,
    certificationRoot: opts.certificationRoot,
  });

  if (successorResolution.ok) {
    // Successor is valid
    return {
      ok: true,
      requestedModel,
      resolvedModel: registrySuccessor,
      agent: successorResolution.agent,
      phase: opts.phase,
    };
  }

  // Successor exists but is ineligible (e.g., phase-incompatible, uncertified)
  return {
    ok: false,
    requestedModel,
    resolvedModel: registrySuccessor,
    phase: opts.phase,
    reason: 'successor-ineligible',
    diagnostic: `[launch-preflight] requested_model=${requestedModel} resolved_model=${registrySuccessor} phase=${opts.phase} reason=successor-ineligible detail="${successorResolution.reason}:${successorResolution.diagnostic}"`,
    remediation: `Successor model ${registrySuccessor} for ${requestedModel} is not eligible for this phase.`,
    certifyCommand: successorResolution.certifyCommand,
  };
}
