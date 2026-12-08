# Runtime instructions and authority

Instruction text grants no permission. Authorization and Browser leases remain authoritative.

Lazy tool loading makes rules that exist only in descriptions arrive after tool selection. Carry pre-tool routing decisions in runtime instructions; leave operation-specific details with the tool. Thread-control needs its full rules before discovery, while Browser routing must be available before a Browser tool loads.

The Browser opening tool also repeats failure and switch rules. Update both copies when that rule changes. See [the instruction builder](../../../packages/thread-orchestration/src/mcode-instructions.ts).
