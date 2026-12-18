import { createHash, randomUUID } from 'node:crypto';
import { redactSensitiveSecrets } from '../security.ts';
import { InMemoryCyberStore, type CyberStore } from '../stores/jsonStores.ts';
import type {
  AttackPathEdge,
  AttackPathGraph,
  AttackPathNode,
  AuthorizedScope,
  BrainRuntime,
  BrainSubmodule,
  ChainOfCustodyRecord,
  CloudAiSecurityFindings,
  CryptoAuditSummary,
  CyberAssessmentReport,
  CyberFinding,
  CyberGovernanceState,
  CyberSector,
  CyberSeverity,
  ForensicTimelineEntry,
  IocIndicator,
  IocKind,
  MalwareStaticReport,
  MultimodalAttachment,
  PurpleTeamExerciseResult,
  SbomAnalysisSummary,
  SbomDependencyInput,
  SoarPlaybookAction,
  SocAlert,
  SocEvent,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
  YaraRuleSpec,
  ZeroTrustPosture,
} from '../types.ts';

export const NON_DISRUPTIVE_SECTORS = new Set<CyberSector>([
  'government',
  'telecom',
  'banking_finance',
  'energy_utilities',
  'healthcare',
  'transportation',
  'ics_ot',
]);

export const VALID_CYBER_SECTORS = new Set<CyberSector>([
  'government',
  'telecom',
  'banking_finance',
  'energy_utilities',
  'healthcare',
  'transportation',
  'enterprise',
  'cloud',
  'ics_ot',
]);

const SECTOR_PROFILES: Record<
  CyberSector,
  { label: string; baselineControls: string[]; priorityWeight: number }
> = {
  government: {
    label: 'Government & Public Sector Information Systems',
    baselineControls: ['FIPS/NIST SP 800-53 control alignment', 'Strict RBAC & MFA', 'Tamper-evident audit logs'],
    priorityWeight: 1.15,
  },
  telecom: {
    label: 'Telecommunications & Core Routing Infrastructure',
    baselineControls: ['BGP RPKI & signaling plane isolation', 'Carrier-grade DDoS scrubbing telemetry', 'Zero-trust core management'],
    priorityWeight: 1.15,
  },
  banking_finance: {
    label: 'Banking, Clearing & Financial Infrastructure',
    baselineControls: ['Hardware-backed key custody / HSM', 'Real-time transaction anomaly correlation', 'Immutable cryptographic audit trail'],
    priorityWeight: 1.15,
  },
  energy_utilities: {
    label: 'Energy Grid & Utilities Infrastructure',
    baselineControls: ['Passive OT/SCADA tap monitoring only', 'IT/OT unidirectional/DMZ segmentation', 'Offline backup recovery drills'],
    priorityWeight: 1.2,
  },
  healthcare: {
    label: 'Healthcare & Clinical Operations Systems',
    baselineControls: ['Non-disruptive passive scanning only', 'PHI encryption at rest and in transit', 'Segment clinical medical devices'],
    priorityWeight: 1.2,
  },
  transportation: {
    label: 'Transportation & Logistics Control Systems',
    baselineControls: ['Signaling/telemetry integrity checks', 'Out-of-band management isolation', 'Incident failover readiness'],
    priorityWeight: 1.15,
  },
  enterprise: {
    label: 'Enterprise Corporate Network & Identity Plane',
    baselineControls: ['Phishing-resistant MFA & least-privilege IAM', 'EDR telemetry correlation', 'Automated patch SLAs'],
    priorityWeight: 1.0,
  },
  cloud: {
    label: 'Cloud & Kubernetes Workload Infrastructure',
    baselineControls: ['IMDSv2 metadata protection', 'Least-privilege IAM roles & KMS envelope encryption', 'Runtime container policy enforcement'],
    priorityWeight: 1.05,
  },
  ics_ot: {
    label: 'Industrial Control Systems & Operational Technology (ICS/OT)',
    baselineControls: ['Strictly passive, non-intrusive assessment only', 'Purdue-model network zoning', 'Firmware hash verification'],
    priorityWeight: 1.25,
  },
};

function severityToCvss(severity: CyberSeverity): number {
  switch (severity) {
    case 'critical':
      return 9.3;
    case 'high':
      return 7.8;
    case 'medium':
      return 5.4;
    case 'low':
      return 3.1;
    default:
      return 1.2;
  }
}

