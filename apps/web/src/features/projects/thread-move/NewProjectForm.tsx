import { useId, type ReactNode, type Ref } from "react";
import { FieldError } from "@/components/ui/field-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FolderBrowseButton } from "./FolderBrowseButton";
import { LocationInput } from "./LocationInput";
import type { FieldMessages, NewProjectValues } from "./new-project-fields";

interface NewProjectFormProps {
  readonly values: NewProjectValues;
  readonly messages: FieldMessages;
  readonly nameFieldRef?: Ref<HTMLInputElement>;
  /** Freezes the values while the move runs. They stay at full strength: the form is the record of what is moving. */
  readonly locked: boolean;
  /**
   * An error about the Location itself, shown under it. While it shows, the field takes the error state and names
   * the notice's title as its description. The form hands over the id the title must carry.
   */
  readonly locationNotice?: (titleId: string) => ReactNode;
  readonly onChange: (values: NewProjectValues) => void;
}

/**
 * A frozen text field keeps the idle field's fill, so locking changes nothing the eye can see. Only the hover edge
 * goes, because an edge that answers the pointer says the field can be edited.
 */
const LOCKED_FIELD_CLASS = "read-only:bg-field read-only:hover:border-control-border";

/**
 * Whether Location is in error and what describes it: its own field message when it has one, else the title of the
 * failure notice that sits under it.
 */
function locationFieldState(message: string | null, hasNotice: boolean, messageId: string, noticeTitleId: string) {
  if (message !== null) return { invalid: true, describedBy: messageId };
  return { invalid: hasNotice, describedBy: hasNotice ? noticeTitleId : undefined };
}

/** Name and Location for a project that does not exist yet. */
export function NewProjectForm({ values, messages, nameFieldRef, locked, locationNotice, onChange }: NewProjectFormProps) {
  const nameId = useId();
  const locationId = useId();
  const nameErrorId = `${nameId}-error`;
  const locationErrorId = `${locationId}-error`;
  const locationNoticeTitleId = `${locationId}-notice`;
  const locationState = locationFieldState(messages.location, locationNotice !== undefined, locationErrorId, locationNoticeTitleId);
  // Read-only, not disabled: a disabled control fades to half strength, which would make the values being moved look unavailable.
  const lockedFieldClass = locked ? LOCKED_FIELD_CLASS : undefined;
  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid gap-1.5">
        <Label htmlFor={nameId} className="text-caption text-muted">Name</Label>
        <Input
          id={nameId}
          ref={nameFieldRef}
          size="compact"
          value={values.name}
          placeholder="Project name"
          spellCheck={false}
          autoComplete="off"
          readOnly={locked}
          className={lockedFieldClass}
          aria-invalid={messages.name !== null || undefined}
          aria-describedby={messages.name === null ? undefined : nameErrorId}
          onChange={(event) => onChange({ ...values, name: event.target.value })}
        />
        {messages.name === null ? null : <FieldError id={nameErrorId}>{messages.name}</FieldError>}
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={locationId} className="text-caption text-muted">Location</Label>
        <div className="flex items-start gap-2">
          <LocationInput
            id={locationId}
            size="compact"
            value={values.location}
            spellCheck={false}
            autoComplete="off"
            readOnly={locked}
            className={lockedFieldClass}
            aria-invalid={locationState.invalid || undefined}
            aria-describedby={locationState.describedBy}
            onChange={(event) => onChange({ ...values, location: event.target.value })}
          />
          <FolderBrowseButton disabled={locked} startPath={values.location} onPick={(location) => onChange({ ...values, location })} />
        </div>
        {messages.location === null ? null : <FieldError id={locationErrorId}>{messages.location}</FieldError>}
        {locationNotice?.(locationNoticeTitleId)}
      </div>
    </div>
  );
}
