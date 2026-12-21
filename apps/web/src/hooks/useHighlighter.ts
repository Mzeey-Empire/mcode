import { useCallback, useEffect, useRef, useState } from "react";
import type { ShikiTheme } from "./useTheme";
import {
  chatHighlightCoordinator,
  type ChatHighlightRequestHandle,
} from "@/lib/chat-highlight-coordinator";
import {
  getWorkerGeneration,
  nextRequestId,
  requestShiki,
} from "@/lib/shiki-worker-client";
import {
  recordShikiWorkerTiming,
  shouldMeasureShiki,
  startShikiMeasurement,
} from "@/performance/shiki-performance";

/** Optional chat scheduling context for one settled code block. */
export interface UseHighlighterOptions {
  /** Whether the code block intersects the browser viewport. */
  visible?: boolean;
  /** Thread identity that cancels and replaces a request when it changes. */
  threadId?: string | null;
  /** Enables the settled chat coordinator instead of direct worker scheduling. */
  coordinator?: boolean;
}

/** Response from the Shiki Web Worker for a highlight request. */
interface HighlightResponse {
  id: string;
  type: "highlight";
  html: string;
  timing?: unknown;
  error?: string;
}

type MutableValue<T> = { current: T };

type DirectHighlightInput = {
  code: string;
  language: string;
  theme: ShikiTheme;
  measurePerformance: boolean;
  measurementIdRef: MutableValue<string | null>;
  requestIdRef: MutableValue<string | null>;
  setHtml: (html: string | null) => void;
};

type CoordinatorHighlightInput = Omit<DirectHighlightInput, "requestIdRef"> & {
  visible: boolean;
  requestHandleRef: MutableValue<ChatHighlightRequestHandle | null>;
  requestTokenRef: MutableValue<symbol | null>;
};

function handleDirectHighlightResponse(
  input: DirectHighlightInput,
  id: string,
  generationAtRequest: number,
  response: unknown,
): void {
  if (input.requestIdRef.current !== id || getWorkerGeneration() !== generationAtRequest) return;
  const result = response as HighlightResponse | null;
  if (!result) {
    input.setHtml(null);
    return;
  }
  if (result.type !== "highlight") return;
  const responseMeasured = input.measurePerformance && result.timing
    ? recordShikiWorkerTiming(id, result.timing, performance.now(), Date.now())
    : false;
  if (result.error) console.warn("[shiki-worker]", result.error);
  input.measurementIdRef.current = responseMeasured ? id : null;
  input.setHtml(result.error ? null : result.html);
}

function requestDirectHighlight(input: DirectHighlightInput): (() => void) | undefined {
  const id = nextRequestId("hl");
  const generationAtRequest = getWorkerGeneration();
  input.requestIdRef.current = id;
  if (input.measurePerformance) startShikiMeasurement(id, performance.now());
  const cancel = requestShiki({
    id,
    type: "highlight",
    code: input.code,
    language: input.language,
    theme: input.theme,
    ...(input.measurePerformance ? { measurePerformance: true } : {}),
  }, (response) => handleDirectHighlightResponse(input, id, generationAtRequest, response));

  return () => {
    cancel();
    if (input.requestIdRef.current === id) input.requestIdRef.current = null;
  };
}

function requestCoordinatorHighlight(input: CoordinatorHighlightInput): () => void {
  const measurementId = input.measurePerformance ? nextRequestId("hl") : null;
  if (measurementId) startShikiMeasurement(measurementId, performance.now());
  const requestToken = Symbol("chat-highlight-request");
  input.requestTokenRef.current = requestToken;
  const requestHandle = chatHighlightCoordinator.request({
    code: input.code,
    language: input.language,
    theme: input.theme,
    visible: input.visible,
    ...(input.measurePerformance ? { measurePerformance: true } : {}),
    onResult: (result, timing) => {
      if (input.requestTokenRef.current !== requestToken) return;
      const responseMeasured = measurementId && timing
        ? recordShikiWorkerTiming(measurementId, timing, performance.now(), Date.now())
        : false;
      input.measurementIdRef.current = responseMeasured ? measurementId : null;
      input.setHtml(result);
    },
  });
  input.requestHandleRef.current = requestHandle;

  return () => {
    requestHandle.cancel();
    if (input.requestHandleRef.current === requestHandle) input.requestHandleRef.current = null;
    if (input.requestTokenRef.current === requestToken) input.requestTokenRef.current = null;
  };
}

/**
 * Sends code to the Shiki Web Worker for highlighting.
 * Returns `{ html }` where `html` is `null` until the Worker responds.
 *
 * @param code - Source code to highlight.
 * @param language - Language identifier (e.g. "typescript").
 * @param theme - Shiki theme name.
 * @param enabled - When `false`, the hook skips posting to the Worker entirely.
 *   The hook is still called unconditionally (rules of hooks satisfied) but the
 *   side effect is suppressed. Defaults to `true`.
 * @param options - Optional chat scheduling and thread context.
 */
export function useHighlighter(
  code: string,
  language: string,
  theme: ShikiTheme,
  enabled: boolean = true,
  options: UseHighlighterOptions = {},
): { html: string | null; measurementId?: string | null } {
  const inputKey = enabled ? `${code}\0${language}` : null;
  const [result, setResult] = useState<{ key: string; html: string | null } | null>(null);
  const measurementIdRef = useRef<string | null>(null);
  const currentRequestRef = useRef<ChatHighlightRequestHandle | null>(null);
  const currentRequestTokenRef = useRef<symbol | null>(null);
  const currentRequestIdRef = useRef<string | null>(null);
  const previousInputKeyRef = useRef(inputKey);
  const setHighlightedHtml = useCallback((html: string | null) => {
    if (inputKey) setResult({ key: inputKey, html });
  }, [inputKey]);

  // Send a highlight request whenever code, language, or theme changes.
  useEffect(() => {
    // When disabled, skip posting to the Worker entirely.
    if (!enabled) {
      measurementIdRef.current = null;
      return;
    }

    // The render key hides stale HTML while a replacement request is pending.
    if (previousInputKeyRef.current !== inputKey) {
      measurementIdRef.current = null;
    }
    previousInputKeyRef.current = inputKey;

    const input = {
      code,
      language,
      theme,
      measurePerformance: shouldMeasureShiki(),
      measurementIdRef,
      setHtml: setHighlightedHtml,
    };
    if (!options.coordinator) {
      return requestDirectHighlight({ ...input, requestIdRef: currentRequestIdRef });
    }
    return requestCoordinatorHighlight({
      ...input,
      visible: options.visible ?? true,
      requestHandleRef: currentRequestRef,
      requestTokenRef: currentRequestTokenRef,
    });
  }, [code, language, theme, enabled, inputKey, options.coordinator, options.threadId, options.visible, setHighlightedHtml]);

  useEffect(() => {
    if (!enabled || !options.coordinator) return;
    currentRequestRef.current?.setVisible(options.visible ?? true);
  }, [enabled, options.coordinator, options.visible]);

  return {
    html: result?.key === inputKey ? result.html : null,
    measurementId: result?.key === inputKey ? measurementIdRef.current : null,
  };
}
