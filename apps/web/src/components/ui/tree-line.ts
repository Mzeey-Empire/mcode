/** A static row segment and rounded elbow, shared by sidebar and conversation trees. */
export const TREE_LINE_CLASS = "before:pointer-events-none before:absolute before:inset-y-0 before:-left-2 before:w-px before:bg-tree after:pointer-events-none after:absolute after:top-0 after:-left-2 after:w-2 after:rounded-bl-[8px] after:border-b after:border-l after:border-tree";

/** A mirrored tree segment for children disclosed above their live row. */
export const TREE_LINE_ABOVE_CLASS = "before:pointer-events-none before:absolute before:inset-y-0 before:-left-2 before:w-px before:bg-tree after:pointer-events-none after:absolute after:bottom-0 after:-left-2 after:w-2 after:rounded-tl-[8px] after:border-t after:border-l after:border-tree";
