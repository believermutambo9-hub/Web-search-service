import type {
  ActionToolDefinition,
  CapabilityAvailability,
  CapabilityDescriptor,
  CapabilityDomain,
} from './types.ts';

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s_:-]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 2)
  );
}

/**
 * Extensible Capability Packs & Specialized Model Registry.
 * Organizes core direct capabilities, domain packs (software engineering, mathematics,
 * science, finance, defensive security, research, creative, forecasting), and
 * external connector boundaries without pretending unattached services exist.
 */
export class CapabilityRegistry {
  private readonly capabilities = new Map<string, CapabilityDescriptor>();

  constructor() {
    this.seedCorePacks();
  }

  private seedCorePacks(): void {
    const corePacks: CapabilityDescriptor[] = [
      // Core Reasoning & Problem Solving Pack
      {
        id: 'cap:reasoning_xhigh',
        name: 'Deep Dialectical & Causal Reasoning',
        domain: 'reasoning',
        pack: 'core-cognitive',
        description: 'Multi-step deduction, causal chains, hypothesis evaluation, and adversarial counter-hypothesis testing via ThinkingLevel.XHIGH.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: [],
        tags: ['reasoning', 'logic', 'analysis', 'architecture', 'strategy', 'decision', 'diagnosis'],
        available: true,
      },
      {
        id: 'cap:programming',
        name: 'Software Engineering & Debugging Pack',
        domain: 'programming',
        pack: 'software-engineering',
        description: 'Designs architectures, synthesizes TypeScript/Python/SQL code, performs root-cause debugging, and security code review.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['code:generate'],
        tags: ['code', 'programming', 'typescript', 'python', 'sql', 'debug', 'refactor', 'api', 'tests'],
        available: true,
      },
      {
        id: 'cap:mathematics',
        name: 'Mathematics & Quantitative Sandbox Pack',
        domain: 'mathematics',
        pack: 'mathematics-science',
        description: 'Solves symbolic/numerical math, verifies quantitative invariants in isolated compute sandbox, and runs statistical distributions.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['sandbox:exec'],
        tags: ['math', 'calculus', 'algebra', 'statistics', 'equation', 'proof', 'quantitative', 'calculate'],
        available: true,
      },
      {
        id: 'cap:science_research',
        name: 'Scientific & Multi-Source Research Pack',
        domain: 'research',
        pack: 'research-knowledge',
        description: 'Retrieves live web facts via Google Search grounding, cross-checks citations, checks freshness, and separates fact from estimate.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['network:search'],
        tags: ['research', 'search', 'web', 'facts', 'citations', 'science', 'evidence', 'verification'],
        available: true,
      },
      {
        id: 'cap:finance_data',
        name: 'Finance, Tabular & Spreadsheet Analytics Pack',
        domain: 'finance',
        pack: 'business-finance',
        description: 'Analyzes CSV/JSON spreadsheets, computes statistical outliers, regression slopes, unit economics, and financial scenarios.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['automation:execute'],
        tags: ['finance', 'spreadsheet', 'csv', 'table', 'budget', 'revenue', 'metrics', 'data'],
        available: true,
      },
      {
        id: 'cap:defensive_security',
        name: 'Cybersecurity & Threat Modeling Pack',
        domain: 'security',
        pack: 'cybersecurity-defense',
        description: 'Performs defensive threat modeling, input validation auditing, prompt-injection sanitization, and RBAC review.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: [],
        tags: ['security', 'rbac', 'threat', 'audit', 'injection', 'encryption', 'auth', 'compliance'],
        available: true,
      },
      {
        id: 'cap:multimodal',
        name: 'Multimodal Comprehension Pack',
        domain: 'multimodal',
        pack: 'multimodal',
        description: 'Processes images, audio, video clips, PDFs, diagrams, tables, and source files alongside prompts.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['multimodal:read'],
        tags: ['image', 'audio', 'video', 'pdf', 'document', 'vision', 'multimodal', 'diagram', 'speech'],
        available: true,
      },
      {
        id: 'cap:creative',
        name: 'Creative Writing & Technical Documentation Pack',
        domain: 'creative',
        pack: 'creative-productivity',
        description: 'Creates technical specs, documentation, executive narratives, product copy, and structured artifacts.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['creative:generate'],
        tags: ['creative', 'writing', 'design', 'story', 'copy', 'documentation', 'markdown', 'education'],
        available: true,
      },
      {
        id: 'cap:memory_semantic',
        name: '10-Category Hybrid Semantic Memory Pack',
        domain: 'memory',
        pack: 'core-cognitive',
        description: 'Manages working, short-term, long-term, episodic, semantic, procedural, project, preference, task history & knowledge memories with deduplication and contradiction checks.',
        boundary: 'direct',
        recommendedModel: 'gemini-embedding-2',
        requiredPermissions: [],
        tags: ['memory', 'recall', 'history', 'knowledge', 'context', 'semantic', 'preference', 'project'],
        available: true,
      },
      {
        id: 'cap:oracle_prediction',
        name: 'GENESIS Oracle Quantitative Forecasting Pack',
        domain: 'prediction',
        pack: 'oracle-forecasting',
        description: 'Combines LLM scenario modeling with Monte Carlo trials, time-series trend smoothing, Bayesian updates, and Brier score calibration.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: [],
        tags: ['prediction', 'oracle', 'forecast', 'risk', 'probability', 'monte', 'carlo', 'bayesian', 'trend'],
        available: true,
      },
      {
        id: 'cap:maps_grounding',
        name: 'Google Maps Geospatial Intelligence & Places Grounding',
        domain: 'research',
        pack: 'multimodal-studio',
        description: 'Grounds location queries with live Google Maps place metadata, review snippets, and interactive Google Maps Platform markers.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['network:search'],
        tags: ['maps', 'google', 'places', 'location', 'geospatial', 'directions', 'coordinates', 'grounding'],
        available: true,
      },
      {
        id: 'cap:audio_transcription',
        name: 'Speech & Audio Verbatim Transcription (gemini-3.5-transcribe)',
        domain: 'multimodal',
        pack: 'multimodal-studio',
        description: 'Transcribes live microphone recordings and uploaded audio files cleanly using gemini-3.5-transcribe.',
        boundary: 'direct',
        recommendedModel: 'gemini-3.5-transcribe',
        requiredPermissions: ['multimodal:read'],
        tags: ['audio', 'speech', 'transcribe', 'voice', 'microphone', 'dictation', 'recording'],
        available: true,
      },
      {
        id: 'cap:multi_turn_chat',
        name: 'Multi-Turn Stateful Gemini Chat Engine',
        domain: 'communication',
        pack: 'core-cognitive',
        description: 'Persistent multi-turn conversational dialogue with editable system instructions, voice dictation, and model selection.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: [],
        tags: ['chat', 'dialogue', 'conversation', 'system', 'assistant', 'persona'],
        available: true,
      },
      {
        id: 'cap:image_studio',
        name: 'Image Synthesis & Editing Studio (gemini-nano-banana-2.1)',
        domain: 'creative',
        pack: 'multimodal-studio',
        description: 'Generates high-resolution images and edits uploaded photos with configurable aspect ratios, resolutions, and optional web/image grounding.',
        boundary: 'permission_required',
        recommendedModel: 'gemini-nano-banana-2.1',
        requiredPermissions: ['model:paid_tier', 'creative:generate'],
        tags: ['image', 'generate', 'edit', 'photo', 'visual', 'render', 'paid'],
        available: false,
      },
      {
        id: 'cap:video_studio',
        name: 'Text-to-Video & Image Animation Studio (gemini-omni-1.2-flash)',
        domain: 'multimodal',
        pack: 'multimodal-studio',
        description: 'Generates 16:9 and 9:16 videos from text prompts or animates uploaded images via Gemini Interactions API.',
        boundary: 'permission_required',
        recommendedModel: 'gemini-omni-1.2-flash',
        requiredPermissions: ['model:paid_tier', 'multimodal:read'],
        tags: ['video', 'animate', 'motion', 'landscape', 'portrait', 'omni', 'paid'],
        available: false,
      },
      // Gated specialized models
      {
        id: 'cap:model_neon',
        name: 'STEM & Coding Specialist Model (gemini-4-neon)',
        domain: 'programming',
        pack: 'specialized-models',
        description: 'Paid-tier high-precision coding, math, and STEM reasoning model.',
        boundary: 'permission_required',
        recommendedModel: 'gemini-4-neon',
        requiredPermissions: ['model:paid_tier'],
        tags: ['neon', 'stem', 'coding', 'math', 'paid'],
        available: false,
      },
      {
        id: 'cap:model_carbon',
        name: 'Deep Proofs & Security Audit Model (gemini-4-carbon)',
        domain: 'security',
        pack: 'specialized-models',
        description: 'Paid-tier deep architectural and formal security audit model.',
        boundary: 'permission_required',
        recommendedModel: 'gemini-4-carbon',
        requiredPermissions: ['model:paid_tier'],
        tags: ['carbon', 'deep', 'proof', 'audit', 'paid'],
        available: false,
      },
      // Transparent external connector placeholders (never faked as connected)
      {
        id: 'ext:external_vcs_ci',
        name: 'External Git / CI/CD & Production Deployment',
        domain: 'external',
        pack: 'external-connectors',
        description: 'Triggers remote repository commits, PRs, or Kubernetes/cloud deployments when host adapter is connected.',
        boundary: 'external_tool_required',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['automation:execute', 'approval:grant'],
        tags: ['deploy', 'kubernetes', 'github', 'jira', 'production', 'ci', 'cd'],
        available: false,
      },
      {
        id: 'ext:external_messaging',
        name: 'External Email, Slack & Webhook Messaging',
        domain: 'external',
        pack: 'external-connectors',
        description: 'Dispatches real outbound emails or workspace notifications when a host messaging adapter is bound.',
        boundary: 'external_tool_required',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['automation:execute', 'approval:grant'],
        tags: ['email', 'slack', 'send', 'message', 'notify', 'publish'],
        available: false,
      },
      {
        id: 'cap:research_synthesis',
        name: 'Credibility & Freshness Research Engine',
        domain: 'research',
        pack: 'knowledge-research',
        description: 'Evaluates source credibility tiers, recency freshness, cross-source contradictions, and epistemic facts vs assumptions.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: [],
        tags: ['research', 'credibility', 'citations', 'fact check', 'sources', 'contradiction'],
        available: true,
      },
      {
        id: 'cap:multimodal_inspector',
        name: 'Multimodal Attachment & Tabular Profiler',
        domain: 'multimodal',
        pack: 'multimodal-studio',
        description: 'Validates image/audio/video/PDF signatures, parses CSV/JSON schemas, and inspects source files.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['multimodal:read'],
        tags: ['multimodal', 'image', 'audio', 'video', 'pdf', 'csv', 'json', 'document'],
        available: true,
      },
      {
        id: 'cap:strategic_mcda',
        name: 'Strategic MCDA & Pareto Decision Analyzer',
        domain: 'decision',
        pack: 'strategic-decision',
        description: 'Ranks competing options via weighted utility, Pareto dominance, sensitivity margins, and risk adjustments.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: [],
        tags: ['decision', 'tradeoff', 'pareto', 'mcda', 'priority', 'options', 'compare', 'strategy'],
        available: true,
      },
      {
        id: 'cap:education_curriculum',
        name: 'Adaptive Tutoring & Concept Decomposition',
        domain: 'education',
        pack: 'education-tutoring',
        description: 'Breaks complex topics into progressive learning modules, mental models, and worked examples.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['code:generate'],
        tags: ['teach', 'explain', 'tutorial', 'curriculum', 'study', 'lesson', 'learn'],
        available: true,
      },
      {
        id: 'cap:business_ops',
        name: 'Business Strategy & Operational Modeling',
        domain: 'business',
        pack: 'business-operations',
        description: 'Synthesizes KPI models, pricing/unit-economics scenarios, OKRs, and operational playbooks.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['automation:execute'],
        tags: ['business', 'kpi', 'okr', 'pricing', 'operations', 'roi', 'budget', 'roadmap'],
        available: true,
      },
      {
        id: 'cap:communication_brief',
        name: 'Executive Brief & Technical Communication',
        domain: 'communication',
        pack: 'communication-productivity',
        description: 'Drafts structured executive summaries, RFCs, incident postmortems, and technical briefs.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['creative:generate'],
        tags: ['write', 'brief', 'rfc', 'postmortem', 'summary', 'document', 'report'],
        available: true,
      },
      // Engine 13: GENESIS Cyber Intelligence & Defense Packs
      {
        id: 'cap:cyber_threat_intel',
        name: 'National Cyber Threat Intelligence & IOC Correlation',
        domain: 'cyber',
        pack: 'cyber-intelligence-defense',
        description: 'Extracts and correlates IOCs (IPv4, URLs, SHA-256, CVEs), maps MITRE ATT&CK defensive techniques, and scores threat actor risk.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['cyber:read'],
        tags: ['cyber', 'cti', 'ioc', 'cve', 'mitre', 'threat', 'intelligence', 'advisory', 'national'],
        available: true,
      },
      {
        id: 'cap:cyber_sast_crypto',
        name: 'SAST Code Auditing, PKI & Post-Quantum Crypto Readiness',
        domain: 'cyber',
        pack: 'cyber-intelligence-defense',
        description: 'Audits source code for SQLi/command-injection/XSS/secret leaks, weak ciphers/TLS configs, and NIST PQC (ML-KEM/ML-DSA) migration readiness.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['cyber:read'],
        tags: ['sast', 'vulnerability', 'crypto', 'pki', 'tls', 'pqc', 'post-quantum', 'patch', 'code'],
        available: true,
      },
      {
        id: 'cap:cyber_soc_siem',
        name: 'SOC / SIEM Event Correlation & Intrusion Alerting',
        domain: 'cyber',
        pack: 'cyber-intelligence-defense',
        description: 'Correlates security telemetry events to detect brute-force bursts, privilege escalations, outbound IOC beacons, and escalation paths.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['cyber:read'],
        tags: ['soc', 'siem', 'anomaly', 'intrusion', 'alert', 'telemetry', 'incident', 'monitoring'],
        available: true,
      },
      {
        id: 'cap:cyber_forensics',
        name: 'DFIR Timeline Reconstruction & SHA-256 Chain of Custody',
        domain: 'forensics',
        pack: 'cyber-intelligence-defense',
        description: 'Builds chronological forensic timelines and tamper-evident SHA-256 hash-linked evidence custody records with containment guidance.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['forensics:audit'],
        tags: ['dfir', 'forensics', 'timeline', 'custody', 'evidence', 'containment', 'recovery'],
        available: true,
      },
      {
        id: 'cap:cyber_static_malware',
        name: 'Non-Executing Static Binary & Entropy Inspector',
        domain: 'cyber',
        pack: 'cyber-intelligence-defense',
        description: 'Computes Shannon entropy, validates binary magic headers (PE/ELF/Mach-O/PDF), and extracts indicators safely without executing binaries.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['cyber:read'],
        tags: ['malware', 'binary', 'entropy', 'reverse', 'yara', 'static', 'firmware'],
        available: true,
      },
      {
        id: 'cap:cyber_critical_infra',
        name: 'Critical Infrastructure & Sector Defensive Posture Engine',
        domain: 'cyber',
        pack: 'cyber-intelligence-defense',
        description: 'Evaluates defensive posture across government, telecom, finance, energy/ICS-OT, healthcare, cloud, and transport using non-disruptive defaults.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['cyber:read'],
        tags: ['infrastructure', 'ics', 'ot', 'scada', 'government', 'telecom', 'healthcare', 'banking', 'energy'],
        available: true,
      },
      {
        id: 'ext:cyber_live_siem_stream',
        name: 'External Live SIEM / NDR Telemetry Connector',
        domain: 'external',
        pack: 'cyber-external-connectors',
        description: 'Ingests real-time Splunk/Elastic/Sentinel or NetFlow streams when bound by the host organization.',
        boundary: 'external_tool_required',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['cyber:read', 'automation:execute'],
        tags: ['siem', 'splunk', 'sentinel', 'ndr', 'netflow', 'live'],
        available: false,
      },
      {
        id: 'ext:cyber_authorized_scanner',
        name: 'External Scope-Gated Network & API Assessment Runner',
        domain: 'external',
        pack: 'cyber-external-connectors',
        description: 'Executes authorized external network/API assessments when host adapter is connected, target scope is registered, and approval is granted.',
        boundary: 'external_tool_required',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['cyber:authorized_test', 'approval:grant'],
        tags: ['pentest', 'scanner', 'network', 'api', 'authorized', 'scope'],
        available: false,
      },
      // Engine One: Human Behavior & Social Intelligence Packs
      {
        id: 'cap:human_social_intelligence',
        name: 'Human Understanding, Nuance & Emotional Intelligence Pack',
        domain: 'communication',
        pack: 'human-social-intelligence',
        description: 'Analyzes tone, irony/sarcasm, support needs, social dynamics, cognitive biases, and human-centered decision impacts while preserving AI transparency and privacy opt-out.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: [],
        tags: ['human', 'social', 'emotion', 'empathy', 'nuance', 'tone', 'bias', 'communication', 'conflict', 'privacy'],
        available: true,
      },
      {
        id: 'ext:human_voice_facial_cues',
        name: 'External Voice Prosody & Facial Expression Analyzer',
        domain: 'external',
        pack: 'human-social-external',
        description: 'Processes real-time acoustic prosody or visual facial micro-expressions when an authorized host media stream adapter is attached.',
        boundary: 'external_tool_required',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['multimodal:read'],
        tags: ['voice', 'prosody', 'facial', 'affective', 'realtime'],
        available: false,
      },
      // Cyber Fortress X Expanded Defense Packs
      {
        id: 'cap:cyber_cloud_ai_sbom',
        name: 'Cloud IAM, Kubernetes, CI/CD, AI Security & SBOM Supply Chain',
        domain: 'cyber',
        pack: 'cyber-fortress-x',
        description: 'Audits wildcard IAM policies, privileged K8s workloads, CI/CD workflow pinning, LLM/AI prompt boundaries, and SBOM dependencies.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['cyber:read'],
        tags: ['cloud', 'kubernetes', 'k8s', 'iam', 'cicd', 'sbom', 'supply-chain', 'ai-security', 'zero-trust'],
        available: true,
      },
      {
        id: 'cap:cyber_soar_purple_team',
        name: 'Attack Path Graph, Purple-Team Coverage & Approval-Gated SOAR',
        domain: 'cyber',
        pack: 'cyber-fortress-x',
        description: 'Models attack paths to crown jewels, evaluates MITRE ATT&CK SOC coverage, and stages human-approved SOAR containment playbooks.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['cyber:read'],
        tags: ['soar', 'playbook', 'purple-team', 'attack-path', 'containment', 'emergency-stop'],
        available: true,
      },
      // Engine 15: Phoenix Recovery & Digital Identity Protection Packs
      {
        id: 'cap:phoenix_recovery',
        name: 'Phoenix Universal Account Recovery & Identity Protection',
        domain: 'identity_recovery',
        pack: 'phoenix-recovery',
        description: 'Official guided recovery workflows across email, social, banking, business, cloud, gaming, developer, website, and host accounts with encrypted metadata, compromise containment, and support prep.',
        boundary: 'direct',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['recovery:read'],
        tags: ['recovery', 'account', 'password', 'passkey', 'mfa', 'authenticator', 'sim', 'backup', 'compromised', 'stolen', 'identity'],
        available: true,
      },
      {
        id: 'ext:phoenix_breach_feed',
        name: 'External Credential Breach & Identity Risk Feed Adapter',
        domain: 'external',
        pack: 'phoenix-recovery-external',
        description: 'Queries an authorized credential exposure or IdP risk feed when bound with host organization credentials.',
        boundary: 'external_tool_required',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['recovery:read', 'cyber:read'],
        tags: ['breach', 'hibp', 'credentials', 'exposure', 'idp'],
        available: false,
      },
      {
        id: 'ext:phoenix_idp_revoke',
        name: 'External IdP Session Revocation & Carrier SIM Lock Adapter',
        domain: 'external',
        pack: 'phoenix-recovery-external',
        description: 'Triggers remote IdP session revocation or carrier SIM-port locks when an authorized enterprise connector is bound and approved.',
        boundary: 'external_tool_required',
        recommendedModel: 'gemini-4-hydrogen',
        requiredPermissions: ['recovery:action', 'approval:grant'],
        tags: ['idp', 'revoke', 'session', 'sim', 'carrier', 'lockdown'],
        available: false,
      },
    ];

    for (const cap of corePacks) {
      this.capabilities.set(cap.id, cap);
    }
  }

