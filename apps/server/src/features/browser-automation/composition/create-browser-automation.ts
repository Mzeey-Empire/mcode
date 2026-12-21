import { BrowserAutomationCredentialRegistry } from "../access/credential-registry.js";
import { BrowserAutomationSessionLease } from "../access/browser-automation-session-lease.js";

/** Build one credential registry and the session lease sharing its revocation state. */
export function createBrowserAutomation() {
  const credentials = new BrowserAutomationCredentialRegistry();
  const sessionLease = new BrowserAutomationSessionLease(credentials);
  return { credentials, sessionLease };
}
