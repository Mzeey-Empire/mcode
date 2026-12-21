import type { BoundaryRunner } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import type { UtilityCompletionService } from "../../../shared/completion/utility-completion-service.js";
import { ScopedPreGrantService } from "../permissions/scoped-pre-grant.js";
import { RecapService } from "../recap/recap-service.js";
import { SkillService } from "../skills/catalog/skill-service.js";
import { SkillWatcherService } from "../skills/catalog/skill-watcher-service.js";
import type { AgentFeatureResources } from "./agent-feature-effects.js";

/** Build the catalog facades without scanning or starting their file watchers. */
export function createAgentSkills(features: typeof AgentFeatureResources.Service, runner: BoundaryRunner<never>) {
  const skills = features.own(runner, new SkillService(features, runner), (value) => value.dispose());
  const watcher = features.own(runner, new SkillWatcherService(skills, features, runner), (value) => value.stopAll());
  return { skills, watcher };
}

/** Build the one-shot grant owner with the host's facts. */
export function createAgentPreGrants(host: HostRuntime): ScopedPreGrantService {
  return new ScopedPreGrantService(host);
}

/** Build recap from utility completion and the shared boundary runner. */
export function createAgentRecap(utility: UtilityCompletionService, runner: BoundaryRunner<never>): RecapService {
  return new RecapService(utility, runner);
}
