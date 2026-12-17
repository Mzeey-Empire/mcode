import { render } from "@testing-library/react";
import { CornerDownRight } from "lucide-react";
import { describe, expect, it } from "vitest";
import { NarrativeToolRow, NarrativeToolRowDetail } from "../NarrativeToolRow";

describe("NarrativeToolRow mark", () => {
  // A label alone can wrap, as the continuation notice does at 200% zoom; its arrow belongs beside the first line.
  it("sits beside the first line of a label that stands alone", () => {
    const { container } = render(<NarrativeToolRow icon={CornerDownRight} quiet label="Claude continued after a delegated task finished" />);
    expect(container.querySelector("svg")).toHaveClass("self-start");
  });

  it("stays centred in a row whose detail keeps it to one line", () => {
    const { container } = render(
      <NarrativeToolRow icon={CornerDownRight} label="Ran"><NarrativeToolRowDetail kind="command">bun test</NarrativeToolRowDetail></NarrativeToolRow>,
    );
    expect(container.querySelector("svg")).not.toHaveClass("self-start");
  });
});
