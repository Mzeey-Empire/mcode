import { ChevronDown } from "lucide-react";
import type { ComponentProps, CSSProperties } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuGroupLabel,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { COMPOSER_MODE_OPTIONS, composerModeOptions, type ComposerMode } from "./composer-mode";
import { TARGET_TRIGGER_CLASS } from "./target-trigger";

/** Props for {@link WorkspaceTargetMenu}. */
export interface WorkspaceTargetMenuProps {
  readonly mode: ComposerMode;
  readonly isGitRepo: boolean;
  /** The project folder's name, shown in mono beside Local. */
  readonly folder: string;
  readonly onModeChange: (mode: ComposerMode) => void;
  readonly className?: string;
  /** The workspaces the menu lists, in the menu's order. A host that cannot offer one leaves it out. Defaults to every one. */
  readonly modes?: readonly ComposerMode[];
  /** Which side the menu opens on. The composer's rail sits above its input, so it opens upward; a host with room below opens down. */
  readonly side?: "top" | "bottom";
  /** Dims the trigger and keeps the menu shut. */
  readonly disabled?: boolean;
  /** Where focus goes when the menu closes. Defaults to the trigger. */
  readonly finalFocus?: ComponentProps<typeof DropdownMenuContent>["finalFocus"];
  /** Classes for the menu surface, for a host that sets how it opens. */
  readonly contentClassName?: string;
  /** Inline style for the menu surface, for a host that holds its fade-in. */
  readonly contentStyle?: CSSProperties;
  /** Called when the menu opens or closes, for a host that clears what the menu covers. */
  readonly onOpenChange?: (open: boolean) => void;
}

/**
 * The workspace trigger and its names-only "Workspace" menu (`20LL-2`). Choosing a row only switches
 * the mode; the branch trigger beside it then picks the branch or worktree. A project that is not a
 * git repo can only run Local, so it gets a static label instead of a menu.
 */
export function WorkspaceTargetMenu({ mode, isGitRepo, folder, onModeChange, className, modes, side = "top", disabled = false, finalFocus, contentClassName, contentStyle, onOpenChange }: WorkspaceTargetMenuProps) {
  if (!isGitRepo) {
    const { Icon, label } = COMPOSER_MODE_OPTIONS.direct;
    return (
      <span data-testid="workspace-target-trigger" className={cn(TARGET_TRIGGER_CLASS, "inline-flex items-center", className)}>
        <Icon className="size-3.5" />
        {label}
      </span>
    );
  }

  const { Icon, label } = COMPOSER_MODE_OPTIONS[mode];
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="compact"
            data-testid="workspace-target-trigger"
            disabled={disabled}
            className={cn(TARGET_TRIGGER_CLASS, "min-w-[15.2rem] justify-start", className)}
          >
            <Icon className="size-3.5" />
            <span>{label}</span>
            <ChevronDown className="size-3" aria-hidden />
          </Button>
        }
      />
      <DropdownMenuContent align="start" side={side} finalFocus={finalFocus} className={cn("w-[28.8rem]", contentClassName)} style={contentStyle}>
        <WorkspaceModeMenuGroup mode={mode} folder={folder} onModeChange={onModeChange} modes={modes} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Props for {@link WorkspaceModeMenuGroup}. */
export type WorkspaceModeMenuGroupProps = Pick<WorkspaceTargetMenuProps, "mode" | "folder" | "onModeChange" | "modes">;

/**
 * The "Workspace" menu rows for a git project, shared by the rail trigger and the Overview row so
 * both list the same names, order and folder meta. Render inside a `DropdownMenuContent`.
 */
export function WorkspaceModeMenuGroup({ mode, folder, onModeChange, modes }: WorkspaceModeMenuGroupProps) {
  const options = composerModeOptions(true).filter((option) => modes === undefined || modes.includes(option.mode));
  return (
    <DropdownMenuGroup>
      <DropdownMenuGroupLabel>Workspace</DropdownMenuGroupLabel>
      {options.map((option) => (
        <DropdownMenuItem
          key={option.mode}
          label={option.label}
          icon={<option.Icon />}
          checked={option.mode === mode}
          trailing={option.mode === "direct" ? <FolderMeta folder={folder} /> : undefined}
          onClick={() => onModeChange(option.mode)}
        />
      ))}
    </DropdownMenuGroup>
  );
}

// The row's trailing slot never shrinks, so an unbounded folder name would squeeze out "Local" and the check.
function FolderMeta({ folder }: { folder: string }) {
  return <span className="block max-w-[12rem] text-fade font-code text-caption text-muted">{folder}</span>;
}
