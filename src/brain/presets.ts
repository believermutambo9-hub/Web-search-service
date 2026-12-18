import path from 'node:path';
import { BrainController } from './controller.ts';
import { GenesisHostAdapter } from './hostAdapter.ts';
import { createAssistantActionTools } from './integrations.ts';
import { HybridLLMProvider } from './llm/localProvider.ts';
import { ActionModule } from './modules/action.ts';
import { CyberModule } from './modules/cyber.ts';
import { DecisionModule } from './modules/decision.ts';
import { EvolutionModule } from './modules/evolution.ts';
import { HumanSocialModule } from './modules/humanSocial.ts';
import { IntelligenceModule } from './modules/intelligence.ts';
import { LearningModule } from './modules/learning.ts';
import { MemoryModule } from './modules/memory.ts';
import { MultimodalModule } from './modules/multimodal.ts';
import { PhoenixRecoveryModule } from './modules/phoenixRecovery.ts';
import { PredictionModule } from './modules/prediction.ts';
import { ReasoningModule } from './modules/reasoning.ts';
import { ResearchModule } from './modules/research.ts';
import { SecurityModule } from './modules/securityModule.ts';
import { VerificationModule } from './modules/verificationModule.ts';
import { ApprovalManager, AuditLogger } from './security.ts';
import {
  JsonFileCyberStore,
  JsonFileEvolutionStore,
  JsonFileForecastStore,
  JsonFileHumanProfileStore,
  JsonFileLearningStore,
  JsonFileMemoryStore,
  JsonFileRecoveryStore,
} from './stores/jsonStores.ts';
import type { BrainModel, LLMProvider, ThinkingMode } from './types.ts';

export interface DefaultBrainOptions {
  apiKey?: string;
  llm?: LLMProvider;
  defaultModel?: BrainModel;
  defaultThinkingMode?: ThinkingMode;
  dataDir?: string;
}

/**
 * Factory creating a complete 14-engine BrainController wired with persistent
 * or in-memory stores for Memory, Human Behavior & Social Intelligence, Cyber Fortress X,
 * GENESIS Oracle Forecasts, Evolution, Adaptive Learning, Approval requests, and Security Audit logs.
 */
export function createDefaultBrain(options: DefaultBrainOptions = {}): BrainController {
  const defaultModel = options.defaultModel ?? 'gemini-4-hydrogen';
  const defaultThinkingMode = options.defaultThinkingMode ?? 'xhigh';

  const llm =
    options.llm ??
    new HybridLLMProvider({
      geminiApiKey: options.apiKey,
      defaultModel,
    });

  const memoryStore = options.dataDir
    ? new JsonFileMemoryStore(path.join(options.dataDir, 'memory.json'))
    : undefined;

  const evolutionStore = options.dataDir
    ? new JsonFileEvolutionStore(path.join(options.dataDir, 'evolution.json'))
    : undefined;

  const forecastStore = options.dataDir
    ? new JsonFileForecastStore(path.join(options.dataDir, 'forecasts.json'))
    : undefined;

  const learningStore = options.dataDir
    ? new JsonFileLearningStore(options.dataDir)
    : undefined;

  const cyberStore = options.dataDir
    ? new JsonFileCyberStore(options.dataDir)
    : undefined;

  const humanProfileStore = options.dataDir
    ? new JsonFileHumanProfileStore(options.dataDir)
    : undefined;

  const recoveryStore = options.dataDir
    ? new JsonFileRecoveryStore(options.dataDir)
    : undefined;

  const approvals = options.dataDir
    ? new ApprovalManager({ filePath: path.join(options.dataDir, 'approvals.json') })
    : new ApprovalManager();

  const auditLogger = options.dataDir
    ? new AuditLogger({ filePath: path.join(options.dataDir, 'audit.json') })
    : new AuditLogger();

  const verificationMod = new VerificationModule();

  const controller = new BrainController({
    llm,
    defaultModel,
    defaultThinkingMode,
    verification: verificationMod.getEngine(),
    approvals,
    auditLogger,
    submodules: [
      new SecurityModule(),
      new MultimodalModule(),
      new IntelligenceModule(),
      new MemoryModule({ store: memoryStore }),
      new HumanSocialModule({ store: humanProfileStore }),
      new ResearchModule(),
      new CyberModule({ store: cyberStore }),
      new PhoenixRecoveryModule({ store: recoveryStore }),
      new ReasoningModule(),
      new PredictionModule({ store: forecastStore }),
      new DecisionModule(),
      new ActionModule(),
      verificationMod,
      new EvolutionModule({ store: evolutionStore }),
      new LearningModule({ store: learningStore }),
    ],
  });

  for (const assistantTool of createAssistantActionTools()) {
    controller.registerActionTool(assistantTool);
  }

  return controller;
}

/**
 * Primary host-application helper: builds the BrainController and wraps it inside
 * a single unified GenesisHostAdapter exposing task dispatch, forecasting,
 * decision MCDA, adaptive learning proposals, approvals, telemetry, and backup/restore.
 */
export function createGenesisHostIntegration(
  options: DefaultBrainOptions = {}
): GenesisHostAdapter {
  const controller = createDefaultBrain(options);
  return new GenesisHostAdapter(controller);
}
