# Provider events and durability proof

Use [the durability helper](../../scripts/live-durability.mjs) in an owned Electron session after its offline check. A prepared helper or offline pass does not prove the UI.

Arm terminal rejection after a certified saved prefix and before native termination: the fault rejects only the canonical completion operation. SQLite lock exhaustion is failed or incomplete evidence, not a rejection pass. Interrupted never substitutes for completed.

For consecutive-turn evidence, switch away mid-stream, avoid reactivation for 40 seconds, then reload and save video. Run the required scenarios for Codex, Claude, and Cursor before claiming provider-neutral proof.

### Controlled Electron proof

Observed in the production Electron app, PID 16396 on app port 41112, with the
native Codex CLI fixture. Cold thread selection and reload both showed Security
warning above Composer before a history scroll. Session diagnostics did not
duplicate authentication recovery.

- `conversation.tail` with limit 2 returned configuration, security, warning,
  model-rerouted, and authentication-recovered notices.
- Expanding and cycling notices revealed guardian, warning, reroute, and
  configuration-location details. In this historical observation, Close hid
  the whole surface and Review notices reopened it.
- Real `/` and `@` pickers hid the notice surface. Escape restored it and kept
  the exact draft.

The initial reload helper timed out after six seconds. It is not a passing
reload proof. A later fresh inspection confirmed navigation had completed, then
the cold reload UI proof passed. Evidence:
`.dev/verification/codex-notices/option-b-cold.png`,
`.dev/verification/codex-notices/option-b-receipt.json`.

`option-b-expanded.png` exposed a child-button hover discontinuity. Retain it
as the defect record, not as visual proof. Follow-up proof used production
Electron PID 20560 and native fixture thread
`6c5efdc4-6dec-4179-bd54-93ae50cf53a0`; Security warning appeared in seven
seconds. The final expanded light and dark screenshots are
`option-b-hover-light-expanded.png` and `option-b-hover-dark-expanded.png`.
In both themes, the expanded title had `aria-expanded="true"`, the title and
Close child backgrounds were `rgba(0, 0, 0, 0)`, and the header background was
`oklab(0.955 -0.000868241 -0.00492404 / 0.6)` in light or
`oklab(0.22 -0.000868241 -0.00492404 / 0.6)` in dark. Dark collapsed state
also had a transparent child background, without a separate capture. Theme was
restored to System through the UI. The Codex CLI path was restored empty,
fixture threads were deleted, the socket and Playwright disconnected, PID 20560
stopped, and fixture cleanup removed the wrapper.

Coverage remains limited to the controlled Codex fixture. It did not include
auth-required Sign in metadata, a deprecation notice, or a Windows native
writable-path trigger.


### Approval review journey

Verify approval review through the public Composer and public conversation APIs.

1. Register a verifier-owned workspace. In both Composer layouts, select a provider without Auto and capture Manual and Full access with Auto absent. Switch to a supported provider and capture all three choices, then switch back and confirm Auto disappears.
2. Select Auto and send one verifier-owned Codex turn. Record the public dispatch receipt and the review tool-call narration when the native app-server emits it.
3. When strict review routing arrives, capture its manual-required notice. Confirm that no waiting state or permission control appears.
4. When the provider emits a real permission request, capture the card and `permission.listPending`.
5. Complete `permission.respond` through the public control. Confirm that `permission.listPending` removes the request.
6. Confirm one settled review result only. Check the public canonical turn includes the resolved `approvalReviewMode` and its stable reason. Repeat with Full access and confirm that no review label or lifecycle appears.
7. Reopen the thread or reconnect the public socket. Read the same canonical turn and confirm the review result does not duplicate.
8. Persist Auto, switch to an unsupported provider before dispatch, and confirm the dispatch resolves to Manual with a provider-unavailable reason. For a managed-required provider, confirm Full access and incompatible review modes are blocked before dispatch. Public Codex does not report `required`. Record focused server dispatch proof for this case. It does not prove a live Codex response.
9. Stop, fail, and time out an Auto turn where the provider exposes each path. Confirm each active review has one terminal result. If the provider can deterministically trigger a retry, replay stale review and diff events and confirm they cannot affect the replacement attempt. Otherwise record the native retry trigger as a coverage gap; the focused retry gates prove dispatch freezing and stale-event rejection.
10. Delete only the verifier-owned workspace and thread after recording screenshots and the public receipt.

Store approval-review screenshots and the redacted receipt under
`.dev/verification/approval-review/`. Do not commit these artifacts.

Run the Composer selection and durable footer check in both the web client and
Electron when both surfaces are available. Record an unavailable surface as a
verification gap rather than using the other surface as its substitute.

An unavailable native review capability, permission request, terminal path, or managed policy is a verification gap. Do not record ordinary turn completion as approval-review proof.

Focused web and Codex tests cover the strict-review notice, the real request card, and provider settlement removal. The live verifier stays blocked until a native `PermissionRequest` can drive the public handoff.
That handoff uses `permission.listPending` and `permission.respond`.
