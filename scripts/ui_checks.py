"""Wolfpack's fast layout and asset checks for the shared WebUI runner."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from playwright.sync_api import Page

ROUTE = "/"
READY_SELECTOR = "#squad-rows > tr"


def prepare_page(page: Page) -> None:
    # Mirror the native suite's offline fixture. Never poll the real game.
    page.route(
        "http://127.0.0.1:8111/**",
        lambda route: route.fulfill(
            headers={"Access-Control-Allow-Origin": "*"},
            json={"valid": False},
        ),
    )


def project_checks(page: Page, viewport: tuple[int, int]) -> None:
    image = page.locator("#aircraft-print img")
    if not image.is_visible():
        raise AssertionError("expected an offline aircraft print; image is not visible")
    error = image.evaluate("""async img => {
        let timer;
        try {
            await Promise.race([
                img.decode(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('decode timed out')), 1500);
                }),
            ]);
            return '';
        } catch (error) {
            return `${img.currentSrc || img.src}: ${error.message}`;
        } finally {
            clearTimeout(timer);
        }
    }""")
    if error:
        raise AssertionError(f"expected offline aircraft artwork to decode; got {error}")

    width, height = viewport
    if width < 701 or width * 5 > height * 4:
        return

    # Portrait stacks the four panels. They may extend below the fold but
    # must stay inside the layout viewport and not overlap each other.
    layout = page.locator("#main > [data-panel]").evaluate_all("""panels => ({
        width: document.documentElement.clientWidth,
        panels: panels.map(panel => {
            const {left, right, top, bottom} = panel.getBoundingClientRect();
            return {name: panel.dataset.panel, left, right, top, bottom};
        }).sort((a, b) => a.top - b.top),
    })""")
    panels = layout["panels"]
    expected = {"squad", "instruments", "map", "sightings"}
    names = {panel["name"] for panel in panels}
    if names != expected or len(panels) != len(expected):
        raise AssertionError(f"expected four portrait panels {sorted(expected)}; got {sorted(names)}")
    bottom = 0.0
    for panel in panels:
        name = panel["name"]
        left, right, top, panel_bottom = (
            panel["left"], panel["right"], panel["top"], panel["bottom"]
        )
        if left < -1 or right > layout["width"] + 1 or right <= left or panel_bottom <= top:
            raise AssertionError(
                f"expected {name} inside the {layout['width']} px portrait viewport with positive bounds; "
                f"got left={left:.1f}, right={right:.1f}, top={top:.1f}, bottom={panel_bottom:.1f}"
            )
        if top < bottom - 1:
            raise AssertionError(
                f"expected {name} at or below the previous panel bottom ({bottom:.1f} px); "
                f"got top={top:.1f} px"
            )
        bottom = panel_bottom
