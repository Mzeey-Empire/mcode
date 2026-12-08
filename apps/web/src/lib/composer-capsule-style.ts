/** Border and fill of the chat composer's capsule, shared so every capsule-shaped input reads as one control. */
export const COMPOSER_CAPSULE_SURFACE_CLASS = "border border-border bg-selected-solid";

/** Corner radius of a capsule that holds more than one row. */
export const COMPOSER_CAPSULE_TALL_RADIUS_CLASS = "rounded-[22px]";

/** Empty send recedes to a selected circle so the accent fill only appears once there is something to send. */
export const COMPOSER_SEND_EMPTY_CLASS = "cursor-default bg-selected text-muted disabled:opacity-100";
