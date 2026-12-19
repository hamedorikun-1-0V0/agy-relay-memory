// Stable public facade for exp-relay.
// All capabilities are implemented in acyclic, single-responsibility modules under ./lib/.
export {
  PROTO_ROOT,
  STATE_ROOT,
  SESSIONS_DIR,
  AGY_ROOT,
  BRAIN_DIR,
  CONV_DIR,
  DAEMON_DIR,
  SUMMARY_DB_PATH,
  DEFAULT_CONFIG,
  SELF_REFERENTIAL_MCP_TOOLS,
  resolveCdpPortFile,
  isInsideSurrogatePair,
  sliceUtf16Safe,
  estimateTokens,
  clip,
  formatLocalTimestamp,
  ensureDirs,
  loadConfig,
  writeJsonAtomic,
  readJsonSafe,
  sessionDirOf,
  loadSessionMeta,
  saveSessionMeta,
  recordActiveSession,
  resolveActiveConversationId,
  inflightLockPath,
  isProcessAlive,
  hasActiveInflightLock,
  acquireInflightLock,
} from './lib/paths.mjs';

export {
  readVarint,
  parseProtoFields,
  extractForkParentFromRawSummary,
  parseStepModelUsage,
} from './lib/protobuf.mjs';

export {
  HANDOFF_HEADER_MARKER,
  FORK_NOTICE_RE,
  extractCleanUserText,
  getTranscriptPaths,
  getTranscriptPath,
  loadCanonicalEntries,
  loadCanonicalSteps,
  sameRevision,
  loadFullStepsByIndex,
  detectBlockingLiveActivities,
  isSelfReferentialToolCall,
  summarizeToolInput,
  extractReadPathsFromCall,
  extractWrittenPathsFromCall,
  parseWindowRows,
} from './lib/transcript.mjs';

export {
  MAX_LINEAGE_DEPTH,
  lookupNativeForkParentId,
  commonForkStep,
  resolveLineageChain,
  resolveHistoryChain,
  bindNewFork,
} from './lib/lineage.mjs';

export {
  readConversationTokens,
  projectWindowUsage,
} from './lib/telemetry.mjs';

export {
  findActiveDaemon,
  callLsRpc,
  detectSessionEligibility,
  matchQuotaPct,
  checkActiveModelQuotaState,
  checkActiveModelQuotaPct,
  evaluateRelayBudgetGuard,
} from './lib/rpc.mjs';

export {
  VALID_STATUSES,
  readStateEntries,
  checkAnchorOnDisk,
  groupTasks,
  renderAnchorSnippets,
} from './lib/state-reader.mjs';

export {
  readRevokes,
  appendDecisionRevoke,
  validateAndAppendState,
  writeAutoSnapshot,
  checkSwitchGate,
  renderTaskStateHome,
} from './lib/state-store.mjs';

export { stateDetails } from './history/notes.mjs';

export {
  extractMediaPathsAcrossLineage,
  extractIdentifierHints,
  assembleWindowSeedPrompt,
  prepareRelayDocuments,
  assembleHandoff,
} from './lib/handoff.mjs';
