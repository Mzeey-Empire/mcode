import { EnvService } from "../env-service.js";
import type { ProtectedEnvStore } from "../protected-env-store.js";
import type { ShellEnvResolver } from "../shell-env-resolver.js";

/** Build the environment facade without starting a shell refresh. */
export function createEnvironmentService(inputs: {
  resolver: ShellEnvResolver;
  protectedEnv: ProtectedEnvStore;
}): EnvService {
  return new EnvService(inputs.resolver, inputs.protectedEnv);
}
