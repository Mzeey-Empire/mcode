import { inject, injectable } from "tsyringe";
import { logger } from "@mcode/shared";
import { isThreadTitleCapable, type IProviderRegistry, type ProviderId } from "@mcode/contracts/providers/interfaces";
import { UtilityCompletionService } from "../../../shared/completion/utility-completion-service.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";

const TITLE_PROMPT = "Write a short title (3 to 7 words) that will help the user recognize this coding-agent thread weeks later. Name the subject and the outcome the user wants. Leave out the project name, model names, tools, output formats, and incidental instructions. No quotes, labels, or trailing punctuation. Reply with the title only.";

/** Normalize a utility model's first non-empty title line for display. */
export function sanitizeThreadTitle(text: string): string | null {
  let title = text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  title = title.replace(/^["'`]+|["'`]+$/g, "").replace(/^Title:\s*/i, "");
  title = title.replace(/^["'`]+|["'`.!?,;:\s]+$/g, "").replace(/\s+/g, " ").trim();
  if (title.length > 80) {
    const cut = title.slice(0, 80);
    const space = cut.lastIndexOf(" ");
    title = cut.slice(0, space > 0 ? space : 80).trimEnd();
  }
  return title || null;
}

/** Generates first-message titles and mirrors persisted titles to native sessions. */
@injectable()
export class ThreadTitleService {
  private readonly deliveries = new Map<string, Promise<void>>();

  constructor(
    @inject(ThreadRepo) private readonly threads: Pick<ThreadRepo, "findById" | "replaceTitleIfUnchanged">,
    @inject(UtilityCompletionService) private readonly completion: Pick<UtilityCompletionService, "complete">,
    @inject("IProviderRegistry") private readonly providers: Pick<IProviderRegistry, "resolve">,
    @inject(WorkspaceRepo) private readonly workspaces: Pick<WorkspaceRepo, "findById">,
  ) {}

  /** Generate a title without delaying creation or overwriting a user rename. */
  async generateInitialTitle(input: { threadId: string; seed: string; content: string; cwd: string }): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Thread title generation timed out")), 20_000);
      });
      const result = await Promise.race([
        this.completion.complete(`${TITLE_PROMPT}\n<message>\n${input.content.slice(0, 2000)}\n</message>`, input.cwd, { reasoningLevel: "low", purpose: "title", threadId: input.threadId }),
        timeout,
      ]);
      const title = sanitizeThreadTitle(result.text);
      if (!title || title === input.seed) return;
      if (await this.threads.replaceTitleIfUnchanged(input.threadId, input.seed, title)) {
        await this.applyToProvider(input.threadId);
      }
    } catch (error) {
      logger.warn("Thread title generation failed", { threadId: input.threadId, error: String(error) });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Best-effort delivery of the thread's current title to its provider session. Deliveries for one thread run in
   * order, and each reads the row when it runs, so a slow older delivery cannot leave the provider with an older title.
   */
  applyToProvider(threadId: string): Promise<void> {
    const previous = this.deliveries.get(threadId) ?? Promise.resolve();
    const delivery = previous.then(() => this.deliver(threadId));
    this.deliveries.set(threadId, delivery);
    void delivery.finally(() => {
      if (this.deliveries.get(threadId) === delivery) this.deliveries.delete(threadId);
    });
    return delivery;
  }

  /** Never rejects, so a failed delivery does not break the chain behind it. */
  private async deliver(threadId: string): Promise<void> {
    try {
      const thread = this.threads.findById(threadId);
      if (!thread) return;
      const provider = this.providers.resolve((thread.provider ?? "claude") as ProviderId);
      if (!isThreadTitleCapable(provider)) return;
      // The row persists the native id and directory, so a provider can rename a session whose runtime is not loaded.
      const cwd = thread.worktree_path || this.workspaces.findById(thread.workspace_id)?.path || process.cwd();
      await provider.setSessionTitle({ sessionId: `mcode-${threadId}`, nativeSessionId: thread.sdk_session_id, cwd }, thread.title);
    } catch (error) {
      logger.warn("Provider session title update failed", { threadId, error: String(error) });
    }
  }
}
