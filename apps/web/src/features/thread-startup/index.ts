/** Startup steps trail shown under a thread's first message and in startup dialogs. */
export { StartupStepsTrail, type StartupStepsTrailProps } from "./StartupStepsTrail";
/** The timeline note for a released startup action that stopped after the thread started. */
export { ActionStopNote } from "./ActionStopNote";
/** Setup recovery shortcuts shared by the trail's hosts. */
export { editStartupSetupScript, openStartupSetupTerminal } from "./useStartupActions";
/** Composer starting state and the Retry for a startup whose agent failed. */
export { useStartingThread, useStartupAgentRetry } from "./useStartupActions";
/** Marks a failed startup seen once its trail is on screen. */
export { useAcknowledgeStartupFailure } from "./useStartupActions";
/** The Paper 04f decision a stopped startup asks for. */
export { startupDecision, startupTrailVisible, type StartupDecision } from "./startup-step-copy";
/** Edit message for a startup that never produced a working thread. */
export { editStartupMessage } from "./edit-startup-message";
/** Keeps the unsent first messages of a No project workspace the server expired. */
export { keepExpiredNoProjectSends } from "./edit-startup-message";
/** Fix-thread relationships: the store, its loader, and the From link a fix thread shows. */
export { useStartupFixStore } from "./state/startup-fix-store";
export { useLoadStartupFixes } from "./useStartupFix";
export { StartupFixParentLink } from "./StartupFixLinks";
/** Authoritative startup record state and recovery hook. */
export { useThreadStartup, useThreadStartupStore } from "./state/thread-startup-store";
/** The 04g first-send motion: the start column records, the docked surface and the sidebar play. */
export { recordFirstSend, useFirstSendMotion, usePreparingRowEntrance } from "./first-send-motion";
