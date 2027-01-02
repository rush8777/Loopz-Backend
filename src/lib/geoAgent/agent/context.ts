import type { Db } from "../../../db/client.js";
import type { AiProvider } from "../../ai/providers/types.js";
import type { InterfaceDefinition, InterfaceObservation } from "../../interfaceKnowledge/contracts.js";
import type { NavigationGraph } from "../../interfaceKnowledge/navigation.js";
import type { KnowledgeEmbedder } from "../../knowledge/embeddings.js";
import type { KnowledgeScope } from "../../knowledge/retrieval.js";
import type { GeoAgentConfig } from "../config.js";
import type { WalkthroughContext } from "../evidence.js";

export type AgentPage = { id: string; name: string; route: string; revision: string; definition: InterfaceDefinition; discoveredIds?: ReadonlySet<string>; grounding?: Record<string, import("../../interfaceKnowledge/trusted.js").TrustedLabel> };
export type AgentOptions = {
  db: Db;
  scope: KnowledgeScope;
  config: GeoAgentConfig;
  provider: AiProvider | null;
  embedder: KnowledgeEmbedder | null;
  question: string;
  groundingObjective?: string;
  trustedContext?: import("../../interfaceKnowledge/trusted.js").TrustedContext;
  history: readonly { question: string; message: string; clarification?: boolean }[];
  signal: AbortSignal;
  localTrace?: import("../localTrace.js").GeoLocalTrace;
  onDelta(text: string): void;
  page?: AgentPage;
  navigation?: () => Promise<NavigationGraph>;
  task?: () => Promise<TaskProgress | undefined>;
  continuation?: { attemptedSteps: string[]; remainingObjective: string; execution?: import("../../skills/execution.js").ExecutionSkill };
  currentProgress?: () => Promise<boolean>;
  productContext?: WalkthroughContext;
  screen?: {
    available: boolean;
    consent: boolean;
    observedAt?: number;
    observation?: Pick<InterfaceObservation, "elements" | "structure">;
    current(): Promise<boolean>;
  };
  access: {
    origin?: string;
    pageUrl?: string;
    siteName?: string;
    verifiedIdentity?: string;
    permitted: boolean;
    preview?: boolean;
    canStart: boolean;
    adaptiveExecution?: boolean;
    hasActiveGuidance?: boolean;
  };
};

export type TaskProgress = {
  status: string; objective?: string; instruction?: string; step: number; total?: number;
  completed?: number; remaining?: number;
};
