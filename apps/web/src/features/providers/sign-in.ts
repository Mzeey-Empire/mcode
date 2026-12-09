import { HOME_TERMINAL_SCOPE_ID } from "@mcode/contracts/models/terminal";
import { type ProviderId } from "@mcode/contracts/providers/interfaces";
import { useTerminalStore } from "@/features/terminal";
import { onPtyInputRejected } from "@/features/terminal/adapters/pty-data-registry";
import { createTerminalForScope } from "@/lib/ensure-terminal";
import { useProviderStatusStore } from "@/stores/providerStatusStore";
import { useToastStore } from "@/stores/toastStore";
import { getTransport } from "@/transport";

function typeSignInCommand(ptyId: string, argv: readonly string[]): void {
  const unsubscribe = onPtyInputRejected(ptyId, () => {
    useToastStore.getState().show({
      kind: "failed",
      title: "Sign-in command wasn't sent",
      meta: "Terminal connection is unavailable. Retry sign-in once it reconnects.",
    });
  });
  try {
    // argv comes from a fixed adapter constant (see ProviderSignIn), so joining it into shell input is safe.
    getTransport().terminalData.write(ptyId, `${argv.join(" ")}\r`);
  } finally {
    unsubscribe();
  }
}

function liveHomeTerminalId(): string | null {
  const live = useTerminalStore
    .getState()
    .terminals[HOME_TERMINAL_SCOPE_ID]?.find((terminal) => (terminal.state ?? "running") === "running");
  return live?.id ?? null;
}

/**
 * Opens the sign-in dialog on a home-directory terminal and types the
 * provider's sign-in command into it. Works with or without an open project.
 * A live home terminal is reused, and creation is serialized per scope, so a
 * repeated click never starts a second shell.
 */
export function signInToProvider(argv: readonly string[]): void {
  const existing = liveHomeTerminalId();
  if (existing) {
    useTerminalStore.getState().setActiveTerminal(HOME_TERMINAL_SCOPE_ID, existing);
    typeSignInCommand(existing, argv);
    return;
  }
  createTerminalForScope(HOME_TERMINAL_SCOPE_ID, (ptyId) => typeSignInCommand(ptyId, argv));
}

/**
 * Starts sign-in for a provider the status store reports as signed out, using
 * the command the server sent. Does nothing once the provider is no longer signed out.
 */
export function signInToSignedOutProvider(providerId: ProviderId): void {
  const auth = useProviderStatusStore.getState().statuses.find((status) => status.providerId === providerId)?.auth;
  if (auth?.state === "signed_out") signInToProvider(auth.signIn.argv);
}

/**
 * Closes the sign-in dialog by killing every home-scope terminal, then
 * re-checks provider status so a row clears once sign-in succeeded. A record
 * whose kill fails stays, which keeps the dialog open with its shell.
 */
export async function closeSignInTerminal(): Promise<void> {
  const records = useTerminalStore.getState().terminals[HOME_TERMINAL_SCOPE_ID] ?? [];
  await Promise.all(records.map(({ id }) => killHomeTerminal(id)));
  await useProviderStatusStore.getState().fetch(true);
}

async function killHomeTerminal(ptyId: string): Promise<void> {
  try {
    await getTransport().terminalKill(ptyId);
    useTerminalStore.getState().removeTerminal(ptyId);
  } catch (error) {
    useToastStore.getState().show({
      kind: "failed",
      title: "Couldn't close terminal",
      meta: error instanceof Error ? error.message : String(error),
    });
  }
}
