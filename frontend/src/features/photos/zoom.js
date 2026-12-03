// Zoom and pan for the Photos viewer (photos and videos), like Google Photos: the wheel, a
// trackpad or two-finger pinch zooms around the pointer, a drag pans while zoomed, a double-click
// zooms in on that spot or back out. Pure sums, so they are tested on their own.

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 6;
export const DOUBLE_CLICK_ZOOM = 2.5;
export const NO_ZOOM = Object.freeze({ scale: 1, x: 0, y: 0 });

/** Keeps the picture covering its box: it can't be dragged past its own edges. */
export function clampPan(state, width, height) {
    const maxX = (width * (state.scale - 1)) / 2;
    const maxY = (height * (state.scale - 1)) / 2;
    const clamp = (v, max) => Math.max(-max, Math.min(max, v)) || 0;
    return { scale: state.scale, x: clamp(state.x, maxX), y: clamp(state.y, maxY) };
}

/**
 * Zooms by [factor] keeping the point under the pointer still. [px], [py]: the pointer, from the
 * box's centre; [width], [height]: the box.
 */
export function zoomAt(state, factor, px, py, width, height) {
    const scale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.scale * factor));
    if (scale <= 1) return NO_ZOOM;
    const ratio = scale / state.scale;
    return clampPan({ scale, x: px - (px - state.x) * ratio, y: py - (py - state.y) * ratio }, width, height);
}

/** A double-click: in on that spot, or back out when zoomed. */
export function toggleZoom(state, px, py, width, height) {
    if (state.scale > 1) return NO_ZOOM;
    return zoomAt(state, DOUBLE_CLICK_ZOOM, px, py, width, height);
}

/** A drag while zoomed. */
export function panBy(state, dx, dy, width, height) {
    if (state.scale <= 1) return state;
    return clampPan({ ...state, x: state.x + dx, y: state.y + dy }, width, height);
}

/** The wheel's step: smooth for trackpads (small deltas), about 15% a notch for mouse wheels. */
export function wheelFactor(deltaY) {
    return Math.exp(-Math.max(-100, Math.min(100, deltaY)) * 0.0015 * (Math.abs(deltaY) < 20 ? 4 : 1));
}
