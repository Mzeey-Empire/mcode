import { useRef, useEffect } from "react";
import { Input } from "@/components/ui/input";

interface ThreadTitleEditorProps {
  /** The current title of the thread. */
  title: string;
  /** Whether the editor is in edit mode. */
  isEditing: boolean;
  /** Called when the title is saved with the new value. */
  onSave: (newTitle: string) => void;
  /** Called when editing is cancelled (e.g., via Escape key). */
  onCancel: () => void;
}

/**
 * Renders a thread title as either a static span or an editable input.
 * When isEditing is true, shows an input with text selection and handles Enter/Escape/blur events.
 * Prevents saving empty or whitespace-only titles.
 */
export function ThreadTitleEditor({
  title,
  isEditing,
  onSave,
  onCancel,
}: ThreadTitleEditorProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const didFinishRef = useRef(false);
  useEffect(() => {
    if (isEditing) {
      didFinishRef.current = false;
      // Focus and select all text when entering edit mode
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.select();
      }
    }
  }, [isEditing]);

  const handleSave = (newTitle: string) => {
    if (didFinishRef.current) return;
    didFinishRef.current = true;
    const trimmed = newTitle.trim();
    if (trimmed && trimmed !== title) {
      onSave(trimmed);
    } else {
      onCancel();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSave(inputRef.current?.value || "");
    } else if (e.key === "Escape") {
      e.preventDefault();
      // Stop propagation so the app-level Escape shortcut does not also handle
      // overlay state while the title edit is being cancelled.
      e.stopPropagation();
      if (didFinishRef.current) return;
      didFinishRef.current = true;
      onCancel();
    }
  };

  const handleBlur = () => {
    if (inputRef.current) {
      handleSave(inputRef.current.value);
    }
  };

  if (!isEditing) {
    return <span className="text-fade text-label text-ink">{title}</span>;
  }

  return (
    <Input
      ref={inputRef}
      data-testid="chat-header-title-input"
      type="text"
      defaultValue={title}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
      size="compact"
      className="-mx-1 h-6 field-sizing-content min-w-24 max-w-full rounded-sm px-1 text-label text-ink border-focus hover:border-focus focus-visible:outline-0"
    />
  );
}
