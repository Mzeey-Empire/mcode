import { vi } from "vitest";

/** One stand-in for a Web Animation: it settles when `finish` or `cancel` is called, as a real one does. */
export interface FakeAnimation {
  readonly finished: Promise<void>;
  readonly finish: () => void;
  readonly cancel: ReturnType<typeof vi.fn>;
  cancelled: boolean;
}

/**
 * Gives jsdom an `Element.prototype.animate`. With `autoFinish` an animation settles on the next microtask, so a
 * sequence can run on fake timers; without it, animations stay running until a test finishes them. Returns the
 * animations started, and a function that removes the stub.
 */
export function installFakeAnimate(autoFinish = false): { readonly started: FakeAnimation[]; readonly restore: () => void } {
  const started: FakeAnimation[] = [];
  const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    writable: true,
    value: function animate(): FakeAnimation {
      let settle = () => {};
      const finished = new Promise<void>((resolve) => { settle = resolve; });
      const animation: FakeAnimation = { finished, finish: () => settle(), cancel: vi.fn(() => { animation.cancelled = true; settle(); }), cancelled: false };
      started.push(animation);
      if (autoFinish) settle();
      return animation;
    },
  });
  const restore = () => {
    if (original) Object.defineProperty(Element.prototype, "animate", original);
    else Reflect.deleteProperty(Element.prototype, "animate");
  };
  return { started, restore };
}
