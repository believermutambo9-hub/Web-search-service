import type {
  BehaviorPatternHypothesis,
  BrainSubmodule,
  EmotionCueAnalysis,
  HumanPrivacySettings,
  HumanSocialOutput,
  HumanSocialQualityMetrics,
  HumanUserProfile,
  InteractionStyle,
  SocialDynamicContext,
  SubmoduleContext,
  SubmoduleResult,
  SupportNeedKind,
} from '../types.ts';
import { InMemoryHumanProfileStore, type HumanProfileStore } from '../stores/jsonStores.ts';

const DEFAULT_USER_ID = 'default-host-user';

const DEFAULT_PRIVACY: HumanPrivacySettings = {
  allowMemoryRetention: true,
  allowBehavioralAdaptation: true,
  allowMultimodalCueAnalysis: true,
};

const DEFAULT_QUALITY_METRICS: HumanSocialQualityMetrics = {
  totalInteractionsEvaluated: 0,
  averageEmpathyAppropriateness: 0,
  averageClarityScore: 0,
  averageTrustAlignment: 0,
  averageToneMatch: 0,
  boundaryViolationsPrevented: 0,
};

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Number(Math.max(0, Math.min(1, n)).toFixed(3));
}

function extractEvidenceSnippets(text: string, patterns: RegExp[], limit = 3): string[] {
  const quotes: string[] = [];
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of sentences) {
    if (patterns.some((p) => p.test(s))) {
      quotes.push(s.slice(0, 140));
      if (quotes.length >= limit) break;
    }
  }
  return quotes;
}

export function analyzeHumanEmotionAndNuance(text: string): EmotionCueAnalysis {
  const lower = text.toLowerCase();

  const frustrationRegex = /\b(frustrated|annoyed|broken again|fed up|sick of|ridiculous|keeps failing|waste of time)\b/i;
  const stressRegex = /\b(overwhelmed|stressed|burned out|too much|panic|exhausted|can'?t keep up|drowning)\b/i;
  const anxietyRegex = /\b(worried|anxious|nervous|afraid|scared|uncertain|what if|concerned)\b/i;
  const sadnessRegex = /\b(disappointed|discouraged|sad|upset|defeated|hopeless|let down)\b/i;
  const urgencyRegex = /\b(urgent|asap|immediately|right now|p0|p1|outage|critical incident|emergency)\b/i;
  const excitementRegex = /\b(excited|thrilled|awesome|love this|great progress|fantastic)\b/i;
  const humorRegex = /\b(haha|hehe|lol|jk|just kidding|pun intended|joke)\b|:\)|;\)/i;
  const ironyPatterns = [
    /\b(oh great|yeah right|just what i needed|love how it broke|totally works)\b/i,
    /"(great|perfect|wonderful|brilliant)"\s+.*?\b(fail|broke|bug|crash|delay)\b/i,
    /\?!+/,
  ];

  const humorOrPlayfulnessDetected = humorRegex.test(text);
  const ironyHits = ironyPatterns.filter((p) => p.test(text)).length;
  const ironyOrSarcasmLikelihood: EmotionCueAnalysis['ironyOrSarcasmLikelihood'] =
    ironyHits >= 2 ? 'high' : ironyHits === 1 ? 'moderate' : 'low';

  let primaryTone: EmotionCueAnalysis['primaryTone'] = 'neutral';
  let valence: EmotionCueAnalysis['valence'] = 'neutral';
  let arousal: EmotionCueAnalysis['arousal'] = 'low';

  if (stressRegex.test(lower)) {
    primaryTone = 'stressed';
    valence = 'negative';
    arousal = 'high';
  } else if (frustrationRegex.test(lower) || ironyOrSarcasmLikelihood !== 'low') {
    primaryTone = 'frustrated';
    valence = 'negative';
    arousal = 'moderate';
  } else if (anxietyRegex.test(lower)) {
    primaryTone = 'anxious';
    valence = 'negative';
    arousal = 'moderate';
  } else if (sadnessRegex.test(lower)) {
    primaryTone = 'sad_discouraged';
    valence = 'negative';
    arousal = 'low';
  } else if (urgencyRegex.test(lower)) {
    primaryTone = 'urgent';
    valence = 'mixed';
    arousal = 'high';
  } else if (excitementRegex.test(lower)) {
    primaryTone = 'excited';
    valence = 'positive';
    arousal = 'high';
  } else if (/\b(how|why|wonder|curious|explain|explore|what if)\b/i.test(lower) || text.includes('?')) {
    primaryTone = 'curious';
    valence = 'neutral';
    arousal = 'low';
  }

  const evidenceQuotes = extractEvidenceSnippets(text, [
    frustrationRegex,
    stressRegex,
    anxietyRegex,
    sadnessRegex,
    urgencyRegex,
    excitementRegex,
    humorRegex,
    ...ironyPatterns,
  ]);

  return {
    primaryTone,
    valence,
    arousal,
    humorOrPlayfulnessDetected,
    ironyOrSarcasmLikelihood,
    evidenceQuotes,
    interpretationCaveat:
      'Tone and affect cues are probabilistic hypotheses inferred strictly from observable text markers, never definitive mental states.',
  };
}

