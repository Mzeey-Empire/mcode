import { useId, type Ref } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldError } from "@/components/ui/field-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FolderBrowseButton } from "./FolderBrowseButton";
import { LocationInput } from "./LocationInput";
import type { FieldMessages, NewProjectValues } from "./new-project-fields";

interface NewProjectFormProps {
  readonly values: NewProjectValues;
  readonly initGit: boolean;
  readonly messages: FieldMessages;
  readonly nameFieldRef?: Ref<HTMLInputElement>;
  /** Freezes the values while the move runs. They stay at full strength: the form is the record of what is moving. */
  readonly locked: boolean;
  readonly onChange: (values: NewProjectValues) => void;
  readonly onInitGitChange: (initGit: boolean) => void;
}

/**
 * A frozen text field keeps the idle field's fill, so locking changes nothing the eye can see. Only the hover edge
 * goes, because an edge that answers the pointer says the field can be edited.
 */
const LOCKED_FIELD_CLASS = "read-only:bg-field read-only:hover:border-control-border";

/** Name, Location and the git choice for a project that does not exist yet. */
export function NewProjectForm({ values, initGit, messages, nameFieldRef, locked, onChange, onInitGitChange }: NewProjectFormProps) {
  const nameId = useId();
  const locationId = useId();
  const gitId = useId();
  const nameErrorId = `${nameId}-error`;
  const locationErrorId = `${locationId}-error`;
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
            aria-invalid={messages.location !== null || undefined}
            aria-describedby={messages.location === null ? undefined : locationErrorId}
            onChange={(event) => onChange({ ...values, location: event.target.value })}
          />
          <FolderBrowseButton disabled={locked} startPath={values.location} onPick={(location) => onChange({ ...values, location })} />
        </div>
        {messages.location === null ? null : <FieldError id={locationErrorId}>{messages.location}</FieldError>}
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id={gitId} checked={initGit} readOnly={locked} aria-labelledby={`${gitId}-label`} onCheckedChange={(checked) => onInitGitChange(checked)} />
        <Label id={`${gitId}-label`} htmlFor={gitId} className="text-body-small font-normal">Start a git repo</Label>
      </div>
    </div>
  );
}