function severityRank(severity: CyberSeverity): number {
  switch (severity) {
    case 'critical':
      return 4;
    case 'high':
      return 3;
    case 'medium':
      return 2;
    case 'low':
      return 1;
    default:
      return 0;
  }
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Static Application Security Testing (SAST) scanner over submitted code or configuration text.
 * Defensive analysis only — never constructs offensive exploit payloads.
 */
export function analyzeCodeSast(code: string, location = 'submitted_source'): CyberFinding[] {
  if (!code || !code.trim()) return [];
  const findings: CyberFinding[] = [];

  const rules: Array<{
    id: string;
    regex: RegExp;
    severity: CyberSeverity;
    cweId: string;
    mitreTechnique: string;
    title: string;
    description: string;
    remediation: string;
    verificationHint: string;
  }> = [
    {
      id: 'SAST-SQLI',
      regex: /(?:SELECT|INSERT|UPDATE|DELETE|DROP)\b[\s\S]{0,120}(?:\$\{[^}]+\}|\+\s*(?:req\.|params\.|query\.|body\.|user|input|id\b))/i,
      severity: 'critical',
      cweId: 'CWE-89',
      mitreTechnique: 'T1190',
      title: 'Unsanitized Dynamic SQL Query Concatenation',
      description: 'SQL query string appears interpolated or concatenated with external variables, creating SQL injection risk.',
      remediation: 'Use parameterized prepared statements (e.g., $1, ?) or an ORM query builder with strict schema typing.',
      verificationHint: 'Confirm query execution plan binds parameters separately and verify with SQLi regression unit tests.',
    },
    {
      id: 'SAST-CMDI',
      regex: /(?:child_process|\bexec(?:Sync)?\s*\(|\bspawn(?:Sync)?\s*\([^)]*shell\s*:\s*true|\bos\.system\s*\(|\bsubprocess\.(?:run|Popen)\s*\([^)]*shell\s*=\s*True)/i,
      severity: 'critical',
      cweId: 'CWE-78',
      mitreTechnique: 'T1059',
      title: 'Command Injection / Shell Execution Sink',
      description: 'Code invokes an OS command interpreter or shell-enabled process execution API.',
      remediation: 'Replace shell string commands with execFile/spawn using shell: false, fixed argument arrays, and strict allowlist validation.',
      verificationHint: 'Assert metacharacters (; | & $`) in inputs are rejected or passed literally without shell expansion.',
    },
    {
      id: 'SAST-EVAL',
      regex: /\b(?:eval|new\s+Function)\s*\(/,
      severity: 'high',
      cweId: 'CWE-95',
      mitreTechnique: 'T1059.007',
      title: 'Dynamic Code Evaluation (eval / Function)',
      description: 'Dynamic JavaScript code compilation bypasses static safety boundaries and amplifies XSS or injection impact.',
      remediation: 'Remove eval/new Function and replace with structured JSON parsing or declarative expression evaluators.',
      verificationHint: 'Verify ESLint no-eval / no-implied-eval passes cleanly.',
    },
    {
      id: 'SAST-XSS',
      regex: /(?:\.innerHTML\s*=|dangerouslySetInnerHTML\b|document\.write\s*\()/,
      severity: 'high',
      cweId: 'CWE-79',
      mitreTechnique: 'T1059.007',
      title: 'Unsafe Raw HTML DOM Injection Sink',
      description: 'Raw HTML sink detected without guaranteed sanitization.',
      remediation: 'Use framework text bindings (textContent / React JSX interpolation) or sanitize via a strict allowlist sanitizer (e.g., DOMPurify).',
      verificationHint: 'Render <script> / onerror payloads in a unit test and confirm inert text escaping.',
    },
    {
      id: 'SAST-PATH',
      regex: /(?:readFile|writeFile|createReadStream|open)(?:Sync)?\s*\([^)]*(?:req\.|params\.|query\.|userPath|filename)/i,
      severity: 'high',
      cweId: 'CWE-22',
      mitreTechnique: 'T1083',
      title: 'Unconfined Filesystem Path Access',
      description: 'File access appears derived from caller-supplied input without canonical root containment.',
      remediation: 'Resolve path against a fixed base directory and assert resolvedCandidate.startsWith(resolvedRoot + path.sep).',
      verificationHint: 'Test "../../etc/passwd" inputs against path confinement helper and verify rejection.',
    },
    {
      id: 'SAST-TLS-BYPASS',
      regex: /(?:rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|verify\s*=\s*False)/i,
      severity: 'high',
      cweId: 'CWE-295',
      mitreTechnique: 'T1557',
      title: 'TLS Certificate Validation Disabled',
      description: 'Explicit bypass of X.509 certificate verification exposes communications to man-in-the-middle interception.',
      remediation: 'Enforce strict TLS certificate validation and supply trusted CA bundles rather than disabling verification.',
      verificationHint: 'Confirm outbound TLS clients reject self-signed or mismatched CN/SAN certificates.',
    },
    {
      id: 'SAST-WEAK-SECRET',
      regex: /(?:password|passwd|api_?key|jwt_?secret|private_?key)\s*[:=]\s*['"][^'"]{6,}['"]/i,
      severity: 'high',
      cweId: 'CWE-798',
      mitreTechnique: 'T1552.001',
      title: 'Hardcoded Credential or Secret Literal',
      description: 'Sensitive credential literal appears embedded directly in source code or configuration.',
      remediation: 'Move secrets into environment variables or a managed KMS/Vault secret store and rotate exposed values immediately.',
      verificationHint: 'Scan repository history and verify runtime fails fast when env secret is unset.',
    },
    {
      id: 'SAST-WEAK-RNG',
      regex: /(?:token|secret|session|otp|nonce|key)[\s\S]{0,60}Math\.random\s*\(/i,
      severity: 'medium',
      cweId: 'CWE-338',
      mitreTechnique: 'T1600',
      title: 'Non-Cryptographic PRNG (Math.random) Used Near Security Token',
      description: 'Math.random() is predictable and unsuitable for tokens, nonces, passwords, or session identifiers.',
      remediation: 'Replace with crypto.randomBytes() or crypto.randomUUID() from node:crypto / Web Crypto API.',
      verificationHint: 'Verify CSPRNG generation via node:crypto.',
    },
  ];

  for (const r of rules) {
    if (r.regex.test(code)) {
      findings.push({
        id: `fnd_${r.id.toLowerCase()}_${randomUUID().slice(0, 6)}`,
        category: 'sast',
        severity: r.severity,
        cvssEstimate: severityToCvss(r.severity),
        title: r.title,
        description: r.description,
        location,
        mitreTechnique: r.mitreTechnique,
        cweId: r.cweId,
        remediation: r.remediation,
        verificationHint: r.verificationHint,
        confidence: 0.9,
      });
    }
  }

  // Also leverage core secret detector for structured token formats (AIza, sk-, AKIA, ghp_, PEM blocks)
  const { findings: detectedSecrets } = redactSensitiveSecrets(code);
  if (detectedSecrets.length > 0) {
    findings.push({
      id: `fnd_secret_${randomUUID().slice(0, 6)}`,
      category: 'sast',
      severity: 'critical',
      cvssEstimate: 9.4,
      title: `Exposed Structured Secret Material (${detectedSecrets.join(', ')})`,
      description: `Detected ${detectedSecrets.length} high-confidence credential pattern(s): ${detectedSecrets.join(', ')}.`,
      location,
      mitreTechnique: 'T1552',
      cweId: 'CWE-798',
      remediation: 'Revoke and rotate matched keys immediately; inject credentials via server-side environment secrets only.',
      verificationHint: 'Confirm secret scanning returns zero active credentials.',
      confidence: 0.98,
    });
  }

  return findings;
}

/**
 * Audits cryptographic algorithms, TLS/PKI configs, and Post-Quantum Cryptography (PQC) readiness.
 */
export function auditCryptography(
  text: string,
  location = 'crypto_configuration'
): { findings: CyberFinding[]; summary: CryptoAuditSummary } {
  const findings: CyberFinding[] = [];
  const weakAlgorithms: string[] = [];
  const weakProtocols: string[] = [];

  if (!text || !text.trim()) {
    return {
      findings: [],
      summary: {
        findingsCount: 0,
        weakAlgorithms: [],
        weakProtocols: [],
        pqcReadinessScore: 50,
        pqcRecommendations: [
          'Inventory asymmetric key exchanges and signatures for NIST PQC migration (ML-KEM / ML-DSA).',
        ],
      },
    };
  }

  const weakAlgoChecks: Array<{ label: string; regex: RegExp; severity: CyberSeverity; cwe: string }> = [
    { label: 'MD5', regex: /\bmd5\b/i, severity: 'high', cwe: 'CWE-328' },
    { label: 'SHA-1', regex: /\bsha-?1\b/i, severity: 'high', cwe: 'CWE-328' },
    { label: 'RC4', regex: /\brc4\b/i, severity: 'critical', cwe: 'CWE-327' },
    { label: 'DES / 3DES', regex: /\b(?:3des|des-cbc|des-ecb|createCipheriv\(['"]des)\b/i, severity: 'high', cwe: 'CWE-327' },
    { label: 'AES-ECB', regex: /\baes-\d+-ecb\b|\bECB\b/, severity: 'high', cwe: 'CWE-327' },
    { label: 'RSA-1024 / Weak Key (<2048b)', regex: /\b(?:rsa[-_\s]?1024|1024[-_\s]?bit|modulusLength\s*:\s*1024)\b/i, severity: 'high', cwe: 'CWE-326' },
  ];

  for (const chk of weakAlgoChecks) {
    if (chk.regex.test(text)) {
      weakAlgorithms.push(chk.label);
      findings.push({
        id: `fnd_crypto_${randomUUID().slice(0, 6)}`,
        category: 'crypto',
        severity: chk.severity,
        cvssEstimate: severityToCvss(chk.severity),
        title: `Weak Cryptographic Primitive Detected: ${chk.label}`,
        description: `${chk.label} provides insufficient collision/confidentiality margin under modern cryptanalysis.`,
        location,
        cweId: chk.cwe,
        mitreTechnique: 'T1600',
        remediation: 'Migrate to SHA-256/SHA-3, AES-256-GCM or ChaCha20-Poly1305 AEAD, and >= 2048-bit RSA or Ed25519/ECDSA P-256+.',
        verificationHint: 'Inspect cipher suites and unit tests to confirm legacy algorithms are disabled.',
        confidence: 0.92,
      });
    }
  }

  const weakProtoChecks: Array<{ label: string; regex: RegExp; severity: CyberSeverity }> = [
    { label: 'SSLv2 / SSLv3', regex: /\bsslv[23]\b/i, severity: 'critical' },
    { label: 'TLS 1.0', regex: /\btls\s*v?1\.0\b|\bTLSv1_method\b/i, severity: 'high' },
    { label: 'TLS 1.1', regex: /\btls\s*v?1\.1\b|\bTLSv1_1_method\b/i, severity: 'high' },
  ];

  for (const proto of weakProtoChecks) {
    if (proto.regex.test(text)) {
      weakProtocols.push(proto.label);
      findings.push({
        id: `fnd_tls_${randomUUID().slice(0, 6)}`,
        category: 'crypto',
        severity: proto.severity,
        cvssEstimate: severityToCvss(proto.severity),
        title: `Deprecated Transport Security Protocol: ${proto.label}`,
        description: `${proto.label} is deprecated due to downgrade and padding oracle vulnerabilities.`,
        location,
        cweId: 'CWE-326',
        mitreTechnique: 'T1557',
        remediation: 'Enforce TLS 1.2 (AEAD + PFS suites only) and prefer TLS 1.3.',
        verificationHint: 'Verify TLS handshake rejects versions below TLSv1.2.',
        confidence: 0.94,
      });
    }
  }

  // Post-Quantum Cryptography (PQC) Readiness Assessment
  const hasPqcSignals = /\b(?:ml-kem|kyber|ml-dsa|dilithium|slh-dsa|sphincs|x25519mlkem768|post-quantum|pqc)\b/i.test(text);
  const mentionsAsymmetricOrPki = /\b(?:rsa|ecdsa|ecdh|x509|certificate|pki|tls|kms|jwt|ssh)\b/i.test(text);
  const pqcRecommendations: string[] = [];

  let pqcReadinessScore = 75;
  pqcReadinessScore -= weakAlgorithms.length * 15;
  pqcReadinessScore -= weakProtocols.length * 15;

  if (mentionsAsymmetricOrPki && !hasPqcSignals) {
    pqcReadinessScore -= 15;
    pqcRecommendations.push(
      'Adopt hybrid key exchange (e.g., X25519MLKEM768 / NIST FIPS 203 ML-KEM) to mitigate harvest-now-decrypt-later (HNDL) threats.'
    );
    pqcRecommendations.push(
      'Plan certificate/signing crypto-agility toward NIST FIPS 204 (ML-DSA) & FIPS 205 (SLH-DSA).'
    );
    findings.push({
      id: `fnd_pqc_${randomUUID().slice(0, 6)}`,
      category: 'pqc',
      severity: 'info',
      cvssEstimate: 1.5,
      title: 'Post-Quantum Cryptography (PQC) Migration Readiness Opportunity',
      description: 'Classical PKI/asymmetric primitives detected without hybrid PQC (ML-KEM/ML-DSA) migration controls.',
      location,
      cweId: 'CWE-326',
      remediation: 'Enable crypto-agile TLS/KMS abstractions supporting hybrid X25519+ML-KEM-768 key establishment.',
      verificationHint: 'Maintain a Cryptographic Bill of Materials (CBOM) tracking key lifetimes and HNDL exposure.',
      confidence: 0.85,
    });
  } else if (hasPqcSignals) {
    pqcReadinessScore = Math.min(98, pqcReadinessScore + 15);
    pqcRecommendations.push('Hybrid PQC primitives referenced; verify NIST FIPS 203/204 parameter alignment.');
  } else {
    pqcRecommendations.push('Maintain a Cryptographic Bill of Materials (CBOM) for long-lived confidentiality assets.');
  }

  pqcReadinessScore = Math.max(10, Math.min(100, pqcReadinessScore));

  return {
    findings,
    summary: {
      findingsCount: findings.length,
      weakAlgorithms,
      weakProtocols,
      pqcReadinessScore,
      pqcRecommendations,
    },
  };
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Extracts IOCs (CVEs, SHA-256 hashes, URLs, public IPv4s) and correlates them against the persistent CTI feed.
 */
export function extractAndCorrelateIocs(
  text: string,
  knownIocs: IocIndicator[] = []
): {
  extracted: Array<{ kind: IocKind; value: string; matchedKnownThreat: boolean }>;
  findings: CyberFinding[];
} {
  if (!text || !text.trim()) {
    return { extracted: [], findings: [] };
  }

  const knownMap = new Map<string, IocIndicator>();
  for (const ioc of knownIocs) {
    knownMap.set(`${ioc.kind}:${ioc.value.toLowerCase()}`, ioc);
    knownMap.set(ioc.value.toLowerCase(), ioc);
  }

  const seen = new Set<string>();
  const extracted: Array<{ kind: IocKind; value: string; matchedKnownThreat: boolean }> = [];
  const findings: CyberFinding[] = [];

  const pushIndicator = (kind: IocKind, rawValue: string) => {
    const norm = rawValue.trim();
    const dedupeKey = `${kind}:${norm.toLowerCase()}`;
    if (!norm || seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    const matched = knownMap.get(dedupeKey) ?? knownMap.get(norm.toLowerCase());
    extracted.push({ kind, value: norm, matchedKnownThreat: Boolean(matched) });

    if (matched) {
      findings.push({
        id: `fnd_cti_${randomUUID().slice(0, 6)}`,
        category: 'cti',
        severity: matched.severity,
        cvssEstimate: severityToCvss(matched.severity),
        title: `Matched Threat Intelligence IOC (${kind.toUpperCase()}): ${norm}`,
        description: `Indicator matches ${matched.verified ? 'verified' : 'unverified'} feed from "${matched.source}"${
          matched.threatActor ? ` attributed to ${matched.threatActor}` : ''
        } (TLP:${matched.tlp}, confidence ${Math.round(matched.confidence * 100)}%).`,
        mitreTechnique: matched.mitreTechniques[0],
        cveId: kind === 'cve' ? norm.toUpperCase() : undefined,
        remediation:
          kind === 'cve'
            ? `Check asset inventory for ${norm.toUpperCase()}, apply vendor patches or compensating WAF/segmentation controls.`
            : `Block/sinkhole ${norm} in egress firewalls/DNS/EDR and sweep telemetry for historical hits.`,
        verificationHint: 'Verify zero active sessions or hits remain across firewall/EDR telemetry.',
        confidence: matched.confidence,
      });
    } else if (kind === 'cve') {
      findings.push({
        id: `fnd_cve_${randomUUID().slice(0, 6)}`,
        category: 'cti',
        severity: 'medium',
        cvssEstimate: 5.5,
        title: `CVE Advisory Referenced: ${norm.toUpperCase()}`,
        description: `Artifact or prompt references ${norm.toUpperCase()}. Verify applicability against affected SBOM versions.`,
        cveId: norm.toUpperCase(),
        remediation: `Cross-check ${norm.toUpperCase()} against vendor advisory & deployed dependency versions (SBOM).`,
        verificationHint: 'Confirm patched version >= fixed release in vulnerability scanner.',
        confidence: 0.85,
      });
    }
  };

  for (const m of text.matchAll(/\bCVE-\d{4}-\d{4,7}\b/gi)) {
    pushIndicator('cve', m[0].toUpperCase());
  }
  for (const m of text.matchAll(/\b[a-f0-9]{64}\b/gi)) {
    pushIndicator('sha256', m[0].toLowerCase());
  }
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
    pushIndicator('url', m[0]);
  }
  for (const m of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
    const ip = m[0];
    if (!isPrivateOrReservedIpv4(ip)) {
      pushIndicator('ipv4', ip);
    }
  }

  return { extracted: extracted.slice(0, 40), findings };
}

/**
 * SIEM-style security telemetry correlation across endpoint, identity, network, and behavioral indicator events.
 */
export function correlateSocEvents(
  events: SocEvent[],
  knownIocs: IocIndicator[] = []
): SocAlert[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  const alerts: SocAlert[] = [];

  const knownValues = new Set(knownIocs.map((i) => i.value.toLowerCase()));
  const authFailByIp = new Map<string, SocEvent[]>();
  const authSuccessByIp = new Map<string, SocEvent[]>();
  const authIpsByUser = new Map<string, Set<string>>();
  const privEscEvents: SocEvent[] = [];
  const outboundIocEvents: SocEvent[] = [];
  const integrityEvents: SocEvent[] = [];
  const lateralMoveEvents: SocEvent[] = [];
  const egressSpikeEvents: SocEvent[] = [];
  const dnsTunnelEvents: SocEvent[] = [];

  for (const evt of events) {
    const ip = evt.sourceIp ?? evt.host ?? 'unknown';
    if (evt.eventType === 'auth_failure' || evt.outcome === 'failure') {
      const list = authFailByIp.get(ip) ?? [];
      list.push(evt);
      authFailByIp.set(ip, list);
    }
    if (evt.eventType === 'auth_success' && evt.outcome === 'success') {
      const list = authSuccessByIp.get(ip) ?? [];
      list.push(evt);
      authSuccessByIp.set(ip, list);
      if (evt.user && evt.sourceIp) {
        const set = authIpsByUser.get(evt.user) ?? new Set<string>();
        set.add(evt.sourceIp);
        authIpsByUser.set(evt.user, set);
      }
    }
    if (evt.eventType === 'privilege_escalation') {
      privEscEvents.push(evt);
    }
    if (evt.eventType === 'file_integrity') {
      integrityEvents.push(evt);
    }
    if (
      evt.eventType === 'network_outbound' &&
      ((evt.destIp && knownValues.has(evt.destIp.toLowerCase())) ||
        knownIocs.some((i) => evt.detail?.toLowerCase().includes(i.value.toLowerCase())))
    ) {
      outboundIocEvents.push(evt);
    }
    if (
      /\b(smb|rdp|winrm|psexec|ssh_pivot|lateral)\b/i.test(`${evt.eventType} ${evt.detail ?? ''}`)
    ) {
      lateralMoveEvents.push(evt);
    }
    if (
      evt.eventType === 'data_egress' ||
      (typeof evt.bytesTransferred === 'number' && evt.bytesTransferred >= 50_000_000)
    ) {
      egressSpikeEvents.push(evt);
    }
    if (
      evt.eventType === 'dns_query' &&
      evt.detail &&
      (/[a-z0-9]{24,}\./i.test(evt.detail) || evt.detail.length > 75)
    ) {
      dnsTunnelEvents.push(evt);
    }
  }

  for (const [ip, fails] of authFailByIp.entries()) {
    if (fails.length >= 5) {
      const users = Array.from(new Set(fails.map((f) => f.user).filter(Boolean))) as string[];
      const subsequentSuccess = authSuccessByIp.get(ip) ?? [];
      const compromised = subsequentSuccess.length > 0;
      alerts.push({
        id: `soc_${randomUUID().slice(0, 8)}`,
        ruleId: compromised ? 'SIEM-AUTH-COMPROMISE-01' : 'SIEM-BRUTEFORCE-01',
        title: compromised
          ? `Brute-Force Burst Followed by Successful Authentication from ${ip}`
          : `Credential Brute-Force / Spraying Burst from ${ip}`,
        severity: compromised ? 'critical' : 'high',
        mitreTechnique: compromised ? 'T1078' : 'T1110',
        eventCount: fails.length + subsequentSuccess.length,
        affectedEntities: [ip, ...users],
        summary: `Observed ${fails.length} failed authentication attempts${
          compromised ? ` followed by ${subsequentSuccess.length} success(es)` : ''
        } originating from ${ip}.`,
        escalationRecommended: true,
        confidenceScore: compromised ? 0.96 : 0.88,
        suppressedDuplicates: Math.max(0, fails.length - 1),
        containmentSteps: [
          `Temporarily block or rate-limit source IP ${ip} at edge WAF/VPN.`,
          compromised
            ? `Revoke active sessions and force MFA/credential reset for: ${users.join(', ') || 'targeted accounts'}.`
            : 'Verify account lockout & MFA enforcement policies.',
        ],
      });
    }
  }

  if (privEscEvents.length > 0) {
    const hosts = Array.from(new Set(privEscEvents.map((e) => e.host ?? e.user ?? 'endpoint')));
    alerts.push({
      id: `soc_${randomUUID().slice(0, 8)}`,
      ruleId: 'SIEM-PRIVESC-02',
      title: 'Privilege Escalation Telemetry Detected',
      severity: 'critical',
      mitreTechnique: 'T1068',
      eventCount: privEscEvents.length,
      affectedEntities: hosts,
      summary: `${privEscEvents.length} privilege escalation event(s) observed across ${hosts.join(', ')}.`,
      escalationRecommended: true,
      confidenceScore: 0.94,
      containmentSteps: [
        'Isolate affected host(s) via approved EDR policy if escalation was unauthorized.',
        'Capture volatile memory & sudo/IAM audit trails into DFIR chain of custody.',
      ],
    });
  }

  if (outboundIocEvents.length > 0) {
    const hosts = Array.from(new Set(outboundIocEvents.map((e) => e.host ?? e.sourceIp ?? 'endpoint')));
    alerts.push({
      id: `soc_${randomUUID().slice(0, 8)}`,
      ruleId: 'SIEM-C2-IOC-03',
      title: 'Outbound Network Communication to Known Threat Indicator',
      severity: 'critical',
      mitreTechnique: 'T1071',
      eventCount: outboundIocEvents.length,
      affectedEntities: hosts,
      summary: `${outboundIocEvents.length} outbound connection(s) matched active threat intelligence IOCs.`,
      escalationRecommended: true,
      confidenceScore: 0.97,
      containmentSteps: [
        'Block destination IOC(s) at egress firewall and DNS resolver.',
        'Acquire endpoint network/process artifacts for malware static & DFIR investigation.',
      ],
    });
  }

  if (integrityEvents.length > 0) {
    const hosts = Array.from(new Set(integrityEvents.map((e) => e.host ?? 'host')));
    alerts.push({
      id: `soc_${randomUUID().slice(0, 8)}`,
      ruleId: 'SIEM-FIM-04',
      title: 'Critical File Integrity Modification Alert',
      severity: 'high',
      mitreTechnique: 'T1565',
      eventCount: integrityEvents.length,
      affectedEntities: hosts,
      summary: `${integrityEvents.length} unexpected file integrity modification event(s) detected.`,
      escalationRecommended: true,
      confidenceScore: 0.89,
      containmentSteps: ['Compare file SHA-256 hashes against known-good baseline manifest.'],
    });
  }

  if (lateralMoveEvents.length > 0) {
    const hosts = Array.from(new Set(lateralMoveEvents.map((e) => e.host ?? e.destIp ?? 'internal-node')));
    alerts.push({
      id: `soc_${randomUUID().slice(0, 8)}`,
      ruleId: 'SIEM-LATERAL-05',
      title: 'Potential East-West Lateral Movement Signal',
      severity: 'high',
      mitreTechnique: 'T1021',
      eventCount: lateralMoveEvents.length,
      affectedEntities: hosts,
      summary: `${lateralMoveEvents.length} internal remote-service/pivot telemetry event(s) across ${hosts.join(', ')}.`,
      escalationRecommended: true,
      confidenceScore: 0.84,
      containmentSteps: ['Verify micro-segmentation ACLs and validate admin jump-host authorization tickets.'],
    });
  }

  if (egressSpikeEvents.length > 0) {
    const entities = Array.from(new Set(egressSpikeEvents.map((e) => e.host ?? e.user ?? 'egress-node')));
    alerts.push({
      id: `soc_${randomUUID().slice(0, 8)}`,
      ruleId: 'SIEM-EGRESS-06',
      title: 'Anomalous High-Volume Data Egress Spike',
      severity: 'high',
      mitreTechnique: 'T1041',
      eventCount: egressSpikeEvents.length,
      affectedEntities: entities,
      summary: `${egressSpikeEvents.length} unusually large outbound transfer(s) observed from ${entities.join(', ')}.`,
      escalationRecommended: true,
      confidenceScore: 0.85,
      containmentSteps: ['Inspect DLP logs and verify whether bulk transfer matches scheduled backup or authorized job.'],
    });
  }

  if (dnsTunnelEvents.length > 0) {
    const hosts = Array.from(new Set(dnsTunnelEvents.map((e) => e.host ?? e.sourceIp ?? 'dns-client')));
    alerts.push({
      id: `soc_${randomUUID().slice(0, 8)}`,
      ruleId: 'SIEM-DNS-TUNNEL-07',
      title: 'Suspicious Long/High-Entropy DNS Query Pattern',
      severity: 'medium',
      mitreTechnique: 'T1071.004',
      eventCount: dnsTunnelEvents.length,
      affectedEntities: hosts,
      summary: `${dnsTunnelEvents.length} DNS query indicator(s) consistent with potential tunneling or DGA resolution.`,
      escalationRecommended: false,
      confidenceScore: 0.78,
      containmentSteps: ['Sinkhole suspicious base domains at recursive DNS and inspect client process tree.'],
    });
  }

  // Behavioral indicator rule: explicitly flagged as indicator requiring verification, NEVER proof of wrongdoing
  for (const [user, ips] of authIpsByUser.entries()) {
    if (ips.size >= 3) {
      alerts.push({
        id: `soc_${randomUUID().slice(0, 8)}`,
        ruleId: 'SIEM-BEHAVIOR-INDICATOR-08',
        title: `Behavioral Telemetry Indicator: Multi-IP Authentication Spread for "${user}"`,
        severity: 'medium',
        mitreTechnique: 'T1078',
        eventCount: ips.size,
        affectedEntities: [user, ...Array.from(ips)],
        summary: `Account "${user}" authenticated from ${ips.size} distinct IPs. Treated strictly as a verification indicator (e.g., VPN rotation or token reuse), never proof of misconduct.`,
        escalationRecommended: false,
        confidenceScore: 0.72,
        isBehavioralIndicatorOnly: true,
        containmentSteps: [
          'Verify out-of-band with user or check corporate VPN/roaming logs before taking restrictive action.',
        ],
      });
    }
  }

  return alerts;
}

/**
 * Calculates Shannon entropy (0..8 bits per byte) without executing any payload.
 */
export function computeShannonEntropy(buf: Buffer): number {
  if (buf.length === 0) return 0;
  const counts = new Array<number>(256).fill(0);
  for (let i = 0; i < buf.length; i++) {
    counts[buf[i]] += 1;
  }
  let entropy = 0;
  for (let i = 0; i < 256; i++) {
    const c = counts[i];
    if (c === 0) continue;
    const p = c / buf.length;
    entropy -= p * Math.log2(p);
  }
  return Number(entropy.toFixed(3));
}

function detectMagicFormat(buf: Buffer, mimeType: string): { format: string; signatureValid: boolean } {
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    return { format: 'Windows PE Executable (MZ)', signatureValid: true };
  }
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return { format: 'Linux/Unix ELF Binary', signatureValid: true };
  }
  if (
    buf.length >= 4 &&
    ((buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) ||
      (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe))
  ) {
    return { format: 'Mach-O Binary', signatureValid: true };
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { format: 'PDF Document', signatureValid: true };
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return { format: 'ZIP / JAR / Office Archive', signatureValid: true };
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { format: 'PNG Image', signatureValid: true };
  }
  if (mimeType.startsWith('text/')) {
    return { format: 'Plain Text / Script', signatureValid: true };
  }
  return { format: 'Unclassified Binary / Data', signatureValid: buf.length > 0 };
}

/**
 * Isolated non-executing static binary and malware triage.
 * Computes SHA-256, Shannon entropy (packing indicator), magic headers, and defensive YARA heuristic signatures.
 */
export function inspectMalwareArtifactStatic(
  attachment: MultimodalAttachment,
  customYaraRules: YaraRuleSpec[] = []
): MalwareStaticReport {
  const buf = attachment.dataBase64
    ? Buffer.from(attachment.dataBase64, 'base64')
    : Buffer.from(attachment.text ?? '', 'utf-8');

  const sha256 = sha256Hex(buf);
  const entropy = computeShannonEntropy(buf);
  const { format, signatureValid } = detectMagicFormat(buf, attachment.mimeType);
  const printable = buf.toString('latin1');

  const suspiciousChecks: Array<{ label: string; yaraRule: string; regex: RegExp }> = [
    {
      label: 'Dynamic memory allocation / process injection API reference',
      yaraRule: 'HEUR_Process_Injection_APIs',
      regex: /\b(?:VirtualAlloc|VirtualProtect|WriteProcessMemory|CreateRemoteThread|NtUnmapViewOfSection)\b/,
    },
    {
      label: 'Encoded PowerShell / obfuscated script loader pattern',
      yaraRule: 'HEUR_Encoded_PowerShell_Loader',
      regex: /(?:powershell(?:\.exe)?\s+[^\n]*-(?:enc|encodedcommand)\b|Invoke-Expression|\bIEX\s*\()/i,
    },
    {
      label: 'Unix shell reverse/pipe network pattern',
      yaraRule: 'HEUR_Suspicious_Shell_Socket',
      regex: /\/dev\/tcp\/|\bnc\s+-e\b|\bmkfifo\b/i,
    },
    {
      label: 'Anti-debugging / ptrace inspection string',
      yaraRule: 'HEUR_Anti_Debug_Indicator',
      regex: /\b(?:IsDebuggerPresent|CheckRemoteDebuggerPresent|ptrace)\b/,
    },
  ];

  const suspiciousIndicators: string[] = [];
  const yaraHeuristicMatches: string[] = [];

  for (const chk of suspiciousChecks) {
    if (chk.regex.test(printable)) {
      suspiciousIndicators.push(chk.label);
      yaraHeuristicMatches.push(chk.yaraRule);
    }
  }

  for (const rule of customYaraRules) {
    const matchedCount = rule.patterns.filter((pat) =>
      printable.toLowerCase().includes(pat.toLowerCase())
    ).length;
    if (matchedCount >= Math.max(1, rule.minMatches)) {
      suspiciousIndicators.push(`Custom YARA rule "${rule.name}": ${rule.description}`);
      yaraHeuristicMatches.push(rule.name);
    }
  }

  const likelyPacked = entropy >= 7.15 && format.includes('Binary');
  if (likelyPacked) {
    suspiciousIndicators.push(`High Shannon entropy (${entropy} bits/byte) suggests packing or encryption`);
    yaraHeuristicMatches.push('HEUR_High_Entropy_Packed_Binary');
  }

  return {
    fileName: attachment.name,
    sizeBytes: buf.length,
    sha256,
    detectedFormat: format,
    signatureValid,
    shannonEntropy: entropy,
    likelyPacked,
    suspiciousIndicators,
    yaraHeuristicMatches,
    sandboxExecutionNote:
      'Static non-executing triage completed. Dynamic detonation requires an isolated external sandbox VM adapter.',
  };
}

const KNOWN_SUPPLY_CHAIN_ADVISORIES: Array<{
  pkg: string;
  cveId: string;
  severity: CyberSeverity;
  note: string;
}> = [
  { pkg: 'log4j-core', cveId: 'CVE-2021-44228', severity: 'critical', note: 'Upgrade to >= 2.17.1 to remediate JNDI RCE.' },
  { pkg: 'xz-utils', cveId: 'CVE-2024-3094', severity: 'critical', note: 'Verify uncompromised distribution build outside 5.6.0-5.6.1.' },
  { pkg: 'lodash', cveId: 'CVE-2021-23337', severity: 'high', note: 'Upgrade lodash to >= 4.17.21 to fix command/prototype issues.' },
  { pkg: 'jsonwebtoken', cveId: 'CVE-2022-23529', severity: 'high', note: 'Upgrade jsonwebtoken to >= 9.0.0.' },
  { pkg: 'axios', cveId: 'CVE-2023-45857', severity: 'medium', note: 'Upgrade axios >= 1.6.0 to prevent cross-site CSRF leakage.' },
];

/**
 * Analyzes SBOM / software dependencies for floating/unpinned versions and known advisory patterns.
 */
export function analyzeSbomAndSupplyChain(
  dependencies: SbomDependencyInput[]
): { summary: SbomAnalysisSummary; findings: CyberFinding[] } {
  const findings: CyberFinding[] = [];
  let unpinnedCount = 0;
  const vulnerableDependencies: SbomAnalysisSummary['vulnerableDependencies'] = [];

  for (const dep of dependencies) {
    const versionStr = dep.version.trim();
    const isUnpinned =
      dep.pinnedDigest === false ||
      versionStr === '*' ||
      versionStr === 'latest' ||
      versionStr.startsWith('^') ||
      versionStr.startsWith('~') ||
      versionStr.includes('x');
    if (isUnpinned) {
      unpinnedCount += 1;
    }

    const adv = KNOWN_SUPPLY_CHAIN_ADVISORIES.find((a) =>
      dep.name.toLowerCase().includes(a.pkg)
    );
    if (adv) {
      vulnerableDependencies.push({
        name: dep.name,
        version: versionStr,
        cveId: adv.cveId,
        severity: adv.severity,
        remediation: adv.note,
      });
      findings.push({
        id: `fnd_sbom_${randomUUID().slice(0, 6)}`,
        category: 'sbom_supply_chain',
        severity: adv.severity,
        cvssEstimate: severityToCvss(adv.severity),
        title: `Supply-Chain Vulnerability Signal: ${dep.name}@${versionStr} (${adv.cveId})`,
        description: `Dependency "${dep.name}" matches high-priority advisory tracking (${adv.cveId}).`,
        cveId: adv.cveId,
        mitreTechnique: 'T1195.002',
        remediation: adv.note,
        verificationHint: 'Regenerate lockfile/SBOM and confirm patched version constraint.',
        confidence: 0.9,
      });
    }
  }

  if (unpinnedCount > 0) {
    findings.push({
      id: `fnd_sbom_unpin_${randomUUID().slice(0, 6)}`,
      category: 'sbom_supply_chain',
      severity: 'medium',
      cvssEstimate: 5.3,
      title: `${unpinnedCount} Unpinned / Floating Dependency Constraint(s) in SBOM`,
      description: 'Floating version ranges (*, latest, ^, ~) increase build drift and dependency-confusion exposure.',
      mitreTechnique: 'T1195.001',
      remediation: 'Pin exact versions with cryptographic lockfiles or immutable container image SHA-256 digests.',
      verificationHint: 'Verify CI enforces locked dependency installs (e.g., npm ci) and SBOM attestation.',
      confidence: 0.95,
    });
  }

  const supplyChainRiskScore = Math.min(
    100,
    vulnerableDependencies.length * 25 + Math.min(30, unpinnedCount * 5)
  );

  return {
    summary: {
      totalDependencies: dependencies.length,
      unpinnedCount,
      vulnerableDependencies,
      supplyChainRiskScore,
    },
    findings,
  };
}

/**
 * Evaluates Cloud IAM, Kubernetes containers, CI/CD pipelines, and AI/LLM system security posture.
 */
export function analyzeCloudAndAiSecurity(text: string): {
  cloudAi: CloudAiSecurityFindings;
  findings: CyberFinding[];
} {
  const findings: CyberFinding[] = [];
  const cloudIamIssues: string[] = [];
  const containerK8sIssues: string[] = [];
  const cicdIssues: string[] = [];
  const aiModelSecurityIssues: string[] = [];

  if (/"Action"\s*:\s*"\*"|Action:\s*\*|roles\/owner|AdministratorAccess/i.test(text)) {
    const issue = 'Over-privileged Cloud IAM wildcard/admin role detected.';
    cloudIamIssues.push(issue);
    findings.push({
      id: `fnd_cloud_iam_${randomUUID().slice(0, 6)}`,
      category: 'cloud_ai_security',
      severity: 'high',
      cvssEstimate: 8.2,
      title: 'Over-Privileged Cloud IAM Policy / Wildcard Action',
      description: issue,
      cweId: 'CWE-269',
      mitreTechnique: 'T1078.004',
      remediation: 'Scope IAM policies to least-privilege actions and explicit resource ARNs.',
      verificationHint: 'Run IAM Access Analyzer / policy simulator to confirm zero wildcard permissions.',
      confidence: 0.92,
    });
  }

  if (/privileged:\s*true|hostNetwork:\s*true|hostPID:\s*true|allowPrivilegeEscalation:\s*true/i.test(text)) {
    const issue = 'Privileged Kubernetes container / host-namespace configuration detected.';
    containerK8sIssues.push(issue);
    findings.push({
      id: `fnd_k8s_${randomUUID().slice(0, 6)}`,
      category: 'cloud_ai_security',
      severity: 'critical',
      cvssEstimate: 9.0,
      title: 'Privileged Kubernetes Container / Host Namespace Exposure',
      description: issue,
      cweId: 'CWE-250',
      mitreTechnique: 'T1611',
      remediation: 'Set privileged: false, drop ALL Linux capabilities, enable Pod Security Standards (restricted).',
      verificationHint: 'Confirm Kyverno/OPA Gatekeeper rejects privileged pod specs.',
      confidence: 0.96,
    });
  }

  if (/pull_request_target|uses:\s*[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+@(?:main|master)\b/i.test(text)) {
    const issue = 'CI/CD workflow uses pull_request_target or unpinned branch ref for third-party action.';
    cicdIssues.push(issue);
    findings.push({
      id: `fnd_cicd_${randomUUID().slice(0, 6)}`,
      category: 'cloud_ai_security',
      severity: 'high',
      cvssEstimate: 7.8,
      title: 'Unsafe CI/CD Trigger or Unpinned Action Reference',
      description: issue,
      cweId: 'CWE-829',
      mitreTechnique: 'T1195',
      remediation: 'Pin GitHub Actions / CI plugins to immutable full commit SHA hashes and avoid privileged pull_request_target.',
      verificationHint: 'Audit workflow YAML files for commit-SHA pinning.',
      confidence: 0.9,
    });
  }

  if (
    /\b(?:systemPrompt\s*\+|prompt\s*=\s*.*req\.body\b|untrusted.*prompt\b|llm.*eval\(|model.*api.*key.*client\b)/i.test(text) ||
    /direct user input concatenated into LLM system prompt/i.test(text)
  ) {
    const issue = 'AI/LLM endpoint risks prompt-injection boundary crossing or client credential exposure.';
    aiModelSecurityIssues.push(issue);
    findings.push({
      id: `fnd_ai_${randomUUID().slice(0, 6)}`,
      category: 'cloud_ai_security',
      severity: 'high',
      cvssEstimate: 7.5,
      title: 'AI / LLM Prompt-Injection or Model-Endpoint Exposure Risk',
      description: issue,
      cweId: 'CWE-74',
      remediation: 'Separate untrusted external text inside explicit data tags, validate structured tool schemas, and keep API keys strictly server-side.',
      verificationHint: 'Test adversarial prompt-injection payloads against boundary sanitizer and RBAC tool gates.',
      confidence: 0.89,
    });
  }

  return {
    cloudAi: { cloudIamIssues, containerK8sIssues, cicdIssues, aiModelSecurityIssues },
    findings,
  };
}

export function evaluateZeroTrustPosture(text: string, findings: CyberFinding[]): ZeroTrustPosture {
  const lower = text.toLowerCase();
  const leastPrivilegeViolations: string[] = [];
  const secretsRotationNotes: string[] = [];

  if (/0\.0\.0\.0\/0/.test(text)) {
    leastPrivilegeViolations.push('Unrestricted ingress CIDR 0.0.0.0/0 observed.');
  }
  if (findings.some((f) => f.cweId === 'CWE-269' || f.cweId === 'CWE-250')) {
    leastPrivilegeViolations.push('Over-privileged IAM or privileged runtime capability flagged.');
  }
  if (findings.some((f) => f.cweId === 'CWE-798')) {
    secretsRotationNotes.push('Hardcoded secret literal detected: revoke immediately and migrate to KMS/Vault.');
  }

  const mfaCoverageSignal: ZeroTrustPosture['mfaCoverageSignal'] =
    /\b(mfa disabled|no mfa|without mfa|bypass mfa)\b/i.test(lower)
      ? 'gap_detected'
      : /\b(mfa|webauthn|fido2|passkey|2fa)\b/i.test(lower)
        ? 'verified'
        : 'unknown';

  const segmentationSignal: ZeroTrustPosture['segmentationSignal'] =
    /0\.0\.0\.0\/0|flat network|unsegmented/i.test(lower)
      ? 'weak_flat_network'
      : /\b(zero trust|micro-segmentation|mtls|networkpolicy)\b/i.test(lower)
        ? 'enforced'
        : 'unknown';

  let score = 85;
  if (mfaCoverageSignal === 'gap_detected') score -= 25;
  if (segmentationSignal === 'weak_flat_network') score -= 20;
  score -= Math.min(30, leastPrivilegeViolations.length * 15);
  score -= Math.min(20, secretsRotationNotes.length * 15);

  return {
    score: Math.max(10, Math.min(100, score)),
    mfaCoverageSignal,
    segmentationSignal,
    leastPrivilegeViolations,
    secretsRotationNotes,
  };
}

export function buildAttackPathGraph(
  findings: CyberFinding[],
  socAlerts: SocAlert[],
  target = 'host-environment'
): AttackPathGraph {
  const nodes: AttackPathNode[] = [];
  const edges: AttackPathEdge[] = [];
  const chokePointMitigations: string[] = [];

  const entryFinding = findings.find((f) => f.cweId === 'CWE-89' || f.category === 'social_engineering' || f.category === 'cloud_ai_security') ?? findings[0];
  const privFinding = findings.find((f) => f.cweId === 'CWE-78' || f.cweId === 'CWE-95' || f.cweId === 'CWE-269' || f.cweId === 'CWE-250') ?? socAlerts.find((a) => a.ruleId === 'SIEM-PRIVESC-02');
  const pivotAlert = socAlerts.find((a) => a.ruleId === 'SIEM-LATERAL-05' || a.ruleId === 'SIEM-AUTH-COMPROMISE-01');

  if (!entryFinding && socAlerts.length === 0) {
    return {
      nodes: [
        { id: 'crown', label: `Protected Asset (${target})`, tier: 'crown_jewel', severity: 'low' },
      ],
      edges: [],
      highestRiskPath: [`Protected Asset (${target}) — No viable attack path identified`],
      chokePointMitigations: ['Continue baseline monitoring and periodic PQC/SBOM hygiene checks.'],
    };
  }

  nodes.push({
    id: 'entry',
    label: entryFinding ? entryFinding.title.slice(0, 72) : 'External Reconnaissance / Edge Surface',
    tier: 'entry_point',
    mitreTechnique: entryFinding?.mitreTechnique ?? 'T1190',
    severity: entryFinding?.severity ?? 'medium',
  });

  if (pivotAlert) {
    nodes.push({
      id: 'pivot',
      label: pivotAlert.title.slice(0, 72),
      tier: 'pivot',
      mitreTechnique: pivotAlert.mitreTechnique,
      severity: pivotAlert.severity,
    });
    edges.push({ from: 'entry', to: 'pivot', condition: 'Initial credential or perimeter foothold exploited' });
  }

  if (privFinding) {
    const label = 'title' in privFinding ? privFinding.title.slice(0, 72) : 'Privilege Escalation Sink';
    const mitre = 'mitreTechnique' in privFinding ? privFinding.mitreTechnique : 'T1068';
    const sev = 'severity' in privFinding ? privFinding.severity : 'high';
    nodes.push({
      id: 'priv',
      label,
      tier: 'privilege',
      mitreTechnique: mitre,
      severity: sev,
    });
    edges.push({
      from: pivotAlert ? 'pivot' : 'entry',
      to: 'priv',
      condition: 'Execution sink / over-privileged role escalated',
    });
    chokePointMitigations.push(
      'Eliminate execution/privilege sink & enforce least-privilege RBAC to sever escalation path.'
    );
  }

  nodes.push({
    id: 'crown',
    label: `Critical Data & Control Plane (${target})`,
    tier: 'crown_jewel',
    severity: findings.some((f) => f.severity === 'critical') ? 'critical' : 'high',
  });
  edges.push({
    from: privFinding ? 'priv' : pivotAlert ? 'pivot' : 'entry',
    to: 'crown',
    condition: 'Unchecked path reaches core assets/secrets',
  });

  if (entryFinding) {
    chokePointMitigations.push(`Remediate entry vector: ${entryFinding.remediation}`);
  }

  return {
    nodes,
    edges,
    highestRiskPath: nodes.map((n) => n.label),
    chokePointMitigations,
  };
}

/**
 * Verifies the cryptographic hash chain across DFIR chain-of-custody records.
 */
export function verifyCustodyChain(records: ChainOfCustodyRecord[]): {
  valid: boolean;
  checkedCount: number;
  brokenIndex?: number;
} {
  if (records.length === 0) return { valid: true, checkedCount: 0 };

  // Records may be stored newest-first or chronological; sort chronologically with GENESIS tie-breaker
  const chronological = [...records].sort((a, b) => {
    const cmp = a.collectedAt.localeCompare(b.collectedAt);
    if (cmp !== 0) return cmp;
    if (a.prevRecordHash === 'GENESIS' && b.prevRecordHash !== 'GENESIS') return -1;
    if (b.prevRecordHash === 'GENESIS' && a.prevRecordHash !== 'GENESIS') return 1;
    if (b.prevRecordHash === a.recordHash) return -1;
    if (a.prevRecordHash === b.recordHash) return 1;
    return 0;
  });
  let expectedPrev = 'GENESIS';

  for (let i = 0; i < chronological.length; i++) {
    const rec = chronological[i];
    if (rec.prevRecordHash !== expectedPrev) {
      return { valid: false, checkedCount: i + 1, brokenIndex: i };
    }
    const recomputed = sha256Hex(
      `${rec.prevRecordHash}|${rec.evidenceLabel}|${rec.sha256Hash}|${rec.collectedAt}|${rec.collectedBy}|${rec.action}`
    );
    if (recomputed !== rec.recordHash) {
      return { valid: false, checkedCount: i + 1, brokenIndex: i };
    }
    expectedPrev = rec.recordHash;
  }

  return { valid: true, checkedCount: chronological.length };
}

/**
 * Engine 13 — CYBER FORTRESS X (National & Enterprise Cyber Intelligence and Defense Engine).
 * Integrates CTI/IOC correlation, expanded SOC/SIEM/NDR correlation, SBOM/supply-chain & Cloud/AI/K8s audits,
 * Zero-Trust posture, Attack-Path graph analysis, SOAR approval-gated playbooks, Purple-Team gap mapping,
 * SAST & Cryptographic/PQC audits, DFIR SHA-256 chain of custody, custom YARA static triage, and Emergency Stop governance.
 */
export class CyberModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'cyber';
  readonly name = 'Cyber Fortress X';
  readonly description =
    'Enterprise & national-grade cyber defense: CTI, SIEM/EDR correlation, SBOM & Cloud/AI security, Attack Paths, SOAR playbooks, SAST/PQC, YARA, DFIR custody, and Emergency Stop.';
  readonly version = '2.0.0';
  enabled = true;

  private readonly store: CyberStore;
  private runtime?: BrainRuntime;
  private assessmentsRun = 0;
  private emergencyStop = false;
  private emergencyStopReason?: string;
  private emergencyStopUpdatedAt?: string;
  private emergencyStopUpdatedBy?: string;
  private readonly maxAssessmentsPerMinute = 60;
  private assessmentTimestamps: number[] = [];

  constructor(options: { store?: CyberStore } = {}) {
    this.store = options.store ?? new InMemoryCyberStore();
    const persistedGov = this.store.getGovernanceState?.();
    if (persistedGov) {
      this.emergencyStop = Boolean(persistedGov.emergencyStop);
      this.emergencyStopReason = persistedGov.emergencyStopReason;
      this.emergencyStopUpdatedAt = persistedGov.emergencyStopUpdatedAt;
      this.emergencyStopUpdatedBy = persistedGov.emergencyStopUpdatedBy;
    }
  }

  init(runtime: BrainRuntime): void {
    this.runtime = runtime;
  }

  getGovernanceState(): CyberGovernanceState {
    const now = Date.now();
    this.assessmentTimestamps = this.assessmentTimestamps.filter((t) => now - t < 60_000);
    return {
      emergencyStop: this.emergencyStop,
      emergencyStopReason: this.emergencyStopReason,
      emergencyStopUpdatedAt: this.emergencyStopUpdatedAt,
      emergencyStopUpdatedBy: this.emergencyStopUpdatedBy,
      maxAssessmentsPerMinute: this.maxAssessmentsPerMinute,
      recentAssessmentsInWindow: this.assessmentTimestamps.length,
      liveConnectorMode: 'local_verified_analyzers_only',
      externalConnectors: [
        { name: 'External SIEM / Splunk / Elastic Adapter', kind: 'siem', status: 'adapter_required' },
        { name: 'External EDR / Host Isolation Agent', kind: 'edr', status: 'adapter_required' },
        { name: 'Air-Gapped Dynamic Malware Sandbox VM', kind: 'sandbox', status: 'adapter_required' },
        { name: 'Hardware KMS / Vault Rotation API', kind: 'vault', status: 'adapter_required' },
      ],
    };
  }

  setEmergencyStop(enabled: boolean, reason = 'Operator safety stop triggered', actor = 'admin'): CyberGovernanceState {
    this.emergencyStop = enabled;
    this.emergencyStopReason = enabled ? reason : undefined;
    this.emergencyStopUpdatedAt = new Date().toISOString();
    this.emergencyStopUpdatedBy = actor;
    this.store.saveGovernanceState?.({
      emergencyStop: this.emergencyStop,
      emergencyStopReason: this.emergencyStopReason,
      emergencyStopUpdatedAt: this.emergencyStopUpdatedAt,
      emergencyStopUpdatedBy: this.emergencyStopUpdatedBy,
    });
    this.runtime?.logAudit({
      event: enabled ? 'cyber:emergency_stop_engaged' : 'cyber:emergency_stop_cleared',
      actor,
      role: 'admin',
      detail: enabled ? `Emergency Stop ENGAGED: ${reason}` : `Emergency Stop cleared by ${actor}.`,
      severity: 'security',
    });
    return this.getGovernanceState();
  }

  listYaraRules(): YaraRuleSpec[] {
    return this.store.listYaraRules?.() ?? [];
  }

  registerYaraRule(input: {
    name: string;
    description: string;
    patterns: string[];
    severity?: CyberSeverity;
    minMatches?: number;
  }): YaraRuleSpec {
    const rule: YaraRuleSpec = {
      id: `yara_${randomUUID().slice(0, 8)}`,
      name: input.name.trim(),
      description: input.description.trim(),
      severity: input.severity ?? 'high',
      patterns: input.patterns.filter((p) => p.trim().length > 0),
      minMatches: Math.max(1, input.minMatches ?? 1),
      createdAt: new Date().toISOString(),
    };
    const existing = this.listYaraRules();
    existing.unshift(rule);
    this.store.saveYaraRules?.(existing.slice(0, 100));
    return rule;
  }

  listIocs(): IocIndicator[] {
    return this.store.listIocs();
  }

  registerIoc(input: {
    kind: IocKind;
    value: string;
    threatActor?: string;
    mitreTechniques?: string[];
    severity?: CyberSeverity;
    confidence?: number;
    tlp?: IocIndicator['tlp'];
    source?: string;
    verified?: boolean;
  }): IocIndicator {
    const now = new Date().toISOString();
    const normalizedValue = input.kind === 'cve' ? input.value.trim().toUpperCase() : input.value.trim();
    const existing = this.store.listIocs();
    const found = existing.find(
      (i) => i.kind === input.kind && i.value.toLowerCase() === normalizedValue.toLowerCase()
    );
    if (found) {
      found.lastSeen = now;
      if (input.threatActor) found.threatActor = input.threatActor;
      if (input.verified !== undefined) found.verified = input.verified;
      this.store.saveIocs(existing);
      return found;
    }

    const record: IocIndicator = {
      id: `ioc_${randomUUID().slice(0, 8)}`,
      kind: input.kind,
      value: normalizedValue,
      threatActor: input.threatActor?.trim() || undefined,
      mitreTechniques: input.mitreTechniques ?? [],
      severity: input.severity ?? 'high',
      confidence: typeof input.confidence === 'number' ? Math.min(1, Math.max(0.1, input.confidence)) : 0.85,
      tlp: input.tlp ?? 'AMBER',
      source: input.source?.trim() || 'host-cti-feed',
      verified: input.verified ?? false,
      firstSeen: now,
      lastSeen: now,
    };
    existing.unshift(record);
    this.store.saveIocs(existing.slice(0, 500));
    this.runtime?.logAudit({
      event: 'cyber:ioc_registered',
      actor: 'host',
      role: 'operator',
      detail: `Registered ${record.kind.toUpperCase()} IOC "${record.value}" (severity=${record.severity}, TLP:${record.tlp}).`,
      severity: 'info',
    });
    return record;
  }

  listScopes(): AuthorizedScope[] {
    return this.store.listScopes();
  }

  registerAuthorizedScope(input: {
    target: string;
    environment?: AuthorizedScope['environment'];
    sector?: CyberSector;
    authorizedBy: string;
    allowIntrusive?: boolean;
    ticketRef: string;
    notes?: string;
    expiresAt?: string;
  }): AuthorizedScope {
    const sector: CyberSector =
      input.sector && VALID_CYBER_SECTORS.has(input.sector) ? input.sector : 'enterprise';
    const allowIntrusive = NON_DISRUPTIVE_SECTORS.has(sector) ? false : Boolean(input.allowIntrusive);
    const scope: AuthorizedScope = {
      id: `scp_${randomUUID().slice(0, 8)}`,
      target: input.target.trim(),
      environment: input.environment ?? 'staging',
      sector,
      authorizedBy: input.authorizedBy.trim(),
      allowIntrusive,
      ticketRef: input.ticketRef.trim(),
      notes: input.notes?.trim() || undefined,
      createdAt: new Date().toISOString(),
      expiresAt: input.expiresAt,
    };
    const scopes = this.store.listScopes();
    scopes.unshift(scope);
    this.store.saveScopes(scopes.slice(0, 200));

    this.runtime?.logAudit({
      event: 'cyber:scope_registered',
      actor: scope.authorizedBy,
      role: 'admin',
      detail: `Registered authorized scope for "${scope.target}" (${scope.sector} / ${scope.environment}, allowIntrusive=${scope.allowIntrusive}, ticket=${scope.ticketRef}).`,
      severity: 'security',
    });
    return scope;
  }

  listCustodyRecords(): ChainOfCustodyRecord[] {
    return this.store.listCustody();
  }

  verifyCustodyLedger(): { valid: boolean; checkedCount: number; brokenIndex?: number } {
    return verifyCustodyChain(this.store.listCustody());
  }

  listReports(limit = 30): CyberAssessmentReport[] {
    return this.store.listReports().slice(0, limit);
  }

  appendCustodyRecord(input: {
    evidenceLabel: string;
    payloadTextOrHash: string;
    isAlreadySha256?: boolean;
    collectedBy: string;
    action?: ChainOfCustodyRecord['action'];
    notes?: string;
  }): ChainOfCustodyRecord {
    const custody = this.store.listCustody();
    const chronological = [...custody].sort((a, b) => a.collectedAt.localeCompare(b.collectedAt));
    const prevRecord = chronological.length > 0 ? chronological[chronological.length - 1] : undefined;
    const prevRecordHash = prevRecord ? prevRecord.recordHash : 'GENESIS';

    const sha256Hash = input.isAlreadySha256
      ? input.payloadTextOrHash
      : sha256Hex(input.payloadTextOrHash);
    const prevMs = prevRecord ? Date.parse(prevRecord.collectedAt) : NaN;
    const nowMs = Date.now();
    const collectedAt = new Date(
      Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs
    ).toISOString();
    const action = input.action ?? 'acquired';
    const recordHash = sha256Hex(
      `${prevRecordHash}|${input.evidenceLabel}|${sha256Hash}|${collectedAt}|${input.collectedBy}|${action}`
    );

    const record: ChainOfCustodyRecord = {
      id: `coc_${randomUUID().slice(0, 8)}`,
      evidenceLabel: input.evidenceLabel,
      sha256Hash,
      prevRecordHash,
      recordHash,
      collectedBy: input.collectedBy,
      collectedAt,
      action,
      notes: input.notes ?? 'Evidence hashed and anchored into GENESIS DFIR chain of custody.',
    };
    custody.unshift(record);
    this.store.saveCustody(custody.slice(0, 500));

    this.runtime?.logAudit({
      event: 'cyber:custody_recorded',
      actor: input.collectedBy,
      role: 'developer',
      detail: `DFIR chain-of-custody entry ${record.id} for "${input.evidenceLabel}" (sha256=${sha256Hash.slice(0, 12)}...).`,
      severity: 'info',
    });
    return record;
  }

  reconstructForensicTimeline(input: {
    logs?: string[];
    socEvents?: SocEvent[];
    evidenceLabel?: string;
    collectedBy?: string;
  }): { timeline: ForensicTimelineEntry[]; custodyRecord: ChainOfCustodyRecord } {
    const entries: ForensicTimelineEntry[] = [];

    for (const rawLine of input.logs ?? []) {
      const line = rawLine.trim();
      if (!line) continue;
      const tsMatch = line.match(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/);
      const timestamp = tsMatch ? tsMatch[0].replace(' ', 'T') : new Date().toISOString();
      const lower = line.toLowerCase();
      const significance: CyberSeverity =
        /root|sudo|privilege|exfiltrat|ransom|malware|c2|unauthorized|critical/.test(lower)
          ? 'critical'
          : /fail|denied|error|inject|scan|alert/.test(lower)
            ? 'high'
            : 'info';

      entries.push({
        timestamp,
        source: 'raw_log',
        event: redactSensitiveSecrets(line).redacted,
        significance,
        sha256Digest: sha256Hex(line),
      });
    }

    for (const evt of input.socEvents ?? []) {
      entries.push({
        timestamp: evt.timestamp || new Date().toISOString(),
        source: evt.host ?? evt.sourceIp ?? 'soc_telemetry',
        actor: evt.user,
        event: `${evt.eventType} (${evt.outcome ?? 'observed'}): ${evt.detail ?? ''}`.trim(),
        significance: evt.severity ?? (evt.outcome === 'failure' ? 'medium' : 'info'),
        sha256Digest: sha256Hex(JSON.stringify(evt)),
      });
    }

    entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    const bundleDigest = sha256Hex(JSON.stringify(entries));
    const custodyRecord = this.appendCustodyRecord({
      evidenceLabel: input.evidenceLabel ?? `DFIR Timeline (${entries.length} entries)`,
      payloadTextOrHash: bundleDigest,
      isAlreadySha256: true,
      collectedBy: input.collectedBy ?? 'genesis-dfir',
      action: 'analyzed',
      notes: `Reconstructed ${entries.length} chronological forensic timeline entries.`,
    });

    return { timeline: entries, custodyRecord };
  }

  generateSoarPlaybooks(
    findings: CyberFinding[],
    socAlerts: SocAlert[],
    options: { taskId?: string; actor?: string } = {}
  ): SoarPlaybookAction[] {
    const playbooks: SoarPlaybookAction[] = [];

    const criticalSoc = socAlerts.find((a) => a.severity === 'critical' && !a.isBehavioralIndicatorOnly);
    if (criticalSoc) {
      const args = {
        ruleId: criticalSoc.ruleId,
        entities: criticalSoc.affectedEntities,
        action: 'isolate_host_and_block_ioc',
      };
      let approvalId: string | undefined;
      if (!this.emergencyStop && this.runtime && options.taskId) {
        const req = this.runtime.requestActionApproval({
          taskId: options.taskId,
          toolName: 'cyber_soar_containment',
          args,
          reason: `SOC containment for ${criticalSoc.ruleId}: ${criticalSoc.title}`,
          requestedBy: options.actor ?? 'cyber-fortress-x',
        });
        approvalId = req.id;
      }

      playbooks.push({
        id: `soar_${randomUUID().slice(0, 8)}`,
        playbookName: 'SOC Critical Containment Playbook',
        triggerFindingTitle: criticalSoc.title,
        actionType: 'isolate_host_edr',
        requiresHumanApproval: true,
        approvalId,
        status: this.emergencyStop ? 'blocked_emergency_stop' : 'staged_pending_approval',
        steps: [
          ...criticalSoc.containmentSteps,
          'Acquire DFIR custody digest prior to host quarantine.',
        ],
        verificationCheck: 'Verify affected entity telemetry stops beaconing and active session tokens invalidate.',
      });
    }

    const secretFinding = findings.find((f) => f.cweId === 'CWE-798');
    if (secretFinding) {
      playbooks.push({
        id: `soar_${randomUUID().slice(0, 8)}`,
        playbookName: 'Credential Exposure Rotation Playbook',
        triggerFindingTitle: secretFinding.title,
        actionType: 'rotate_credentials',
        requiresHumanApproval: true,
        status: this.emergencyStop ? 'blocked_emergency_stop' : 'staged_pending_approval',
        steps: [
          'Revoke exposed secret in provider / KMS.',
          'Issue replacement secret via Secrets Vault adapter and scrub repository history.',
        ],
        verificationCheck: 'Confirm old credential returns 401/403 and static scan passes cleanly.',
      });
    }

    if (findings.length > 0 && playbooks.length === 0) {
      playbooks.push({
        id: `soar_${randomUUID().slice(0, 8)}`,
        playbookName: 'Defensive Enrichment & Remediation Verification',
        triggerFindingTitle: findings[0].title,
        actionType: 'apply_patch',
        requiresHumanApproval: false,
        status: this.emergencyStop ? 'blocked_emergency_stop' : 'ready_passive',
        steps: [
          findings[0].remediation,
          'Re-run SAST / SBOM / Cloud posture audit after patch.',
        ],
        verificationCheck: findings[0].verificationHint,
      });
    }

    return playbooks;
  }

  runPurpleTeamExercise(input: {
    target: string;
    sector?: CyberSector;
    socEvents?: SocEvent[];
  }): PurpleTeamExerciseResult {
    const sector: CyberSector =
      input.sector && VALID_CYBER_SECTORS.has(input.sector) ? input.sector : 'enterprise';
    const alerts = correlateSocEvents(input.socEvents ?? [], this.store.listIocs());
    const detectedMitre = new Set(alerts.map((a) => a.mitreTechnique));

    const exerciseTechniques = [
      { mitreTechnique: 'T1110', name: 'Brute Force / Password Spraying', expectedTelemetry: 'auth_failure burst >= 5' },
      { mitreTechnique: 'T1068', name: 'Privilege Escalation Execution', expectedTelemetry: 'privilege_escalation event' },
      { mitreTechnique: 'T1071', name: 'C2 Application Layer Outbound', expectedTelemetry: 'network_outbound matching CTI IOC' },
      { mitreTechnique: 'T1021', name: 'Remote Services Lateral Movement', expectedTelemetry: 'SMB/RDP/SSH pivot telemetry' },
      { mitreTechnique: 'T1041', name: 'Data Egress / Exfiltration Spike', expectedTelemetry: 'data_egress >= 50MB' },
    ];

    const simulatedTechniques = exerciseTechniques.map((t) => {
      const detected = detectedMitre.has(t.mitreTechnique);
      return {
        ...t,
        detectedBySoc: detected,
        coverageGapNote: detected ? undefined : `No correlated alert observed for ${t.mitreTechnique}; verify sensor forwarding (${t.expectedTelemetry}).`,
      };
    });

    const detectedCount = simulatedTechniques.filter((t) => t.detectedBySoc).length;
    const detectionCoveragePct = Math.round((detectedCount / simulatedTechniques.length) * 100);

    const scopes = this.store.listScopes();
    const matched = scopes.find((s) => s.target.toLowerCase() === input.target.trim().toLowerCase());
    const scopeStatus: CyberAssessmentReport['scopeStatus'] = !matched
      ? 'scope_authorization_required'
      : NON_DISRUPTIVE_SECTORS.has(sector)
        ? 'non_disruptive_enforced'
        : 'authorized_passive';

    return {
      id: `ptx_${randomUUID().slice(0, 8)}`,
      target: input.target.trim(),
      sector,
      executedAt: new Date().toISOString(),
      scopeStatus,
      simulatedTechniques,
      detectionCoveragePct,
      recommendations: simulatedTechniques
        .filter((t) => !t.detectedBySoc)
        .map((t) => `Close detection gap on ${t.mitreTechnique} (${t.name}): ensure ${t.expectedTelemetry} ships to SIEM.`),
    };
  }

  runAssessment(input: {
    text?: string;
    code?: string;
    target?: string;
    sector?: CyberSector;
    requestIntrusive?: boolean;
    permissionsGranted?: Set<string>;
    socEvents?: SocEvent[];
    forensicLogs?: string[];
    dependencies?: SbomDependencyInput[];
    attachments?: MultimodalAttachment[];
    actor?: string;
    taskId?: string;
    persistReport?: boolean;
  }): CyberAssessmentReport {
    const now = Date.now();
    this.assessmentTimestamps = this.assessmentTimestamps.filter((t) => now - t < 60_000);
    if (this.assessmentTimestamps.length >= this.maxAssessmentsPerMinute) {
      throw new Error('Cyber governance rate limit exceeded (60 assessments/minute).');
    }
    this.assessmentTimestamps.push(now);

    const sector: CyberSector =
      input.sector && VALID_CYBER_SECTORS.has(input.sector) ? input.sector : 'enterprise';
    const nonDisruptiveOnly =
      this.emergencyStop || NON_DISRUPTIVE_SECTORS.has(sector) || !input.requestIntrusive;
    const target = input.target?.trim() || undefined;
    const perms = input.permissionsGranted ?? new Set(['cyber:read']);

    const findings: CyberFinding[] = [];

    // 1. Scope & Authorization Verification
    let scopeStatus: CyberAssessmentReport['scopeStatus'] = 'defensive_local_only';
    if (target) {
      const scopes = this.store.listScopes();
      const matchedScope = scopes.find((s) => {
        if (s.target.toLowerCase() !== target.toLowerCase()) return false;
        if (s.expiresAt && Date.parse(s.expiresAt) < Date.now()) return false;
        return true;
      });

      if (!matchedScope) {
        scopeStatus = 'scope_authorization_required';
        findings.push({
          id: `fnd_scope_${randomUUID().slice(0, 6)}`,
          category: 'pentest_scope',
          severity: 'high',
          cvssEstimate: 0,
          title: `Unverified Target Scope: "${target}"`,
          description: `Active or external target "${target}" has no registered AuthorizedScope record. Intrusive actions are blocked; defensive local analysis only.`,
          remediation: 'Register an authorized scope record with ticket reference and approver before conducting external assessments.',
          verificationHint: 'Confirm target ownership/written authorization is recorded in Authorized Scopes.',
          confidence: 1.0,
        });
      } else if (this.emergencyStop || (NON_DISRUPTIVE_SECTORS.has(sector) && input.requestIntrusive)) {
        scopeStatus = 'non_disruptive_enforced';
        findings.push({
          id: `fnd_nondisrupt_${randomUUID().slice(0, 6)}`,
          category: 'infra_posture',
          severity: 'info',
          cvssEstimate: 0,
          title: this.emergencyStop
            ? 'Cyber Emergency Stop Active — Non-Disruptive Mode Enforced'
            : `Non-Disruptive Mode Enforced for "${SECTOR_PROFILES[sector].label}"`,
          description: this.emergencyStop
            ? `Emergency stop engaged (${this.emergencyStopReason ?? 'safety policy'}); automated/intrusive actions are suspended.`
            : `Sensitive sector (${sector}) restricts assessments to passive telemetry, configuration review, and defensive modeling.`,
          remediation: 'Use passive network taps, configuration snapshots, and staging replicas instead of live intrusive testing.',
          verificationHint: 'Verify passive mode telemetry flags remain active.',
          confidence: 1.0,
        });
      } else if (
        input.requestIntrusive &&
        matchedScope.allowIntrusive &&
        (perms.has('*') || (perms.has('cyber:authorized_test') && perms.has('approval:grant')))
      ) {
        scopeStatus = 'authorized_intrusive_approved';
      } else if (input.requestIntrusive) {
        scopeStatus = 'authorized_passive';
        findings.push({
          id: `fnd_perm_intrusive_${randomUUID().slice(0, 6)}`,
          category: 'pentest_scope',
          severity: 'medium',
          cvssEstimate: 0,
          title: 'Intrusive Assessment Downgraded to Passive Review',
          description: 'Scope exists, but explicit approval ("approval:grant") + allowIntrusive lab/staging flag required for active validation.',
          remediation: 'Obtain explicit admin approval and verify target is an isolated lab/staging environment.',
          verificationHint: 'Check ApprovalManager & AuthorizedScope.allowIntrusive.',
          confidence: 1.0,
        });
      } else {
        scopeStatus = 'authorized_passive';
      }
    } else if (NON_DISRUPTIVE_SECTORS.has(sector) || this.emergencyStop) {
      scopeStatus = 'non_disruptive_enforced';
    }

    // 2. SAST & Cryptography / PQC Audit across submitted code + text attachments
    const combinedCodeAndText = [
      input.code ?? '',
      input.text ?? '',
      ...(input.attachments ?? []).map((a) => a.text ?? ''),
    ]
      .filter(Boolean)
      .join('\n\n');

    if (input.code) {
      findings.push(...analyzeCodeSast(input.code, 'payload.code'));
    }
    for (const att of input.attachments ?? []) {
      if (att.text) {
        findings.push(...analyzeCodeSast(att.text, att.name));
      }
    }
    const cryptoAuditRes = auditCryptography(combinedCodeAndText, input.code ? 'payload.code' : 'task_context');
    findings.push(...cryptoAuditRes.findings);

    // 2b. Cloud, Kubernetes, CI/CD & AI/LLM Security Checks
    const cloudAiRes = analyzeCloudAndAiSecurity(combinedCodeAndText);
    findings.push(...cloudAiRes.findings);

    // 2c. SBOM / Supply-Chain Dependencies Inspection
    let sbomSummary: SbomAnalysisSummary | undefined;
    if (input.dependencies && input.dependencies.length > 0) {
      const sbomRes = analyzeSbomAndSupplyChain(input.dependencies);
      sbomSummary = sbomRes.summary;
      findings.push(...sbomRes.findings);
    }

    // 3. National Cyber Threat Intelligence & IOC Extraction / Correlation
    const iocRes = extractAndCorrelateIocs(combinedCodeAndText, this.store.listIocs());
    findings.push(...iocRes.findings);

    // 4. SOC / SIEM / Behavioral Telemetry Correlation + False-Positive Deduplication
    const socAlerts = correlateSocEvents(input.socEvents ?? [], this.store.listIocs());
    const falsePositiveSuppressedCount = socAlerts.reduce(
      (sum, a) => sum + (a.suppressedDuplicates ?? 0),
      0
    );
    for (const alert of socAlerts) {
      findings.push({
        id: `fnd_soc_${randomUUID().slice(0, 6)}`,
        category: 'soc_siem',
        severity: alert.severity,
        cvssEstimate: severityToCvss(alert.severity),
        title: alert.title,
        description: alert.summary,
        mitreTechnique: alert.mitreTechnique,
        remediation: alert.containmentSteps.join(' '),
        verificationHint: 'Confirm correlated alert condition clears across subsequent telemetry windows.',
        confidence: alert.confidenceScore ?? 0.9,
      });
    }

    // 5. Non-Executing Static Malware & Binary Inspection (built-in + custom YARA rules)
    const malwareStaticReports: MalwareStaticReport[] = [];
    const customYara = this.listYaraRules();
    for (const att of input.attachments ?? []) {
      if (att.dataBase64 || /\.(exe|dll|elf|bin|so|sh|ps1|bat|pdf|jar|zip)$/i.test(att.name)) {
        const rep = inspectMalwareArtifactStatic(att, customYara);
        malwareStaticReports.push(rep);
        if (rep.suspiciousIndicators.length > 0 || rep.likelyPacked) {
          findings.push({
            id: `fnd_mal_${randomUUID().slice(0, 6)}`,
            category: 'malware_static',
            severity: rep.suspiciousIndicators.length >= 2 ? 'high' : 'medium',
            cvssEstimate: rep.suspiciousIndicators.length >= 2 ? 7.6 : 5.5,
            title: `Static Malware Triage Flagged Indicators in "${rep.fileName}"`,
            description: `SHA-256 ${rep.sha256.slice(0, 16)}... · Entropy ${rep.shannonEntropy} · ${rep.suspiciousIndicators.join('; ')}.`,
            location: rep.fileName,
            mitreTechnique: 'T1027',
            remediation: 'Quarantine artifact and inspect inside an air-gapped dynamic detonation sandbox before executing.',
            verificationHint: `Verify SHA-256 ${rep.sha256} is blocked in EDR hash policies.`,
            confidence: 0.88,
          });
        }
      }
    }

    // 6. DFIR Forensic Timeline & SHA-256 Chain of Custody
    let forensicTimeline: ForensicTimelineEntry[] = [];
    let custodyRecord: ChainOfCustodyRecord | undefined;
    if ((input.forensicLogs && input.forensicLogs.length > 0) || (input.socEvents && input.socEvents.length > 0)) {
      const dfir = this.reconstructForensicTimeline({
        logs: input.forensicLogs,
        socEvents: input.socEvents,
        evidenceLabel: target ? `Assessment:${target}` : `CyberAssessment:${sector}`,
        collectedBy: input.actor ?? 'genesis-cyber',
      });
      forensicTimeline = dfir.timeline;
      custodyRecord = dfir.custodyRecord;
    }

    // 7. Zero-Trust Posture, Attack Path Graph & SOAR Playbooks
    const zeroTrustPosture = evaluateZeroTrustPosture(combinedCodeAndText, findings);
    const attackPathGraph = buildAttackPathGraph(findings, socAlerts, target ?? sector);
    const soarPlaybooks = this.generateSoarPlaybooks(findings, socAlerts, {
      taskId: input.taskId,
      actor: input.actor,
    });

    const sectorProfile = SECTOR_PROFILES[sector];
    findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));

    const rawRiskPoints = findings.reduce((sum, f) => {
      switch (f.severity) {
        case 'critical':
          return sum + 28;
        case 'high':
          return sum + 16;
        case 'medium':
          return sum + 8;
        case 'low':
          return sum + 3;
        default:
          return sum;
      }
    }, 0);
    const overallRiskScore = Math.min(
      100,
      Math.round(rawRiskPoints * sectorProfile.priorityWeight)
    );
    const riskLevel: CyberAssessmentReport['riskLevel'] =
      overallRiskScore >= 70 || findings.some((f) => f.severity === 'critical')
        ? 'critical'
        : overallRiskScore >= 40 || findings.some((f) => f.severity === 'high')
          ? 'high'
          : overallRiskScore >= 15
            ? 'medium'
            : 'low';

    const remediationRoadmap = findings
      .filter((f) => f.severity !== 'info')
      .slice(0, 6)
      .map((f, idx) => ({
        priority: idx + 1,
        title: `${f.title} (${f.severity.toUpperCase()})`,
        effort: (f.severity === 'critical'
          ? 'immediate'
          : f.severity === 'high'
            ? 'short_term'
            : 'strategic') as 'immediate' | 'short_term' | 'strategic',
        verificationStep: f.verificationHint,
      }));

    if (remediationRoadmap.length === 0) {
      remediationRoadmap.push({
        priority: 1,
        title: `Maintain baseline controls for ${sectorProfile.label}`,
        effort: 'strategic',
        verificationStep: sectorProfile.baselineControls.join('; '),
      });
    }

    const report: CyberAssessmentReport = {
      id: `cyb_${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
      sector,
      nonDisruptiveOnly,
      target,
      scopeStatus,
      overallRiskScore,
      riskLevel,
      findings,
      iocsExtracted: iocRes.extracted,
      socAlerts,
      falsePositiveSuppressedCount,
      malwareStaticReports,
      cryptoAudit: cryptoAuditRes.summary,
      sbomSummary,
      cloudAiFindings: cloudAiRes.cloudAi,
      zeroTrustPosture,
      attackPathGraph,
      soarPlaybooks,
      forensicTimeline,
      custodyRecord,
      remediationRoadmap,
      governanceNotice: `CYBER FORTRESS X · Mode: ${nonDisruptiveOnly ? 'Non-Disruptive Defensive' : 'Authorized Intrusive Approved'} · EmergencyStop=${this.emergencyStop} · Sector: ${sectorProfile.label}.`,
      certificationDisclaimer:
        'Assessment results reflect technical analysis of supplied artifacts only and do not imply government certification or formal operational readiness without independent review and formal authorization.',
    };

    if (input.persistReport !== false) {
      const reports = this.store.listReports();
      reports.unshift(report);
      this.store.saveReports(reports.slice(0, 50));
    }

    this.assessmentsRun += 1;
    this.runtime?.logAudit({
      event: 'cyber:assessment_completed',
      actor: input.actor ?? 'genesis-cyber',
      role: 'developer',
      detail: `Cyber Fortress X ${report.id} (${sector}, risk=${riskLevel}:${overallRiskScore}, findings=${findings.length}, scope=${scopeStatus}).`,
      severity: riskLevel === 'critical' || riskLevel === 'high' ? 'warning' : 'info',
    });

    return report;
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const { task, permissionsGranted } = context;
    const payload = task.payload ?? {};

    const rawSector = typeof payload.sector === 'string' ? (payload.sector as CyberSector) : undefined;
    const inferredSector: CyberSector =
      rawSector && VALID_CYBER_SECTORS.has(rawSector)
        ? rawSector
        : /\b(ics|scada|plc|ot)\b/i.test(task.intent)
          ? 'ics_ot'
          : /\b(hospital|healthcare|clinical|hipaa)\b/i.test(task.intent)
            ? 'healthcare'
            : /\b(bank|swift|financial|payment|pci)\b/i.test(task.intent)
              ? 'banking_finance'
              : /\b(grid|substation|utility|energy|power plant)\b/i.test(task.intent)
                ? 'energy_utilities'
                : /\b(telecom|5g|bgp|carrier)\b/i.test(task.intent)
                  ? 'telecom'
                  : /\b(gov|government|federal|classified|ministry|national)\b/i.test(task.intent)
                    ? 'government'
                    : /\b(kubernetes|aws|gcp|azure|cloud)\b/i.test(task.intent)
                      ? 'cloud'
                      : 'enterprise';

    const target =
      typeof payload.target === 'string' && payload.target.trim()
        ? payload.target.trim()
        : undefined;
    const code = typeof payload.code === 'string' ? payload.code : undefined;
    const requestIntrusive = Boolean(payload.requestIntrusive || /\bpenetration test|pentest|active scan\b/i.test(task.intent));
    const socEvents = Array.isArray(payload.socEvents)
      ? (payload.socEvents.filter((e): e is SocEvent => Boolean(e && typeof e === 'object')) as SocEvent[])
      : undefined;
    const forensicLogs = Array.isArray(payload.forensicLogs)
      ? payload.forensicLogs.filter((l): l is string => typeof l === 'string')
      : undefined;
    const dependencies = Array.isArray(payload.dependencies)
      ? (payload.dependencies.filter(
          (d): d is SbomDependencyInput =>
            Boolean(d && typeof d === 'object' && typeof (d as { name?: unknown }).name === 'string')
        ) as SbomDependencyInput[])
      : undefined;

    const report = this.runAssessment({
      text: task.intent,
      code,
      target,
      sector: inferredSector,
      requestIntrusive,
      permissionsGranted,
      socEvents,
      forensicLogs,
      dependencies,
      attachments: task.attachments,
      actor: task.context?.userId ?? 'brain-pipeline',
      taskId: task.id,
      persistReport: true,
    });

    // Bridge with Human Behavior & Social Intelligence outputs
    if (context.humanSocial) {
      if (context.humanSocial.socialEngineeringRiskSignals.length > 0) {
        report.findings.unshift({
          id: `fnd_soceng_${randomUUID().slice(0, 6)}`,
          category: 'social_engineering',
          severity: 'high',
          cvssEstimate: 7.4,
          title: 'Human Social-Engineering / Pretexting Signal Correlated',
          description: context.humanSocial.socialEngineeringRiskSignals.join(' '),
          mitreTechnique: 'T1566',
          remediation: 'Require out-of-band human verification and issue user-friendly security awareness guidance.',
          verificationHint: 'Confirm request authenticity through verified secondary channel.',
          confidence: 0.87,
        });
      }
      if (context.humanSocial.cyberIncidentCommsGuidance) {
        report.humanIncidentBrief = `[${context.humanSocial.cyberIncidentCommsGuidance.audience}] ${context.humanSocial.cyberIncidentCommsGuidance.recommendedFraming} Summary: Risk=${report.riskLevel.toUpperCase()} (${report.overallRiskScore}/100), ${report.findings.length} finding(s), PQC=${report.cryptoAudit.pqcReadinessScore}/100.`;
      }
    }

    context.cyberAssessment = report;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary: `Cyber Fortress X "${report.sector}" (${report.scopeStatus}) — Risk ${report.riskLevel.toUpperCase()} (${report.overallRiskScore}/100), ${report.findings.length} finding(s), ${report.socAlerts.length} SOC alert(s), ZeroTrust ${report.zeroTrustPosture?.score ?? 85}%, PQC ${report.cryptoAudit.pqcReadinessScore}%.`,
      data: { ...report },
      durationMs: Date.now() - start,
      confidence: 0.93,
    };
  }

  getState(): Record<string, unknown> {
    return {
      assessmentsRun: this.assessmentsRun,
      iocCount: this.store.listIocs().length,
      authorizedScopesCount: this.store.listScopes().length,
      custodyRecordsCount: this.store.listCustody().length,
      yaraRulesCount: this.listYaraRules().length,
      emergencyStop: this.emergencyStop,
    };
  }

  reset(): void {
    this.assessmentsRun = 0;
  }
}