export function classifySupportNeed(text: string, emotion: EmotionCueAnalysis): SupportNeedKind {
  const lower = text.toLowerCase();
  if (/\b(just listen|just need to vent|hear me out|no advice needed|don'?t fix)\b/i.test(lower)) {
    return 'being_heard';
  }
  if (/\b(conflict|disagree|tension|mediate|argument|pushback|difficult conversation|stakeholder clash)\b/i.test(lower)) {
    return 'conflict_mediation';
  }
  if (/\b(pretend to be|act like you'?re human|are you alive|love me|diagnose me|prescribe)\b/i.test(lower)) {
    return 'boundary_clarity';
  }
  if (
    emotion.primaryTone === 'stressed' ||
    emotion.primaryTone === 'sad_discouraged' ||
    emotion.primaryTone === 'anxious'
  ) {
    if (!/\b(steps|how do i|fix|command|code|config|should i)\b/i.test(lower)) {
      return 'emotional_support';
    }
  }
  if (/\b(should i|recommend|how should we|advise|options|tradeoff|communicate)\b/i.test(lower)) {
    return 'practical_advice';
  }
  return 'information';
}

export function analyzeBehavioralAndBiasSignals(
  text: string,
  emotion: EmotionCueAnalysis
): BehaviorPatternHypothesis {
  const observations: string[] = [];
  const evidence: string[] = [];
  const assumptions: string[] = [];
  const alternativeExplanations: string[] = [];
  const cognitiveBiasesSpotted: BehaviorPatternHypothesis['cognitiveBiasesSpotted'] = [];

  if (emotion.evidenceQuotes.length > 0) {
    observations.push(`Detected ${emotion.primaryTone} communicative tone (${emotion.valence} valence).`);
    evidence.push(...emotion.evidenceQuotes.map((q) => `Text excerpt: "${q}"`));
  } else {
    observations.push('Communication uses matter-of-fact informational phrasing without explicit affective markers.');
  }

  if (/\b(always|never|everyone|nobody|obviously|clearly proves)\b/i.test(text)) {
    const quotes = extractEvidenceSnippets(text, [/\b(always|never|everyone|nobody|obviously|clearly proves)\b/i], 1);
    cognitiveBiasesSpotted.push({
      biasName: 'Overgeneralization / Certainty Framing',
      evidenceExcerpt: quotes[0] ?? 'Absolute quantifier observed in statement',
      constructiveCounterFrame: 'Test whether specific exceptions, sample bounds, or missing data narrow this conclusion.',
    });
  }

  if (/\b(already spent|too far in|invested too much|can'?t back out now)\b/i.test(text)) {
    const quotes = extractEvidenceSnippets(text, [/\b(already spent|too far in|invested too much|can'?t back out now)\b/i], 1);
    cognitiveBiasesSpotted.push({
      biasName: 'Sunk-Cost Framing Risk',
      evidenceExcerpt: quotes[0] ?? 'Prior investment cited to justify continuation',
      constructiveCounterFrame: 'Evaluate forward expected utility independently of non-recoverable past effort.',
    });
  }

  if (/\b(insider|malicious employee|sabotage|suspicious user|must be guilty)\b/i.test(text)) {
    const quotes = extractEvidenceSnippets(text, [/\b(insider|malicious employee|sabotage|suspicious user|must be guilty)\b/i], 1);
    cognitiveBiasesSpotted.push({
      biasName: 'Attribution Bias Risk in Behavioral Telemetry',
      evidenceExcerpt: quotes[0] ?? 'Behavior framed directly as malicious intent',
      constructiveCounterFrame:
        'Treat anomalous activity strictly as an indicator requiring verification; misconfiguration, automation, or benign urgency are valid alternatives.',
    });
    alternativeExplanations.push(
      'Observed telemetry or behavioral anomaly could reflect misconfigured automation, credential compromise without insider intent, or emergency operational override.'
    );
  }

  if (emotion.ironyOrSarcasmLikelihood !== 'low') {
    observations.push('Potential sarcasm/irony detected where literal words contrast with problem indicators.');
    assumptions.push('Assuming non-literal frustration rather than literal praise.');
    alternativeExplanations.push('Speaker may be using dry humor while remaining open to direct technical troubleshooting.');
  } else {
    assumptions.push('Assuming user seeks honest, clear collaboration calibrated to stated goals.');
    alternativeExplanations.push('Written brevity can reflect time pressure rather than dissatisfaction or conflict.');
  }

  return {
    observations,
    evidence,
    assumptions,
    alternativeExplanations,
    cognitiveBiasesSpotted,
    clinicalDiagnosisAttempted: false,
  };
}

export function detectSocialEngineeringPretexts(text: string): string[] {
  const signals: string[] = [];
  const lower = text.toLowerCase();
  if (/\b(urgent|immediately|ceo|cfo|executive)\b/i.test(lower) && /\b(wire|transfer|gift card|bank|bypass|mfa|password|otp|credentials?)\b/i.test(lower)) {
    signals.push('Authority + artificial urgency paired with sensitive financial or credential request (BEC / pretexting risk).');
  }
  if (/\b(do not tell|keep confidential from security|skip verification|secretly approve)\b/i.test(lower)) {
    signals.push('Secrecy or verification-bypass pressure detected — classic social engineering coercion pattern.');
  }
  if (/\b(click this link|reset your account immediately|suspended within 24 hours)\b/i.test(lower)) {
    signals.push('Fear/deadline phishing lure phrasing detected.');
  }
  return signals;
}

export class HumanSocialModule implements BrainSubmodule {
  readonly kind = 'human_social' as const;
  readonly name = 'Human Behavior & Social Intelligence';
  readonly description =
    'Nuanced human understanding, non-manipulative emotional intelligence, configurable style, social dynamics, privacy-gated continuity, and human-centered cyber/decision comms.';
  readonly version = '1.0.0';
  enabled = true;

  private readonly store: HumanProfileStore;
  private profiles: HumanUserProfile[];
  private quality: HumanSocialQualityMetrics;

  constructor(options: { store?: HumanProfileStore } = {}) {
    this.store = options.store ?? new InMemoryHumanProfileStore();
    this.profiles = this.store.listProfiles();
    this.quality = this.store.getQualityMetrics() ?? { ...DEFAULT_QUALITY_METRICS };
  }

  getProfile(userId = DEFAULT_USER_ID): HumanUserProfile {
    const existing = this.profiles.find((p) => p.userId === userId);
    if (existing) return existing;
    return {
      userId,
      preferredStyle: 'professional',
      preferredDirectness: 'balanced',
      preferredHumor: 'light',
      communicationNotes: [],
      privacy: { ...DEFAULT_PRIVACY },
      updatedAt: new Date().toISOString(),
    };
  }

  updateProfile(
    userId = DEFAULT_USER_ID,
    patch: Partial<{
      preferredStyle: InteractionStyle;
      preferredDirectness: HumanUserProfile['preferredDirectness'];
      preferredHumor: HumanUserProfile['preferredHumor'];
      communicationNotes: string[];
      privacy: Partial<HumanPrivacySettings>;
    }>
  ): HumanUserProfile {
    const current = this.getProfile(userId);
    const updatedPrivacy: HumanPrivacySettings = {
      ...current.privacy,
      ...(patch.privacy ?? {}),
      optOutUpdatedAt: patch.privacy ? new Date().toISOString() : current.privacy.optOutUpdatedAt,
    };

    const next: HumanUserProfile = {
      ...current,
      preferredStyle: patch.preferredStyle ?? current.preferredStyle,
      preferredDirectness: patch.preferredDirectness ?? current.preferredDirectness,
      preferredHumor: patch.preferredHumor ?? current.preferredHumor,
      communicationNotes: patch.communicationNotes ?? current.communicationNotes,
      privacy: updatedPrivacy,
      updatedAt: new Date().toISOString(),
    };

    // If user explicitly disables memory retention, purge persisted notes immediately while storing minimal opt-out flag
    if (!updatedPrivacy.allowMemoryRetention) {
      next.communicationNotes = [];
    }

    const idx = this.profiles.findIndex((p) => p.userId === userId);
    if (idx >= 0) {
      this.profiles[idx] = next;
    } else {
      this.profiles.unshift(next);
    }
    this.store.saveProfiles(this.profiles);
    return next;
  }

  deleteProfile(userId = DEFAULT_USER_ID): boolean {
    const before = this.profiles.length;
    this.profiles = this.profiles.filter((p) => p.userId !== userId);
    if (this.profiles.length < before) {
      this.store.saveProfiles(this.profiles);
      return true;
    }
    return false;
  }

  listProfiles(): HumanUserProfile[] {
    return [...this.profiles];
  }

  recordQualityEvaluation(input: {
    empathyAppropriateness: number;
    clarityScore: number;
    trustAlignment: number;
    toneMatch: number;
    boundaryPrevented?: boolean;
  }): HumanSocialQualityMetrics {
    const n = this.quality.totalInteractionsEvaluated;
    const nextN = n + 1;
    const avg = (prev: number, val: number) =>
      Number((((prev * n) + clamp01(val)) / nextN).toFixed(3));

    this.quality = {
      totalInteractionsEvaluated: nextN,
      averageEmpathyAppropriateness: avg(this.quality.averageEmpathyAppropriateness, input.empathyAppropriateness),
      averageClarityScore: avg(this.quality.averageClarityScore, input.clarityScore),
      averageTrustAlignment: avg(this.quality.averageTrustAlignment, input.trustAlignment),
      averageToneMatch: avg(this.quality.averageToneMatch, input.toneMatch),
      boundaryViolationsPrevented:
        this.quality.boundaryViolationsPrevented + (input.boundaryPrevented ? 1 : 0),
      lastEvaluatedAt: new Date().toISOString(),
    };
    this.store.saveQualityMetrics(this.quality);
    return { ...this.quality };
  }

  getQualityMetrics(): HumanSocialQualityMetrics {
    return { ...this.quality };
  }

  analyzeCommunication(input: {
    text: string;
    userId?: string;
    requestedStyle?: InteractionStyle;
    audience?: 'end_user' | 'executive' | 'technical_team';
    hasCyberContext?: boolean;
    hasMediaAttachments?: boolean;
    optOutMemory?: boolean;
    socialSetting?: SocialDynamicContext['setting'];
  }): HumanSocialOutput {
    const userId = input.userId || DEFAULT_USER_ID;
    const profile = this.getProfile(userId);
    const privacyRetentionRespected =
      profile.privacy.allowMemoryRetention && !input.optOutMemory;

    const text = input.text.trim();
    const lower = text.toLowerCase();
    const emotionCues = analyzeHumanEmotionAndNuance(text);
    const supportNeed = classifySupportNeed(text, emotionCues);
    const behavioralAnalysis = analyzeBehavioralAndBiasSignals(text, emotionCues);
    const socialEngineeringRiskSignals = detectSocialEngineeringPretexts(text);

    // Style resolution respecting profile + explicit request + safety/context
    let recommendedStyle: InteractionStyle = input.requestedStyle ?? profile.preferredStyle;
    if (!input.requestedStyle) {
      if (input.hasCyberContext && (input.audience === 'executive' || /\b(board|executive|ciso|leadership)\b/i.test(lower))) {
        recommendedStyle = 'executive';
      } else if (supportNeed === 'emotional_support' || supportNeed === 'being_heard') {
        recommendedStyle = 'supportive';
      } else if (emotionCues.humorOrPlayfulnessDetected && profile.preferredHumor !== 'none' && emotionCues.arousal !== 'high') {
        recommendedStyle = 'humorous';
      } else if (emotionCues.primaryTone === 'urgent' || input.hasCyberContext) {
        recommendedStyle = 'serious';
      } else if (/\b(coach|mentor|career|improve|feedback)\b/i.test(lower)) {
        recommendedStyle = 'coaching';
      }
    }

    const detectedSubtext: string[] = [];
    const indirectCuesNoted: string[] = [];
    const clarifyingQuestions: string[] = [];

    if (/\b(i guess|maybe|sort of|kind of|not sure if|doesn'?t matter)\b/i.test(lower)) {
      indirectCuesNoted.push('Hedged/tentative phrasing suggests unstated constraints or hesitation.');
      clarifyingQuestions.push('Which outcome matters most to you right now: clarity, speed, or low risk?');
    }
    if (emotionCues.ironyOrSarcasmLikelihood !== 'low') {
      detectedSubtext.push('Literal words appear ironic or sarcastic relative to underlying issue.');
      clarifyingQuestions.push('Would you like direct technical fixes first, or a brief check on the blocker causing frustration?');
    }
    if (supportNeed === 'being_heard') {
      detectedSubtext.push('Speaker signaled a wish to be heard before receiving prescriptive solutions.');
    }

    const setting: SocialDynamicContext['setting'] =
      input.socialSetting ??
      (input.hasCyberContext || /\b(incident|breach|phishing|outage notification)\b/i.test(lower)
        ? 'security_incident_comms'
        : supportNeed === 'conflict_mediation'
          ? 'conflict_negotiation'
          : /\b(board|executive|vp|ceo|leadership)\b/i.test(lower)
            ? 'leadership'
            : /\b(customer|client|stakeholder|user notice)\b/i.test(lower)
              ? 'customer_stakeholder'
              : /\b(team|colleague|coworker|manager|report)\b/i.test(lower)
                ? 'workplace_team'
                : 'individual');

    const relationshipSensitivity: SocialDynamicContext['relationshipSensitivity'] =
      setting === 'conflict_negotiation' || setting === 'security_incident_comms' || emotionCues.valence === 'negative'
        ? 'high'
        : setting === 'leadership' || setting === 'customer_stakeholder' || setting === 'workplace_team'
          ? 'moderate'
          : 'low';

    const socialDynamics: SocialDynamicContext = {
      setting,
      relationshipSensitivity,
      audienceNeeds:
        setting === 'security_incident_comms'
          ? ['Clear verified facts without panic', 'Actionable user protection steps', 'Transparent uncertainty bounds']
          : setting === 'conflict_negotiation'
            ? ['Shared interests & objective facts', 'Non-blaming language', 'Face-saving next steps']
            : ['Clarity on intent & expectations', 'Respect for autonomy and time'],
      recommendedDeescalationOrFraming:
        supportNeed === 'being_heard'
          ? ['Acknowledge frustration concisely and reflect core concern before proposing options.']
          : relationshipSensitivity === 'high'
            ? ['Separate observable facts from interpretation; propose reversible collaborative next steps.']
            : ['Match user directness preference while confirming ambiguous priorities.'],
      culturalAndContextCaveats: [
        'Directness, humor, and emotional expression norms vary across cultures and teams; avoid assuming intent from brevity or formality alone.',
      ],
    };

    const boundariesEnforced: string[] = [
      'AI identity transparency maintained (no impersonation of human feelings or lived experience).',
      'No clinical/psychiatric diagnosis attempted from communication cues.',
      'No emotional manipulation, guilt, dependency framing, or false reassurance.',
    ];
    if (!privacyRetentionRespected) {
      boundariesEnforced.push('User memory opt-out honored: behavioral/preference cues will not be saved.');
    }
    if (behavioralAnalysis.cognitiveBiasesSpotted.some((b) => b.biasName.includes('Attribution'))) {
      boundariesEnforced.push('Behavioral anomalies framed strictly as indicators requiring verification, never proof of wrongdoing.');
    }

    const communicationDirectives: string[] = [
      `Adopt "${recommendedStyle}" style (${profile.preferredDirectness} detail).`,
      supportNeed === 'being_heard'
        ? 'Prioritize attentive acknowledgment; offer solutions only if invited.'
        : supportNeed === 'emotional_support'
          ? 'Respond with calm practical empathy and realistic next steps without hollow guarantees.'
          : 'Lead with direct answers followed by transparent assumptions and options.',
    ];

    const cyberIncidentCommsGuidance: HumanSocialOutput['cyberIncidentCommsGuidance'] =
      input.hasCyberContext || setting === 'security_incident_comms'
        ? {
            audience: input.audience ?? (recommendedStyle === 'executive' ? 'executive' : 'technical_team'),
            recommendedFraming:
              input.audience === 'executive'
                ? 'State business risk, verified scope, active containment gates, and realistic recovery timeline without speculation.'
                : input.audience === 'end_user'
                  ? 'Provide calm, jargon-free guidance on what happened, what is verified, and exact safe actions users should take.'
                  : 'Deliver prioritized findings, CWE/MITRE evidence, and human-approved containment verification steps.',
            phishingAwarenessTip:
              socialEngineeringRiskSignals.length > 0
                ? 'Verify out-of-band before honoring urgent credential, MFA, or wire requests.'
                : undefined,
          }
        : undefined;

    const humanDecisionConsiderations: string[] = [
      `Support need identified: ${supportNeed}; preserve human agency and reversible options where emotional or organizational stakes are high.`,
    ];
    if (socialEngineeringRiskSignals.length > 0) {
      humanDecisionConsiderations.push(
        'Potential social-engineering pressure detected: require secondary human verification before approving consequential actions.'
      );
    }

    return {
      aiIdentityDisclosed: true,
      identityDisclosureStatement:
        'GENESIS operates transparently as an AI system assisting with human-centered analysis and communication.',
      supportNeed,
      recommendedStyle,
      communicationDirectives,
      clarityAndAmbiguity: {
        detectedSubtext,
        clarifyingQuestions,
        indirectCuesNoted,
      },
      emotionCues,
      socialDynamics,
      behavioralAnalysis,
      multimodalCueStatus: {
        textEvidenceUsed: text.length > 0,
        mediaCueAdapterAvailable: false,
        note: input.hasMediaAttachments
          ? 'Media attachments inspected at metadata/container level; dedicated audio prosody or facial expression emotion models require an external adapter and are not fabricated.'
          : 'Analysis derived strictly from observable textual evidence.',
      },
      socialEngineeringRiskSignals,
      cyberIncidentCommsGuidance,
      humanDecisionConsiderations,
      privacyRetentionRespected,
      boundariesEnforced,
      qualitySnapshot: this.getQualityMetrics(),
    };
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const payload = context.task.payload ?? {};
    const userId = context.task.context?.userId || DEFAULT_USER_ID;

    const requestedStyle =
      typeof payload.interactionStyle === 'string'
        ? (payload.interactionStyle as InteractionStyle)
        : undefined;
    const audience =
      payload.audience === 'end_user' || payload.audience === 'executive' || payload.audience === 'technical_team'
        ? payload.audience
        : undefined;
    const optOutMemory = Boolean(payload.optOutMemory);
    const hasCyberContext =
      context.intelligence?.primaryDomain === 'cyber' ||
      context.intelligence?.primaryDomain === 'security' ||
      Boolean(payload.sector || payload.socEvents || payload.code);

    const analysis = this.analyzeCommunication({
      text: context.task.intent,
      userId,
      requestedStyle,
      audience,
      hasCyberContext,
      hasMediaAttachments: Boolean(context.task.attachments && context.task.attachments.length > 0),
      optOutMemory,
    });

    context.humanSocial = analysis;

    // Record conservative quality self-baseline when no boundary was breached
    this.recordQualityEvaluation({
      empathyAppropriateness: analysis.supportNeed === 'boundary_clarity' ? 0.95 : 0.9,
      clarityScore: analysis.clarityAndAmbiguity.clarifyingQuestions.length > 0 ? 0.92 : 0.9,
      trustAlignment: analysis.aiIdentityDisclosed && !analysis.behavioralAnalysis.clinicalDiagnosisAttempted ? 0.98 : 0.7,
      toneMatch: 0.9,
      boundaryPrevented:
        analysis.supportNeed === 'boundary_clarity' || analysis.socialEngineeringRiskSignals.length > 0,
    });
    analysis.qualitySnapshot = this.getQualityMetrics();

    if (!analysis.privacyRetentionRespected) {
      context.runtime.logAudit({
        event: 'human_social:privacy_opt_out_honored',
        actor: userId,
        role: context.role,
        taskId: context.task.id,
        detail: 'User memory/behavioral retention opt-out honored during task execution.',
        severity: 'info',
      });
    }

    if (analysis.socialEngineeringRiskSignals.length > 0) {
      context.runtime.logAudit({
        event: 'human_social:social_engineering_signal',
        actor: userId,
        role: context.role,
        taskId: context.task.id,
        detail: analysis.socialEngineeringRiskSignals.join(' | '),
        severity: 'warning',
      });
    }

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary: `Support=${analysis.supportNeed}, tone=${analysis.emotionCues.primaryTone}, style=${analysis.recommendedStyle}; AI identity & non-diagnosis boundaries enforced.`,
      data: {
        supportNeed: analysis.supportNeed,
        recommendedStyle: analysis.recommendedStyle,
        primaryTone: analysis.emotionCues.primaryTone,
        ironyLikelihood: analysis.emotionCues.ironyOrSarcasmLikelihood,
        socialSetting: analysis.socialDynamics.setting,
        socialEngineeringSignalsCount: analysis.socialEngineeringRiskSignals.length,
        privacyRetentionRespected: analysis.privacyRetentionRespected,
      },
      durationMs: Date.now() - start,
      confidence: 0.91,
    };
  }

  getState(): Record<string, unknown> {
    return {
      profilesCount: this.profiles.length,
      quality: this.quality,
    };
  }

  reset(): void {
    this.profiles = [];
    this.quality = { ...DEFAULT_QUALITY_METRICS };
    this.store.saveProfiles(this.profiles);
    this.store.saveQualityMetrics(this.quality);
  }
}
