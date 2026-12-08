import { useState } from "react";

/**
 * What the owner of a subagent row keeps for it, so it survives the row unmounting out of the virtual window:
 * the group's open state once the user has chosen one, and whether the "+N" tile is expanded.
 */
export interface SubagentDisclosure {
  /** The user's choice for the group; undefined until they make one, so the group's own default applies. */
  readonly groupOpen: boolean | undefined;
  readonly moreOpen: boolean;
  readonly onGroupChange: (open: boolean) => void;
  readonly onMoreToggle: () => void;
}

/** Uses the owner's disclosure when given, otherwise row-local state. */
export function useSubagentDisclosure(owned?: SubagentDisclosure): SubagentDisclosure {
  const [groupOpen, setGroupOpen] = useState<boolean | undefined>(undefined);
  const [moreOpen, setMoreOpen] = useState(false);
  return owned ?? { groupOpen, moreOpen, onGroupChange: setGroupOpen, onMoreToggle: () => setMoreOpen((open) => !open) };
}
