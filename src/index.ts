/**
 * Calliope CLI
 *
 * Multi-model AI agent CLI with autonomous agent loops.
 *
 * @packageDocumentation
 */

// Re-export from config (excluding types that are in types.ts)
export {
  getConfig,
  get,
  set,
  setMultiple,
  isSetupComplete,
  markSetupComplete,
  getConfigPath,
  resetConfig,
  getConfiguredProviders,
  getApiKey,
  getBaseUrl,
  CalliopeConfig,
} from './config.js';
export * from './providers/index.js';
export * from './tools.js';
export * from './types.js';
export { runSetup, reconfigure } from './setup.js';
export { getVersion, checkForUpdates, getLatestVersion, performUpgrade } from './version-check.js';
export { selectModelInteractively, getAvailableModels, clearModelCache, getModelInfo, getModelContextLimit, preWarmModelCache } from './model-detection.js';
export type { ModelInfo } from './model-detection.js';
export { selectRoute, formatRoutingDecision, RoutingUnavailableError } from './routing/index.js';
export type { RoutingDecision, RoutingRequest, RoutingPreferences, RoutingRequirements, RouteCandidate } from './routing/index.js';

// HUD system
export {
  getCurrentSkin,
  getPalette, applyPalette, getCurrentPalette,
  getBoxChars, getSpinnerFrames, getPaletteColor, paletteColorize,
  getInkColor, getInkBorderStyle,
  clearHUDCache,
} from './hud/api.js';
export type { Skin, Palette, PaletteColors, SemanticColorKey, BoxChars, HUDConfig } from './hud/types.js';

// Headless renderer
export { evaluate as judge, validateRequest as validateJudgmentRequest, JudgmentError } from './judgment/index.js';
export type { JudgmentRequest, JudgmentResponse, JudgmentEngine, Question, Answer } from './judgment/index.js';
export { runHeadless, HEADLESS_PROGRESS_PROTOCOL_VERSION, HEADLESS_RUNTIME_STATE_PROTOCOL_VERSION, HEADLESS_EXECUTION_STATE_PROTOCOL_VERSION, HEADLESS_LEDGER_TRANSPORT_PROTOCOL_VERSION, HEADLESS_TOOL_APPROVAL_PROTOCOL_VERSION, HEADLESS_ABSOLUTE_DEADLINE_PROTOCOL_VERSION, HEADLESS_RECOVERABLE_PAUSE_PROTOCOL_VERSION } from './headless.js';
export type { HeadlessEvent, HeadlessOptions, HeadlessOutputMode, HeadlessQuestionReceipt, HeadlessProgressReceipt, HeadlessRuntimeStateReceipt, HeadlessToolApprovalRequest } from './headless.js';
export type { TurnProgress } from './sessions/turn-progress.js';


// Shared runtime for terminal, editor and programmatic clients.
export * from './runtime/index.js';

export { inventorySource, runMigrationCommand, MigrationError, INVENTORY_SCHEMA } from './migration/index.js';
export type { MigrationInventory } from './migration/index.js';
export { analyzeVerificationPlan, verifyMigration, VERIFICATION_SCHEMAS } from './migration/index.js';
export type { VerificationPlan, VerificationOptions } from './migration/index.js';
export { comparatorHealthy, compareBehavior, migrationExample } from './migration/index.js';
export { analyzeVerificationEvidence, EVIDENCE_REVIEW_SCHEMA } from './migration/index.js';
export { assessMigration, analyzeAssessmentRequest, ASSESSMENT_SCHEMAS } from './migration/index.js';
export type { AssessmentRequest, AssessmentOptions, AssessmentReview, AssessmentReviewRequest, AssessmentImplementation, PilotMeasurement } from './migration/index.js';
export { analyzeBaselinePlan, verifyMigrationBaseline, analyzeBaselineEvidence, BASELINE_SCHEMAS } from './migration/index.js';
export type { BaselinePlan } from './migration/index.js';
