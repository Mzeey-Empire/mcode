import { useEffect, type RefObject } from "react";
import { BrowserAutomationRecorder } from "./browserAutomationRecorder";

/** Gives every mounted host a fresh recorder, including StrictMode's rehearsal. */
export function useBrowserAutomationRecorder(recorderRef: RefObject<BrowserAutomationRecorder>) {
  useEffect(() => {
    const recorder = new BrowserAutomationRecorder();
    recorderRef.current = recorder;
    return () => recorder.dispose();
  }, [recorderRef]);
}
