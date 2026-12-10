import { injectable, inject } from "tsyringe";
import { Data, Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { UtilityCompletionService } from "../../../shared/completion/utility-completion-service.js";
import {
  buildThreadRecapPrompt,
  sanitizeThreadRecap,
  THREAD_RECAP_MAX_MATERIAL_CHARS,
  threadRecapMaterialLength,
  type ThreadRecapMessage,
} from "./thread-recap-prompt.js";

/** Request shape for stateless recap generation. */
export interface GenerateRecapRequest {
  threadId: string;
  messages: ThreadRecapMessage[];
  previousRecap: string | null;
}

/** Stateless recap generation result. */
export interface GenerateRecapResult {
  text: string;
}

/** A recap refusal or completion failure with its original Promise rejection. */
export class RecapGenerationError extends Data.TaggedError("RecapGenerationError")<{
  readonly cause: unknown;
}> {}

/**
 * Generates short thread recaps from caller-supplied conversation material.
 */
@injectable()
export class RecapService {
  constructor(
    @inject(UtilityCompletionService)
    private readonly utilityCompletion: UtilityCompletionService,
    @inject("EffectRunner") private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /**
   * Generate a sanitized one-line recap without reading or storing thread state.
   */
  generate(request: GenerateRecapRequest): Promise<GenerateRecapResult> {
    return this.runner.run(this.generateEffect(request).pipe(Effect.catch(failure => Effect.die(failure.cause))));
  }

  /** Reuse the utility service's admission and drain lifetime for one recap command. */
  generateEffect(request: GenerateRecapRequest): Effect.Effect<GenerateRecapResult, RecapGenerationError> {
    return Effect.gen({ self: this }, function* () {
      const materialLength = threadRecapMaterialLength(
        request.messages,
        request.previousRecap,
      );
      if (materialLength > THREAD_RECAP_MAX_MATERIAL_CHARS) {
        return yield* Effect.fail(new RecapGenerationError({ cause: new Error("Recap prompt material exceeds maximum length") }));
      }

      const prompt = buildThreadRecapPrompt(request.messages, request.previousRecap);
      const { text } = yield* Effect.tryPromise({
        try: () => this.utilityCompletion.complete(prompt, process.cwd(), { reasoningLevel: "low" }),
        catch: cause => new RecapGenerationError({ cause }),
      });

      return { text: sanitizeThreadRecap(text) };
    });
  }
}
