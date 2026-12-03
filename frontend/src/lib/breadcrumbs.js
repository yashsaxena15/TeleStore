// A folder path that fits its row, like Google Drive's: the first folder, then as many of the last
// ones as there's room for; the folders in between go into a "…" menu. The current folder always
// shows (it shortens with "…" when even it alone doesn't fit).

/**
 * @param {number[]} widths  each crumb's width in px, first to last
 * @param {number} available the row's width in px
 * @returns {number[]} the indexes of the crumbs to hide in the "…" menu (empty when all fit)
 */
export function hiddenCrumbs(widths, available, { separator = 18, ellipsis = 34 } = {}) {
    const n = widths.length;
    const all = widths.reduce((sum, w) => sum + w, 0) + separator * Math.max(0, n - 1);
    if (n <= 2 || all <= available) return [];
    // First folder, "…", then the last ones from the end while they fit
    let used = widths[0] + separator + ellipsis;
    let shown = 0;
    for (let i = n - 1; i >= 1; i--) {
        const add = separator + widths[i];
        if (shown >= 1 && used + add > available) break;
        used += add;
        shown++;
    }
    const firstShown = n - shown;
    return Array.from({ length: Math.max(0, firstShown - 1) }, (_, k) => k + 1);
}
