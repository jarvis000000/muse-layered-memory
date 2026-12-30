// actions.ts — entry assembly (move-only refactor, stage 3). Action
// definitions live in ./actions/* by domain, helpers in ./domain/*.
// The 38 action names and their order are unchanged.
import type { ActionsModule } from "@hatch/space-sdk";
import { overviewActions } from "./actions/overview";
import { fileActions } from "./actions/files";
import { writeQueueActions } from "./actions/writeQueue";
import { snapshotActions } from "./actions/snapshot";
import { restrictionActions } from "./actions/restrictions";
import { settingsActions } from "./actions/settings";

export const Actions = {
  getOverview: overviewActions.getOverview,
  getRuns: snapshotActions.getRuns,
  listWriteQueue: writeQueueActions.listWriteQueue,
  flushWriteQueue: writeQueueActions.flushWriteQueue,
  getWriteQueueBatch: writeQueueActions.getWriteQueueBatch,
  saveWriteQueueResult: writeQueueActions.saveWriteQueueResult,
  readFile: fileActions.readFile,
  saveFile: fileActions.saveFile,
  deleteFile: fileActions.deleteFile,
  readImageFile: fileActions.readImageFile,
  getImagePreview: fileActions.getImagePreview,
  saveImagePreview: fileActions.saveImagePreview,
  readBackup: fileActions.readBackup,
  deleteBackups: fileActions.deleteBackups,
  searchFiles: overviewActions.searchFiles,
  wakeMuse: snapshotActions.wakeMuse,
  setHookDesired: snapshotActions.setHookDesired,
  stopRuns: snapshotActions.stopRuns,
  saveTaskResult: snapshotActions.saveTaskResult,
  saveSnapshot: snapshotActions.saveSnapshot,
  scanRestrictions: restrictionActions.scanRestrictions,
  listWhitelist: restrictionActions.listWhitelist,
  addToWhitelist: restrictionActions.addToWhitelist,
  removeFromWhitelist: restrictionActions.removeFromWhitelist,
  deleteRestrictionLines: restrictionActions.deleteRestrictionLines,
  listPendingPushes: snapshotActions.listPendingPushes,
  markPushed: snapshotActions.markPushed,
  getEvidenceCardSetting: settingsActions.getEvidenceCardSetting,
  setEvidenceCardSetting: settingsActions.setEvidenceCardSetting,
  getPraiseMemorySetting: settingsActions.getPraiseMemorySetting,
  setPraiseMemorySetting: settingsActions.setPraiseMemorySetting,
  getInventoryScope: settingsActions.getInventoryScope,
  setInventoryScope: settingsActions.setInventoryScope,
  getAbout: settingsActions.getAbout,
  checkUpdate: settingsActions.checkUpdate,
  getUpdatePrompt: settingsActions.getUpdatePrompt,
  saveUpdateCheckResult: settingsActions.saveUpdateCheckResult,
  refreshMemory: overviewActions.refreshMemory,
} satisfies ActionsModule;