  registerPack(packName: string, descriptors: CapabilityDescriptor[]): void {
    for (const desc of descriptors) {
      this.capabilities.set(desc.id, { ...desc, pack: packName });
    }
  }

  unregisterPack(packName: string): number {
    let removed = 0;
    for (const [id, desc] of this.capabilities.entries()) {
      if (desc.pack === packName) {
        this.capabilities.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  registerCapability(descriptor: CapabilityDescriptor): void {
    this.capabilities.set(descriptor.id, descriptor);
  }

  registerToolCapability(tool: ActionToolDefinition): void {
    this.capabilities.set(`tool:${tool.name}`, {
      id: `tool:${tool.name}`,
      name: tool.name,
      domain: tool.domain ?? 'automation',
      pack: 'host-tools',
      description: tool.description,
      boundary: 'direct',
      recommendedModel: 'gemini-4-hydrogen',
      requiredPermissions: tool.requiredPermissions ?? ['automation:execute'],
      tags: tool.tags ?? [tool.name, 'tool', 'action', 'automation'],
      available: true,
    });
  }

  unregisterToolCapability(toolName: string): void {
    this.capabilities.delete(`tool:${toolName}`);
  }

  listAll(): CapabilityDescriptor[] {
    return Array.from(this.capabilities.values());
  }

  discover(query: string, domain?: CapabilityDomain, limit = 10): CapabilityDescriptor[] {
    const queryTokens = tokenize(query);
    return Array.from(this.capabilities.values())
      .map((cap) => {
        const capTokens = tokenize(
          `${cap.name} ${cap.description} ${cap.tags.join(' ')} ${cap.domain} ${cap.pack ?? ''}`
        );
        let overlap = 0;
        for (const t of queryTokens) {
          if (capTokens.has(t)) overlap += 1;
        }
        const domainBoost = domain && cap.domain === domain ? 2.5 : 0;
        return { cap, score: overlap + domainBoost };
      })
      .filter((item) => item.score > 0 || item.cap.domain === 'reasoning')
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.cap);
  }

  checkAvailability(
    capabilityIdOrTool: string,
    permissionsGranted: Set<string>,
    registeredToolNames: Set<string>
  ): CapabilityAvailability {
    const asToolId = capabilityIdOrTool.startsWith('tool:')
      ? capabilityIdOrTool
      : `tool:${capabilityIdOrTool}`;

    const cap = this.capabilities.get(capabilityIdOrTool) ?? this.capabilities.get(asToolId);

    if (!cap) {
      if (registeredToolNames.has(capabilityIdOrTool)) {
        return { available: true, boundary: 'direct' };
      }
      return {
        available: false,
        boundary: 'external_tool_required',
        reason: `External tool or connector "${capabilityIdOrTool}" is not registered in this brain instance.`,
      };
    }

    if (
      cap.boundary === 'external_tool_required' ||
      (!cap.available && !cap.requiredPermissions.includes('model:paid_tier') && cap.requiredPermissions.length === 0)
    ) {
      return {
        available: false,
        boundary: 'external_tool_required',
        reason: `Capability "${cap.name}" requires an external integration or host adapter.`,
      };
    }

    for (const perm of cap.requiredPermissions) {
      if (!permissionsGranted.has('*') && !permissionsGranted.has(perm)) {
        return {
          available: false,
          boundary: 'permission_required',
          missingPermission: perm,
          reason: `Capability "${cap.name}" requires permission scope "${perm}".`,
        };
      }
    }

    return { available: true, boundary: 'direct' };
  }
}
