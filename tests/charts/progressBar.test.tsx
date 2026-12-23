/** §61.14 S3: a progress bar tells screen readers a real figure from 0 to 100, whatever it is given. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Progress } from "@/components/ui/progress";

describe("Progress", () => {
  it.each([[140, 100], [-5, 0], [NaN, 0], [Infinity, 0], [undefined, 0], [null, 0], [42.5, 42.5]])("%s reads as %s", (value, shown) => {
    const html = renderToStaticMarkup(createElement(Progress, { value, "aria-label": "Used" }));
    expect(html).toContain(`aria-valuenow="${shown}"`);
    expect(html).toContain(`width:${shown}%`);
  });
});
